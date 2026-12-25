import { createHash } from 'node:crypto';
import { PierError, type Message, type ToolBody, type ToolBodyRef } from '@ai-pier/core';
import { z } from 'zod';
import { askUserQuestion } from '../../question-answers.ts';
import { decodeJson, type MessageRow, type PartRow } from './schema.ts';

const identities = {
  id: z.string().optional(),
  sessionID: z.string().optional(),
  messageID: z.string().optional(),
  partId: z.string().optional(),
  sessionId: z.string().optional(),
  messageId: z.string().optional(),
};
export const messageData = z
  .object({
    ...identities,
    role: z.enum(['user', 'assistant']),
    parentID: z.string().optional(),
    time: z.object({ created: z.number().optional(), completed: z.number().optional() }).optional(),
    visibility: z.enum(['user-visible', 'model-only']).optional(),
    semantics: z
      .object({
        uiVisibility: z.enum(['visible', 'hidden', 'debug']).optional(),
        transcriptVisibility: z.enum(['visible', 'hidden']).optional(),
      })
      .optional(),
    finish: z.string().optional(),
    modelId: z.string().min(1).optional(),
    anchor: z
      .object({
        turnId: z.string().min(1).optional(),
        productTurnId: z.string().min(1).optional(),
        sourceCommandId: z.string().min(1).optional(),
      })
      .optional(),
    error: z.unknown().optional(),
  })
  .passthrough();
export type MessageData = z.infer<typeof messageData>;
const partBase = z.object({ ...identities, type: z.string() }).passthrough();
const textPart = partBase.extend({ text: z.string(), ignored: z.boolean().optional() });
const filePart = partBase.extend({
  mime: z.string(),
  filename: z.string().optional(),
  url: z.string(),
});
const toolPart = partBase.extend({
  tool: z.string(),
  callID: z.string().min(1),
  state: z
    .object({
      status: z.enum(['pending', 'running', 'completed', 'error']),
      input: z.record(z.string(), z.unknown()).optional(),
      output: z.string().optional(),
      error: z.string().optional(),
      raw: z.string().optional(),
      title: z.string().optional(),
      time: z.object({ start: z.number().optional(), end: z.number().optional() }).optional(),
    })
    .passthrough(),
});

function identitiesMatch(
  value: z.infer<typeof partBase> | MessageData,
  row: MessageRow | PartRow,
): void {
  if (
    (value.id && value.id !== row.id) ||
    (value.partId && value.partId !== row.id) ||
    (value.sessionID && value.sessionID !== row.session_id) ||
    (value.sessionId && value.sessionId !== row.session_id) ||
    ('message_id' in row &&
      ((value.messageID && value.messageID !== row.message_id) ||
        (value.messageId && value.messageId !== row.message_id)))
  ) {
    throw new PierError(
      'history_corrupt',
      'ZCode JSON identity does not match its owning row',
      422,
    );
  }
}
export function parseMessage(row: MessageRow): MessageData {
  const data = decodeJson(messageData, row.data, 'message');
  identitiesMatch(data, row);
  return data;
}
export function revision(row: PartRow & { raw_bytes?: number }): string {
  return `${row.time_updated}:${row.sequence ?? 'null'}:${row.raw_bytes ?? Buffer.byteLength(row.data)}`;
}
export function digest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function projectPart(
  row: PartRow & { raw_bytes?: number; body_omitted?: boolean },
  role: Message['role'],
  turnId: string,
): Message | undefined {
  const base = decodeJson(partBase, row.data, 'part');
  identitiesMatch(base, row);
  const message: Message = {
    id: row.id,
    sourceMessageId: row.message_id,
    turnId,
    role,
    text: '',
    at: new Date(row.time_created).toISOString(),
    nativeType: base.type,
  };
  if (base.type === 'text' || base.type === 'reasoning') {
    const data = decodeJson(textPart, row.data, base.type);
    if (data.ignored) return;
    return {
      ...message,
      text: data.text,
      ...(base.type === 'reasoning' && { presentation: { kind: 'reasoning' as const } }),
    };
  }
  if (base.type === 'file') {
    const data = decodeJson(filePart, row.data, 'file');
    // Paths/URLs are display facts, never executable or downloadable authority.
    return {
      ...message,
      text: data.filename ?? 'Attachment',
      presentation: { kind: 'attachment', name: data.filename, mediaType: data.mime },
    };
  }
  if (base.type === 'tool') {
    const data = decodeJson(toolPart, row.data, 'tool');
    const callId = data.callID;
    const state = data.state;
    const start = state.time?.start;
    const end = state.time?.end;
    if (data.tool === 'AskUserQuestion' && state.status === 'completed') {
      const card = askUserQuestion(state.input?.questions, state.output ?? '');
      if (card)
        return {
          ...message,
          role: 'tool',
          nativeType: 'tool.completed',
          ...(end !== undefined && { completedAt: new Date(end).toISOString() }),
          ...card,
        };
    }
    const status =
      state.status === 'pending' ? 'unknown' : state.status === 'error' ? 'failed' : state.status;
    const ref: ToolBodyRef = { turnId, itemId: row.id, revision: revision(row) };
    const body: ToolBody = {
      input: state.input,
      output: state.status === 'error' ? state.error : state.output,
    };
    return {
      ...message,
      role: 'tool',
      text: state.title ?? data.tool,
      nativeType: `tool.${state.status}`,
      presentation: {
        kind: 'tool',
        name: data.tool,
        callId,
        status,
        ...(start !== undefined &&
          end !== undefined &&
          end >= start && { durationMs: end - start }),
        ...(row.body_omitted ? { bodyRef: ref } : body),
      },
    };
  }
  // Unknown part kinds are not execution instructions. Only known display facts are rendered.
  return;
}

export function parseToolBody(row: PartRow): ToolBody {
  const data = decodeJson(toolPart, row.data, 'tool body');
  identitiesMatch(data, row);
  if (data.type !== 'tool')
    throw new PierError('tool_body_unavailable', 'ZCode part is not a tool', 404);
  return {
    input: data.state.input,
    output: data.state.status === 'error' ? data.state.error : data.state.output,
  };
}

import { createHash } from 'node:crypto';
import {
  historyLimits,
  PierError,
  type Message,
  type NativeToolBody,
  type StepStatus,
  type ToolBodyRef,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';
import { z } from 'zod';
import { type PiEntry, type PiSnapshot } from './jsonl.ts';

export { readPiSnapshot, type PiSnapshot, type PiEntry } from './jsonl.ts';
export interface PiHistorySource {
  nativeId: string;
  cwd: string;
  source?: string;
}
export interface PiHistoryOptions {
  recentTurns?: number;
  turns?: number;
  before?: string;
  toolBodies?: 'on-demand';
}
const objectSchema = z.record(z.string(), z.unknown());
const messageSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(z.unknown())]).optional(),
    stopReason: z.string().optional(),
    errorMessage: z.string().optional(),
    model: z.string().optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    isError: z.boolean().optional(),
    timestamp: z.number().optional(),
    usage: z.unknown().optional(),
  })
  .catchall(z.unknown());
const cursorSchema = z.object({
  v: z.literal(1),
  s: z.string().length(64),
  r: z.string().length(64),
  l: z.string().length(64),
  e: z.string().length(64),
});
const hash = (input: string) => createHash('sha256').update(input).digest('hex');
const textOf = (content: string | unknown[] | undefined): string =>
  typeof content === 'string'
    ? content
    : (content ?? [])
        .map((block) => {
          const parsed = z.object({ type: z.literal('text'), text: z.string() }).safeParse(block);
          return parsed.success ? parsed.data.text : '';
        })
        .filter(Boolean)
        .join('\n');

/** Persistent leaf is the last appended entry; a live RPC owner can supply its exact leaf. */
export function activePiEntries(snapshot: PiSnapshot, leafId = snapshot.leafId): PiEntry[] {
  if (leafId === null) return [];
  const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const branch: PiEntry[] = [];
  const visited = new Set<string>();
  let id: string | null = leafId;
  while (id !== null) {
    if (visited.has(id))
      throw new PierError('pi_history_corrupt', `Cyclic entry parent: ${id}`, 422);
    visited.add(id);
    const entry = byId.get(id);
    if (!entry) throw new PierError('pi_branch_not_found', `Unknown Pi branch entry: ${id}`, 409);
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}

function projectionError(entry: PiEntry, error: unknown): PierError {
  return new PierError(
    'pi_history_corrupt',
    `Invalid entry ${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
    422,
  );
}

function projectEntry(
  entry: PiEntry,
  turnId: string,
  revision: string,
  onDemand: boolean,
  results: ReadonlyMap<string, PiEntry>,
): Message[] {
  const base = {
    sourceMessageId: entry.id,
    turnId,
    nativeType: entry.type,
    ...(entry.timestamp && { at: entry.timestamp }),
  };
  const notice = (title: string, text: string, detail?: unknown): Message => ({
    ...base,
    id: entry.id,
    role: 'system',
    text,
    presentation: { kind: 'notice', title, ...(detail !== undefined && { detail }) },
  });
  try {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      const summary = z.string().parse(entry.summary);
      return [
        notice(entry.type === 'compaction' ? 'Compaction' : 'Branch summary', summary, {
          firstKeptEntryId: entry.firstKeptEntryId,
          fromId: entry.fromId,
          tokensBefore: entry.tokensBefore,
          usage: entry.usage,
        }),
      ];
    }
    if (entry.type === 'usage')
      return [notice('Usage', typeof entry.kind === 'string' ? entry.kind : 'Usage', entry.usage)];
    if (entry.type === 'custom')
      return [
        notice(
          'Extension state',
          typeof entry.customType === 'string' ? entry.customType : 'Custom',
          entry.data,
        ),
      ];
    if (entry.type === 'context_edit')
      return [notice('Context edit', `Edited context for ${String(entry.targetId)}`)];
    if (entry.type === 'custom_message') {
      if (entry.display === false) return [];
      const content = z.union([z.string(), z.array(z.unknown())]).parse(entry.content);
      return [notice('Extension message', textOf(content))];
    }
    if (entry.type !== 'message') return [];
    const message = messageSchema.parse(entry.message);
    const messages: Message[] = [];
    if (message.role === 'toolResult') {
      const name = message.toolName ?? 'Tool';
      messages.push({
        ...base,
        id: entry.id,
        role: 'tool',
        text: onDemand ? name : textOf(message.content),
        presentation: {
          kind: 'tool',
          name,
          callId: message.toolCallId,
          status: message.isError ? 'failed' : 'completed',
          ...(onDemand
            ? { bodyRef: { turnId, itemId: entry.id, revision } }
            : { output: textOf(message.content) }),
        },
      });
    } else {
      const role: Message['role'] =
        message.role === 'user' || message.role === 'assistant' || message.role === 'system'
          ? message.role
          : 'system';
      const blocks =
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : (message.content ?? []);
      for (const [index, raw] of blocks.entries()) {
        const block = objectSchema.parse(raw);
        const id = `${entry.id}:${index}`;
        if (block.type === 'text') {
          messages.push({ ...base, id, role, text: z.string().parse(block.text) });
        } else if (block.type === 'thinking') {
          messages.push({
            ...base,
            id,
            role: 'assistant',
            text: typeof block.thinking === 'string' ? block.thinking : '',
            presentation: { kind: 'reasoning', ...(block.redacted === true && { redacted: true }) },
          });
        } else if (block.type === 'image') {
          messages.push({
            ...base,
            id,
            role,
            text: '[Image]',
            presentation: {
              kind: 'attachment',
              mediaType: z.string().parse(block.mimeType),
              imageKey: id,
              imageSource: message.role === 'user' ? 'input' : 'viewed',
            },
          });
        } else if (block.type === 'toolCall') {
          const callId = z.string().parse(block.id);
          const name = z.string().parse(block.name);
          const input = objectSchema.parse(block.arguments);
          const result = results.get(callId);
          const resultMessage = result ? messageSchema.parse(result.message) : undefined;
          messages.push({
            ...base,
            id,
            role: 'tool',
            text: name,
            presentation: {
              kind: 'tool',
              name,
              callId,
              status: resultMessage ? (resultMessage.isError ? 'failed' : 'completed') : 'unknown',
              ...(onDemand
                ? { bodyRef: { turnId, itemId: id, revision } }
                : {
                    input,
                    ...(resultMessage && { output: textOf(resultMessage.content) }),
                  }),
            },
          });
        } else {
          messages.push(
            notice('Native content', `Unsupported content type: ${String(block.type)}`),
          );
          messages.at(-1)!.id = id;
        }
      }
      if (message.errorMessage)
        messages.push({
          ...notice('Provider error', message.errorMessage),
          id: `${entry.id}:error`,
        });
    }
    if (message.usage !== undefined)
      messages.push({ ...notice('Usage', 'Model usage', message.usage), id: `${entry.id}:usage` });
    return messages;
  } catch (error) {
    throw projectionError(entry, error);
  }
}

export interface PiBranchProjection {
  messages: Message[];
  turns: TurnSummary[];
  entries: PiEntry[];
}

/** UI history preserves pre-compaction facts and context-edit originals on the selected branch. */
export function projectPiBranch(
  snapshot: PiSnapshot,
  options: Pick<PiHistoryOptions, 'toolBodies'> = {},
  leafId = snapshot.leafId,
): PiBranchProjection {
  const entries = activePiEntries(snapshot, leafId);
  const results = new Map<string, PiEntry>();
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const parsed = messageSchema.safeParse(entry.message);
    if (!parsed.success) throw projectionError(entry, parsed.error);
    if (parsed.data.role === 'toolResult' && parsed.data.toolCallId)
      results.set(parsed.data.toolCallId, entry);
  }
  const messages: Message[] = [];
  const turns: TurnSummary[] = [];
  let turn: TurnSummary | undefined;
  let prior = hash('');
  for (const entry of entries) {
    const message = entry.type === 'message' ? messageSchema.parse(entry.message) : undefined;
    if (!turn || message?.role === 'user') {
      turn = {
        id: entry.id,
        status: 'unknown',
        previousRevision: prior,
        ...(entry.timestamp && { startedAt: entry.timestamp }),
      };
      turns.push(turn);
    }
    messages.push(
      ...projectEntry(
        entry,
        turn.id,
        snapshot.revision,
        options.toolBodies === 'on-demand',
        results,
      ),
    );
    if (message?.role === 'assistant') {
      const status: StepStatus =
        message.stopReason === 'error'
          ? 'failed'
          : message.stopReason === 'aborted'
            ? 'interrupted'
            : message.stopReason === 'stop' || message.stopReason === 'length'
              ? 'completed'
              : 'unknown';
      turn.status = status;
      if (status !== 'unknown' && entry.timestamp) turn.completedAt = entry.timestamp;
    }
    prior = hash(prior + JSON.stringify(entry));
  }
  return { entries, messages, turns };
}

export function piObservedTurns(snapshot: PiSnapshot, leafId = snapshot.leafId) {
  const { turns, messages } = projectPiBranch(snapshot, {}, leafId);
  return turns.map((turn) => ({
    id: turn.id,
    revision: hash(JSON.stringify(messages.filter((message) => message.turnId === turn.id))),
  }));
}

function cursorBinding(source: PiHistorySource) {
  return hash(JSON.stringify([source.source ?? '', source.nativeId, source.cwd]));
}

/** Cursor binds source, session, exact snapshot and branch; stale projections fail explicitly. */
export function projectPiHistory(
  snapshot: PiSnapshot,
  source: PiHistorySource,
  options: PiHistoryOptions = {},
  leafId = snapshot.leafId,
): TranscriptPage {
  const { messages, turns } = projectPiBranch(snapshot, options, leafId);
  const count = options.turns ?? options.recentTurns ?? historyLimits.recentTurns;
  if (!Number.isSafeInteger(count) || count < 1 || count > historyLimits.maxTurns)
    throw new PierError(
      'invalid_history_request',
      `History turns must be between 1 and ${historyLimits.maxTurns}`,
    );
  let end = turns.length;
  if (options.before !== undefined) {
    if (
      !options.before ||
      options.before.length > historyLimits.cursorLength ||
      !/^[A-Za-z0-9_-]+$/.test(options.before)
    )
      throw new PierError('pi_history_cursor_invalid', 'Invalid history cursor', 409);
    let decoded: z.infer<typeof cursorSchema>;
    try {
      decoded = cursorSchema.parse(
        JSON.parse(Buffer.from(options.before, 'base64url').toString('utf8')) as unknown,
      );
    } catch {
      throw new PierError('pi_history_cursor_invalid', 'Malformed history cursor', 409);
    }
    if (
      decoded.s !== cursorBinding(source) ||
      decoded.r !== snapshot.revision ||
      decoded.l !== hash(leafId ?? '')
    )
      throw new PierError('pi_history_cursor_stale', 'History source or branch changed', 409);
    end = turns.findIndex((turn) => hash(turn.id) === decoded.e);
    if (end < 0)
      throw new PierError(
        'pi_history_cursor_stale',
        'History entry is no longer on this branch',
        409,
      );
  }
  const start = Math.max(0, end - count);
  const selected = turns.slice(start, end);
  const ids = new Set(selected.map((turn) => turn.id));
  let before: string | undefined;
  if (start > 0) {
    before = Buffer.from(
      JSON.stringify({
        v: 1,
        s: cursorBinding(source),
        r: snapshot.revision,
        l: hash(leafId ?? ''),
        e: hash(turns[start].id),
      }),
    ).toString('base64url');
    if (before.length > historyLimits.cursorLength)
      throw new PierError(
        'pi_history_cursor_invalid',
        'History cursor exceeds protocol limit',
        422,
      );
  }
  return {
    messages: messages.filter((message) => message.turnId && ids.has(message.turnId)),
    turns: selected,
    history: { ...(before && { before }) },
  };
}

export function readPiToolBody(
  snapshot: PiSnapshot,
  source: PiHistorySource,
  ref: ToolBodyRef,
  leafId = snapshot.leafId,
): NativeToolBody {
  if (ref.revision !== snapshot.revision)
    throw new PierError('pi_history_cursor_stale', 'Tool body snapshot changed', 409);
  const message = projectPiBranch(snapshot, {}, leafId).messages.find(
    (candidate) => candidate.id === ref.itemId && candidate.turnId === ref.turnId,
  );
  if (message?.presentation?.kind !== 'tool')
    throw new PierError('pi_tool_body_not_found', 'Tool body not found on this branch', 404);
  const { input, output, command, changes } = message.presentation;
  return {
    source: { nativeId: source.nativeId, cwd: source.cwd },
    body: { input, output, command, changes },
  };
}

export function readPiImage(
  snapshot: PiSnapshot,
  key: string,
  leafId = snapshot.leafId,
): Uint8Array {
  for (const entry of activePiEntries(snapshot, leafId)) {
    if (entry.type !== 'message') continue;
    const message = messageSchema.parse(entry.message);
    if (!Array.isArray(message.content)) continue;
    for (const [index, raw] of message.content.entries()) {
      if (`${entry.id}:${index}` !== key) continue;
      const image = z
        .object({ type: z.literal('image'), data: z.string(), mimeType: z.string() })
        .parse(raw);
      if (image.data.length > 12 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data))
        throw new PierError('pi_image_invalid', 'Invalid or oversized native image', 422);
      const decoded = Buffer.from(image.data, 'base64');
      if (!decoded.length || decoded.toString('base64') !== image.data)
        throw new PierError('pi_image_invalid', 'Noncanonical native image base64', 422);
      return decoded;
    }
  }
  throw new PierError('pi_image_not_found', 'Native image not found on this branch', 404);
}

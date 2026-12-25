import { createHash } from 'node:crypto';
import {
  type FileChange,
  type Message,
  type Presentation,
  type StepStatus,
  type ToolBody,
  type TurnSummary,
} from '@ai-pier/core';
import { z } from 'zod';
import { answerItem, explicitSkip, questionSchema, questionCard } from '../../question-answers.ts';
import type { AcpSessionUpdate } from './protocol.ts';

import { parsePlanSteps, parseProgress, projectAcpItems, type ProgressItem } from './progress.ts';
import {
  buildTurnRanges,
  type StoredImage,
  type StoredToolBody,
  type TranscriptSnapshot,
} from './snapshot.ts';
export * from './progress.ts';
export * from './snapshot.ts';

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' && /^data:[^,]*;base64,/i.test(value) ? '[内嵌媒体]' : value;
  }
  const record = asObject(value);
  const safe: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    if (['encrypted_content', 'encryptedContent', 'signature', '_meta'].includes(key)) continue;
    if (
      (key === 'data' || key === 'base64') &&
      ['image', 'audio', 'document', 'base64'].includes(str(record.type))
    ) {
      continue;
    }
    Object.defineProperty(safe, key, { value: publicValue(field), enumerable: true });
  }
  return safe;
}

export function normalizeTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return new Date(0).toISOString();
  const trimmed = raw.trim();
  // SQLite stores Go timestamps like "2026-12-14 03:51:42.082518586+00:00".
  const normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/\+00:00$/, 'Z');
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) return new Date(0).toISOString();
  return new Date(parsed).toISOString();
}

export function parseExitCode(raw: string, explicit?: number): number | undefined {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const match = /^Command exited with code (-?\d+)\./m.exec(raw);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function fileChangesFromTool(
  name: string,
  args: Record<string, unknown>,
): FileChange[] | undefined {
  const path = str(args.Path) || str(args.TargetFile) || str(args.path);
  if (!path) return undefined;
  if (name === 'write_file' || name === 'write_to_file') {
    const after = str(args.Content) || str(args.CodeContent);
    return [{ path, kind: 'update', ...(after && { after }) }];
  }
  if (name === 'edit_file' || name === 'replace_file_content') {
    const before = str(args.Target) || str(args.TargetContent);
    const after = str(args.Replacement) || str(args.ReplacementContent);
    if (Array.isArray(args.Edits) && args.Edits.length > 0) {
      return args.Edits.map((entry) => {
        const edit = asObject(entry);
        return {
          path,
          kind: 'update',
          ...(str(edit.Target) && { before: str(edit.Target) }),
          ...(typeof edit.Replacement === 'string' && { after: edit.Replacement }),
        };
      });
    }
    return [{ path, kind: 'update', ...(before && { before }), ...(after && { after }) }];
  }
  if (name === 'multi_replace_file_content' && Array.isArray(args.ReplacementChunks)) {
    return args.ReplacementChunks.map((entry) => {
      const chunk = asObject(entry);
      return {
        path,
        kind: 'update',
        ...(str(chunk.TargetContent) && { before: str(chunk.TargetContent) }),
        ...(typeof chunk.ReplacementContent === 'string' && { after: chunk.ReplacementContent }),
      };
    });
  }
  return undefined;
}

const askQuestions = z
  .array(questionSchema.extend({ is_multi_select: z.boolean().optional() }))
  .min(1);

function numberedAnswers(raw: unknown, output: string) {
  const questions = askQuestions.safeParse(raw).data;
  if (!questions) return;
  const text = output.trim().replace(/^(?:(?:Created At|Completed At|Duration):[^\n]*\n\s*)+/i, '');
  const parts = text.split(/^A(\d+):[ \t]*/m);
  if (parts.length === 1 && !explicitSkip(text)) return;
  if (/^Encountered error\b/i.test(parts[0])) return;
  const answers = new Map<number, string>();
  for (let i = 1; i < parts.length; i += 2) {
    const index = Number(parts[i]) - 1;
    if (index < 0 || index >= questions.length || answers.has(index)) return;
    answers.set(index, parts[i + 1].trim());
  }
  return questionCard(
    questions.map((q, index) =>
      answerItem({ ...q, multiSelect: q.is_multi_select }, answers.get(index)),
    ),
  );
}

export function buildToolPresentation(
  name: string,
  callId: string,
  args: Record<string, unknown>,
  output: unknown,
  status: StepStatus,
  exitCode?: number,
  explicitTitle?: string,
  explicitKind?: string,
  explicitChanges?: FileChange[],
): {
  presentation: Extract<Presentation, { kind: 'tool' | 'questions' }>;
  text: string;
  body?: ToolBody;
} {
  if (
    (name === 'ask_question' || (name === 'tool' && explicitTitle === 'ask_question')) &&
    status === 'completed' &&
    !exitCode &&
    typeof output === 'string'
  ) {
    const card = numberedAnswers(args.questions, output);
    if (card) return card;
  }
  const commandText = str(args.CommandLine) || str(args.command);
  const commandTitle =
    str(args.toolSummary) || (explicitTitle && explicitTitle !== commandText ? explicitTitle : '');
  const readPath = str(args.Path) || str(args.AbsolutePath) || str(args.path);
  const isCommand = explicitKind === 'execute' || name === 'run_command' || !!commandText;
  const isRead =
    !isCommand &&
    (explicitKind === 'read' || name === 'read_file' || name === 'view_file') &&
    !!readPath;
  const changes = explicitChanges?.length ? explicitChanges : fileChangesFromTool(name, args);

  const safeInput = Object.keys(args).length > 0 ? publicValue(args) : undefined;
  const safeOutput = output !== undefined && output !== '' ? publicValue(output) : undefined;
  const command =
    isCommand && commandText
      ? { text: commandText, ...(commandTitle && { title: commandTitle }) }
      : undefined;
  const body: ToolBody = {
    ...(command && { command }),
    ...(safeInput !== undefined && { input: safeInput }),
    ...(safeOutput !== undefined && { output: safeOutput }),
    ...(changes && { changes }),
  };

  const presentation: Extract<Presentation, { kind: 'tool' }> = {
    kind: 'tool',
    name,
    callId,
    status,
    ...(isCommand && { actionKind: 'command' as const }),
    ...(isRead && { actionKind: 'read' as const, readPath }),
    ...(command && { command }),
    ...(exitCode !== undefined && { exitCode }),
    ...(safeInput !== undefined && { input: safeInput }),
    ...(safeOutput !== undefined && { output: safeOutput }),
    ...(changes && { changes }),
  };

  return { presentation, body, text: explicitTitle || command?.title || name };
}

export function buildSnapshotFromAcpUpdates(
  nativeId: string,
  updates: readonly AcpSessionUpdate[],
  firstTurnIndex = 0,
  firstTurnId?: string,
  turnRequestIds?: Readonly<Record<string, string>>,
): TranscriptSnapshot {
  const items: ProgressItem[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const images = new Map<string, StoredImage>();
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();
  let turnIndex = firstTurnIndex;
  let currentTurnId = firstTurnId ?? `turn-${turnIndex}`;
  let currentTurnImageOrdinal = 0;
  let currentTurnToolOrdinal = 0;
  let currentUserMsg: Message | undefined;
  let currentAssistantMsg: Message | undefined;
  let currentThoughtMsg: Message | undefined;
  const toolIndexById = new Map<
    string,
    {
      msgIndex: number;
      receivedAt?: string;
      turnId: string;
      args: Record<string, unknown>;
      name: string;
      title: string;
      kind: string;
      status: StepStatus;
      rawOutput?: unknown;
      contentText?: string;
      changes?: FileChange[];
    }
  >();

  const flushTextBuffers = () => {
    currentUserMsg = undefined;
    currentAssistantMsg = undefined;
    currentThoughtMsg = undefined;
  };

  for (let i = 0; i < updates.length; i++) {
    const update = updates[i];
    const kind = update.sessionUpdate;
    if (kind === 'user_message_chunk') {
      currentAssistantMsg = undefined;
      currentThoughtMsg = undefined;
      const content = asObject(update.content);
      const chunkText = content.type === 'text' ? str(content.text) : '';
      if (!currentUserMsg) {
        toolIndexById.clear();
        currentTurnImageOrdinal = 0;
        currentTurnToolOrdinal = 0;
        currentTurnId =
          turnIndex === firstTurnIndex && firstTurnId ? firstTurnId : `turn-${turnIndex}`;
        turnIndex++;
        turnMeta.set(currentTurnId, { status: 'completed' });
        currentUserMsg = {
          id: `${currentTurnId}/user`,
          turnId: currentTurnId,
          sourceMessageId: turnRequestIds?.[currentTurnId] || `${currentTurnId}-user`,
          nativeType: 'userMessage',
          role: 'user',
          text: chunkText,
        };
        items.push(currentUserMsg);
      } else {
        currentUserMsg.text += chunkText;
      }
      if (
        content.type === 'image' &&
        typeof content.data === 'string' &&
        typeof content.mimeType === 'string'
      ) {
        const imageOrdinal = currentTurnImageOrdinal++;
        const key = createHash('sha256')
          .update(JSON.stringify([nativeId, currentTurnId, 'input-b64', imageOrdinal]))
          .digest('hex');
        images.set(key, {
          key,
          name: '图片',
          mediaType: content.mimeType,
          base64: content.data,
        });
        items.push({
          id: `${currentTurnId}/image-${imageOrdinal}`,
          turnId: currentTurnId,
          sourceMessageId: currentUserMsg.sourceMessageId,
          nativeType: 'userImage',
          role: 'user',
          text: '图片',
          presentation: {
            kind: 'attachment',
            mediaType: content.mimeType,
            name: '图片',
            imageKey: key,
            imageSource: 'input',
          },
        });
      }
      continue;
    }

    if (kind === 'agent_thought_chunk') {
      currentUserMsg = undefined;
      currentAssistantMsg = undefined;
      const content = asObject(update.content);
      const text = content.type === 'text' ? str(content.text) : '';
      const messageId =
        str(update.messageId) || currentThoughtMsg?.sourceMessageId || `thought-${i}`;
      if (!currentThoughtMsg || currentThoughtMsg.sourceMessageId !== messageId) {
        currentThoughtMsg = {
          id: `${currentTurnId}/${messageId}/reasoning`,
          turnId: currentTurnId,
          sourceMessageId: messageId,
          nativeType: 'thinking',
          role: 'assistant',
          text,
          presentation: { kind: 'reasoning' },
        };
        items.push(currentThoughtMsg);
      } else {
        currentThoughtMsg.text += text;
      }
      continue;
    }

    if (kind === 'agent_message_chunk') {
      currentUserMsg = undefined;
      currentThoughtMsg = undefined;
      const content = asObject(update.content);
      const text = content.type === 'text' ? str(content.text) : '';
      const messageId = str(update.messageId) || currentAssistantMsg?.sourceMessageId || `msg-${i}`;
      const explicitPhase =
        update.phase === 'commentary' || update.phase === 'final_answer' ? update.phase : undefined;
      if (!currentAssistantMsg || currentAssistantMsg.sourceMessageId !== messageId) {
        currentAssistantMsg = {
          id: `${currentTurnId}/${messageId}`,
          turnId: currentTurnId,
          sourceMessageId: messageId,
          nativeType: 'agentMessage',
          ...(explicitPhase && { phase: explicitPhase }),
          role: 'assistant',
          text,
        };
        items.push(currentAssistantMsg);
      } else {
        currentAssistantMsg.text += text;
        if (explicitPhase && !currentAssistantMsg.phase) {
          currentAssistantMsg.phase = explicitPhase;
        }
      }
      continue;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const itemId = str(update.toolCallId) || `call-${currentTurnToolOrdinal++}`;
      const existing = toolIndexById.get(itemId);
      if (kind === 'tool_call' || !existing) {
        flushTextBuffers();
      }
      const turnId = existing?.turnId ?? currentTurnId;
      const name = str(update.name) || existing?.name || 'tool';
      const title = str(update.title) || existing?.title || name;
      const toolKind = str(update.kind) || existing?.kind || '';
      const input = asObject(update.rawInput ?? update.args);
      let args = Object.keys(input).length ? input : (existing?.args ?? {});
      if (toolKind === 'read' && !str(args.path) && Array.isArray(update.locations)) {
        const path = str(asObject(update.locations[0]).path);
        if (path) args = { ...args, path };
      }
      const diffs: FileChange[] = [];
      const texts: string[] = [];
      if (Array.isArray(update.content)) {
        for (const block of update.content) {
          const b = asObject(block);
          if (b.type === 'diff' && typeof b.path === 'string') {
            diffs.push({
              path: b.path,
              kind: b.oldText === null ? 'create' : 'update',
              ...(typeof b.oldText === 'string' && { before: b.oldText }),
              ...(typeof b.newText === 'string' && { after: b.newText }),
            });
          } else if (b.type === 'content') {
            const content = asObject(b.content);
            if (content.type === 'text') texts.push(str(content.text));
          }
        }
      }
      const diffChanges = diffs.length ? diffs : existing?.changes;
      const contentText = texts.length ? texts.join('\n') : existing?.contentText;
      const rawOutput = update.rawOutput ?? existing?.rawOutput;
      const output = asObject(rawOutput).output;
      const outputText = typeof output === 'string' ? output : (rawOutput ?? contentText);

      const rawStatus = str(update.status).toLowerCase();
      const errorOutput =
        typeof outputText === 'string' && /^Encountered error\b/i.test(outputText.trim());
      const status: StepStatus =
        rawStatus === 'failed' || rawStatus === 'error' || errorOutput
          ? 'failed'
          : rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'pending' || rawStatus === 'running'
              ? 'running'
              : rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'interrupted'
                ? 'interrupted'
                : (existing?.status ?? 'unknown');
      const exitCode = typeof outputText === 'string' ? parseExitCode(outputText) : undefined;
      const progress = parseProgress(name, args, status, title);
      const msgIndex = existing?.msgIndex ?? items.length;
      const receivedAt = existing?.receivedAt ?? str(update.receivedAt);
      if (progress) {
        toolBodies.delete(`${turnId}/${itemId}`);
        items[msgIndex] =
          progress.kind === 'focus'
            ? { turnId, focus: { text: progress.text, ...(receivedAt && { since: receivedAt }) } }
            : {
                id: `${turnId}/${itemId}`,
                turnId,
                nativeType: 'plan',
                role: 'assistant',
                text: '',
                presentation: progress,
              };
      } else {
        const { presentation, body, text } = buildToolPresentation(
          name,
          itemId,
          args,
          outputText,
          status,
          exitCode,
          title,
          toolKind,
          diffChanges,
        );
        if (body) {
          const revision = createHash('sha256').update(JSON.stringify(body)).digest('hex');
          toolBodies.set(`${turnId}/${itemId}`, { turnId, itemId, revision, body });
        } else {
          toolBodies.delete(`${turnId}/${itemId}`);
        }
        items[msgIndex] = {
          id: `${turnId}/${itemId}`,
          turnId,
          nativeType: 'toolCall',
          role: 'tool',
          text,
          presentation,
        };
      }
      toolIndexById.set(itemId, {
        msgIndex,
        receivedAt,
        turnId,
        args,
        name,
        title,
        kind: toolKind,
        status,
        rawOutput,
        contentText,
        changes: diffChanges,
      });
      continue;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      flushTextBuffers();
      const steps = parsePlanSteps(update.entries);
      if (steps.length) {
        items.push({
          id: `${currentTurnId}/plan-${i}`,
          turnId: currentTurnId,
          nativeType: 'plan',
          role: 'assistant',
          text: '',
          presentation: { kind: 'plan', steps },
        });
      }
    }
  }

  const { messages, focus } = projectAcpItems(items, currentTurnId);
  const serialized = JSON.stringify({ messages, focus });
  return {
    ...(focus && { focus }),
    revision: createHash('sha256').update(serialized).digest('base64url'),
    bytes: Buffer.byteLength(serialized),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
  };
}

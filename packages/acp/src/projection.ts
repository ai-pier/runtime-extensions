import { createHash } from 'node:crypto';
import {
  PierError,
  type FileChange,
  type HistoryObservation,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type ObservedTurn,
  type Presentation,
  type StepStatus,
  type ToolBody,
  type ToolBodyRef,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';
import type { AcpSessionUpdate } from './protocol.ts';

export interface StoredToolBody {
  turnId: string;
  itemId: string;
  revision: string;
  body: ToolBody;
}

export interface StoredImage {
  key: string;
  name: string;
  mediaType: string;
  path?: string;
  base64?: string;
}

export interface TurnRange extends ObservedTurn {
  start: number;
  end: number;
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
  previousRevision: string;
}

export interface TranscriptSnapshot {
  revision: string;
  bytes: number;
  messages: Message[];
  ranges: TurnRange[];
  toolBodies: Map<string, StoredToolBody>;
  images: Map<string, StoredImage>;
  lastReplyModel?: string;
  firstStepIndex?: number;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

export function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const token =
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  switch (token) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'success':
      return 'completed';
    case 'skipped':
    case 'skip':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted':
      return 'cancelled';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'queued':
    default:
      return 'pending';
  }
}

export function isUpdateStepsName(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return (
    trimmed === 'update_steps' ||
    trimmed.endsWith('.update_steps') ||
    trimmed.endsWith(':update_steps')
  );
}

export function parsePlanSteps(rawSteps: unknown): PlanStep[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.flatMap((entry) => {
    const item = asObject(entry);
    const text = (str(item.title) || str(item.text) || str(item.content) || str(item.step)).trim();
    if (!text) return [];
    return [{ text, status: normalizePlanStatus(item.status) }];
  });
}

function alignAcpAssistantPhases(messages: Message[]): void {
  // In ACP replay, agent_message_chunk does not declare phase. Align with PLANNER_RESPONSE:
  // assistant text preceding any tool call or plan in the same turn is commentary;
  // closing text with no subsequent tool call or plan in that turn is final_answer.
  const lastToolIndexByTurn = new Map<string, number>();
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.turnId && (msg.presentation?.kind === 'tool' || msg.presentation?.kind === 'plan')) {
      lastToolIndexByTurn.set(msg.turnId, idx);
    }
  }
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'assistant' || msg.nativeType !== 'agentMessage' || msg.presentation) {
      continue;
    }
    if (msg.phase === 'commentary') continue;
    const lastToolIndex = msg.turnId ? lastToolIndexByTurn.get(msg.turnId) : undefined;
    msg.phase = lastToolIndex !== undefined && idx < lastToolIndex ? 'commentary' : 'final_answer';
  }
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
): { presentation: Extract<Presentation, { kind: 'tool' }>; body: ToolBody } {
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

  return { presentation, body };
}

export function buildTurnRanges(
  messages: readonly Message[],
  turnMeta: ReadonlyMap<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >,
): TurnRange[] {
  const ranges: TurnRange[] = [];
  const prefix = createHash('sha256');
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    const id = first.turnId ?? `prefix:${first.id}`;
    const meta = turnMeta.get(id);
    const status = meta?.status ?? 'completed';
    const hash = createHash('sha256').update(JSON.stringify([id, status]) + '\n');
    let end = start;
    do {
      hash.update(JSON.stringify(messages[end]) + '\n');
      end++;
    } while (
      end < messages.length &&
      (messages[end].turnId ?? `prefix:${messages[end].id}`) === id
    );
    const revision = hash.digest('base64url');
    ranges.push({
      id,
      start,
      end,
      status,
      ...(meta?.startedAt && { startedAt: meta.startedAt }),
      ...(meta?.completedAt && { completedAt: meta.completedAt }),
      revision,
      previousRevision: prefix.copy().digest('base64url'),
    });
    prefix.update(revision);
    start = end;
  }
  return ranges;
}

export function buildSnapshotFromAcpUpdates(
  nativeId: string,
  updates: readonly AcpSessionUpdate[],
  firstTurnIndex = 0,
  firstTurnId?: string,
  turnRequestIds?: Readonly<Record<string, string>>,
): TranscriptSnapshot {
  const messages: Message[] = [];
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
        messages.push(currentUserMsg);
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
        messages.push({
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
        messages.push(currentThoughtMsg);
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
        messages.push(currentAssistantMsg);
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
            : rawStatus === 'in_progress' || rawStatus === 'pending'
              ? 'running'
              : rawStatus === 'cancelled' || rawStatus === 'canceled'
                ? 'interrupted'
                : (existing?.status ?? 'unknown');
      const exitCode = typeof outputText === 'string' ? parseExitCode(outputText) : undefined;
      const planSteps =
        (isUpdateStepsName(name) || isUpdateStepsName(title)) &&
        status !== 'failed' &&
        status !== 'interrupted'
          ? parsePlanSteps(args.steps)
          : [];
      const msgIndex = existing?.msgIndex ?? messages.length;
      if (planSteps.length > 0) {
        toolBodies.delete(`${turnId}/${itemId}`);
        messages[msgIndex] = {
          id: `${turnId}/${itemId}`,
          turnId,
          nativeType: 'plan',
          role: 'assistant',
          text: '',
          presentation: { kind: 'plan', steps: planSteps },
        };
      } else {
        const { presentation, body } = buildToolPresentation(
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
        const rev = createHash('sha256').update(JSON.stringify(body)).digest('hex');
        toolBodies.set(`${turnId}/${itemId}`, {
          turnId,
          itemId,
          revision: rev,
          body,
        });
        messages[msgIndex] = {
          id: `${turnId}/${itemId}`,
          turnId,
          nativeType: 'toolCall',
          role: 'tool',
          text: title || name,
          presentation,
        };
      }
      toolIndexById.set(itemId, {
        msgIndex,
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
        messages.push({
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

  alignAcpAssistantPhases(messages);

  const serialized = JSON.stringify(messages);
  return {
    revision: createHash('sha256').update(serialized).digest('base64url'),
    bytes: Buffer.byteLength(serialized),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
  };
}

export function applyToolBodyMode(
  messages: readonly Message[],
  toolBodies: ReadonlyMap<string, StoredToolBody>,
  mode?: 'on-demand',
): Message[] {
  if (mode !== 'on-demand') return [...messages];
  return messages.map((message) => {
    if (message.presentation?.kind !== 'tool' || !message.turnId || !message.presentation.callId) {
      return message;
    }
    const stored = toolBodies.get(`${message.turnId}/${message.presentation.callId}`);
    if (!stored || Object.keys(stored.body).length === 0) return message;
    const { input: _input, output: _output, changes: _changes, ...compact } = message.presentation;
    return {
      ...message,
      presentation: {
        ...compact,
        bodyRef: {
          turnId: stored.turnId,
          itemId: stored.itemId,
          revision: stored.revision,
        },
      },
    };
  });
}

function summarizeRanges(ranges: readonly TurnRange[]): TurnSummary[] {
  return ranges.map((range) => ({
    id: range.id,
    status: range.status,
    previousRevision: range.previousRevision,
    ...(range.startedAt && { startedAt: range.startedAt }),
    ...(range.completedAt && { completedAt: range.completedAt }),
  }));
}

export function paginateSnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  count: number,
  before?: string,
  toolBodies?: 'on-demand',
): TranscriptPage {
  const { ranges } = snapshot;
  const cursor = (turn: TurnRange) =>
    `${nativeId}.${encodeURIComponent(turn.id)}.${turn.previousRevision}`;
  if (before !== undefined && !before.startsWith(nativeId + '.')) {
    throw new PierError('invalid_request', '历史游标不属于这段会话。', 400);
  }
  const end =
    before === undefined ? ranges.length : ranges.findIndex((turn) => cursor(turn) === before);
  if (end < 0) {
    throw new PierError('history_changed', '原生会话历史已变化，请刷新会话。', 409);
  }
  const start = Math.max(0, end - count);
  const selected = ranges.slice(start, end);
  const windowMessages = selected.flatMap(({ start: s, end: e, id }) =>
    snapshot.messages.slice(s, e).map((msg) => (msg.turnId ? msg : { ...msg, turnId: id })),
  );
  return {
    messages: applyToolBodyMode(windowMessages, snapshot.toolBodies, toolBodies),
    turns: summarizeRanges(selected),
    history: start > 0 ? { before: cursor(ranges[start]) } : {},
  };
}

export function observeSnapshot(
  snapshot: TranscriptSnapshot,
  request: HistoryObservationRequest,
): { messages: Message[]; turns: TurnSummary[]; observation: HistoryObservation } {
  const { ranges } = snapshot;
  const inventory: ObservedTurn[] = ranges.map(({ id, revision }) => ({ id, revision }));
  const checkpoint = request.checkpoint ?? [];
  const reshaped = inventory.some(
    ({ id }, index) => checkpoint[index] && checkpoint[index].id !== id,
  );
  let selected: TurnRange[];
  if (request.rewritten || reshaped) {
    selected = [...ranges];
  } else {
    const dirty = new Set(request.changedTurns);
    selected = ranges.filter(
      (range, index) =>
        checkpoint[index]?.revision !== range.revision ||
        index === ranges.length - 1 ||
        range.status === 'running' ||
        dirty.has(range.id),
    );
  }
  const messages = selected.flatMap(({ start, end, id }) =>
    snapshot.messages.slice(start, end).map((msg) => (msg.turnId ? msg : { ...msg, turnId: id })),
  );
  return {
    messages,
    turns: summarizeRanges(ranges),
    observation: {
      turns: inventory,
      readTurns: selected.map(({ id }) => id),
    },
  };
}

export function resolveStoredToolBody(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: TranscriptSnapshot,
  ref: ToolBodyRef,
): NativeToolBody {
  const entry = snapshot.toolBodies.get(`${ref.turnId}/${ref.itemId}`);
  if (!entry) {
    throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
  }
  if (entry.revision !== ref.revision) {
    throw new PierError('tool_body_changed', '这条工具记录已更新，请刷新会话。', 409);
  }
  return { source, body: entry.body };
}

export function decodeBase64Image(base64: string | undefined): Uint8Array {
  const maxImageBytes = 24 * 1024 * 1024;
  if (base64 && base64.length > Math.ceil(maxImageBytes / 3) * 4) {
    throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
  }
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new PierError('image_unavailable', '该原生会话的图片已不可用。', 404);
  }
  return Buffer.from(base64, 'base64');
}

export function slicePrefixSnapshot(
  snapshot: TranscriptSnapshot,
  turnCount: number,
): TranscriptSnapshot {
  const count = Math.max(0, Math.min(turnCount, snapshot.ranges.length));
  if (count === 0) {
    return {
      revision: 'empty-prefix',
      bytes: 0,
      messages: [],
      ranges: [],
      toolBodies: new Map(),
      images: new Map(),
    };
  }
  const messages: Message[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const images = new Map<string, StoredImage>();
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();

  for (let idx = 0; idx < count; idx++) {
    const range = snapshot.ranges[idx];
    const newTurnId = `inherited-${idx}`;
    turnMeta.set(newTurnId, {
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
    });
    for (const msg of snapshot.messages.slice(range.start, range.end)) {
      let presentation = msg.presentation;
      if (presentation?.kind === 'tool' && presentation.callId) {
        const stored = snapshot.toolBodies.get(`${range.id}/${presentation.callId}`);
        if (stored) {
          toolBodies.set(`${newTurnId}/${stored.itemId}`, { ...stored, turnId: newTurnId });
        }
        if (presentation.bodyRef) {
          presentation = {
            ...presentation,
            bodyRef: { ...presentation.bodyRef, turnId: newTurnId },
          };
        }
      } else if (presentation?.kind === 'attachment' && presentation.imageKey) {
        const image = snapshot.images.get(presentation.imageKey);
        if (image) images.set(image.key, image);
      }
      messages.push({
        ...msg,
        id: `inherited/${idx}/${msg.id}`,
        turnId: newTurnId,
        ...(presentation && { presentation }),
      });
    }
  }

  alignAcpAssistantPhases(messages);

  const serialized = JSON.stringify(messages);
  return {
    revision: createHash('sha256').update(serialized).digest('base64url'),
    bytes: Buffer.byteLength(serialized),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
    firstStepIndex: 0,
  };
}

export function assignTurnInputSourceMessageId(
  messages: Message[],
  range: Pick<TurnRange, 'start' | 'end'>,
  sourceMessageId: string,
): void {
  const firstMsg = messages[range.start];
  if (!firstMsg || firstMsg.role !== 'user') return;
  const originalSourceId = firstMsg.sourceMessageId;
  messages[range.start] = { ...firstMsg, sourceMessageId };
  for (let idx = range.start + 1; idx < range.end; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'user') break;
    if (
      originalSourceId
        ? msg.sourceMessageId !== originalSourceId
        : msg.presentation?.kind !== 'attachment'
    ) {
      break;
    }
    messages[idx] = { ...msg, sourceMessageId };
  }
}

export function mergeSnapshots(
  prefix: TranscriptSnapshot,
  tail: TranscriptSnapshot,
): TranscriptSnapshot {
  if (prefix.ranges.length === 0) return tail;
  if (tail.ranges.length === 0) return prefix;

  const messages = [...prefix.messages, ...tail.messages];
  const toolBodies = new Map<string, StoredToolBody>([...prefix.toolBodies, ...tail.toolBodies]);
  const images = new Map<string, StoredImage>([...prefix.images, ...tail.images]);
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();
  for (const range of [...prefix.ranges, ...tail.ranges]) {
    turnMeta.set(range.id, {
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
    });
  }

  return {
    revision: `${prefix.revision}+${tail.revision}`,
    bytes: prefix.bytes + tail.bytes,
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    lastReplyModel: tail.lastReplyModel ?? prefix.lastReplyModel,
    firstStepIndex: 0,
  };
}

export function buildHistoryPage(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: TranscriptSnapshot,
  request: HistoryRequest,
): NativeHistoryPage {
  return {
    source,
    ...paginateSnapshot(
      source.nativeId,
      snapshot,
      request.turns,
      request.before,
      request.toolBodies,
    ),
  };
}

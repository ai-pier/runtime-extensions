import { createHash } from 'node:crypto';
import {
  PierError,
  type DetailReadOptions,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type ToolBody,
  type ToolBodyRef,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';

export interface StoredToolBody {
  readonly turnId: string;
  readonly itemId: string;
  readonly revision: string;
  readonly body: ToolBody;
}

export interface TurnRange {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly status: TurnSummary['status'];
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly revision: string;
  readonly previousRevision: string;
}

export interface TranscriptWindowSource {
  readonly messages: readonly Message[];
  readonly ranges: readonly TurnRange[];
  readonly toolBodies: ReadonlyMap<string, StoredToolBody>;
}

export function buildTurnRanges(
  messages: readonly Message[],
  turnMeta: ReadonlyMap<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string; durationMs?: number }
  >,
): TurnRange[] {
  const ranges: TurnRange[] = [];
  const prefix = createHash('sha256');
  let start = 0;
  while (start < messages.length) {
    const first = messages[start]!;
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
      (messages[end]!.turnId ?? `prefix:${messages[end]!.id}`) === id
    );
    const revision = hash.digest('base64url');
    ranges.push({
      id,
      start,
      end,
      status,
      ...(meta?.startedAt && { startedAt: meta.startedAt }),
      ...(meta?.completedAt && { completedAt: meta.completedAt }),
      ...(meta?.durationMs !== undefined && { durationMs: meta.durationMs }),
      revision,
      previousRevision: prefix.copy().digest('base64url'),
    });
    prefix.update(revision);
    start = end;
  }
  return ranges;
}

function cloneMessage(message: Message): Message {
  return message.presentation
    ? { ...message, presentation: structuredClone(message.presentation) }
    : { ...message };
}

export function applyToolBodyMode(
  messages: readonly Message[],
  toolBodies: ReadonlyMap<string, StoredToolBody>,
  mode?: 'on-demand',
): Message[] {
  if (mode !== 'on-demand') return messages.map(cloneMessage);
  return messages.map((message) => {
    if (message.presentation?.kind !== 'tool' || !message.turnId || !message.presentation.callId) {
      return cloneMessage(message);
    }
    const stored = toolBodies.get(`${message.turnId}/${message.presentation.callId}`);
    if (!stored || Object.keys(stored.body).length === 0) return cloneMessage(message);
    const { input: _input, output: _output, changes: _changes, ...compact } = message.presentation;
    return {
      ...message,
      presentation: structuredClone({
        ...compact,
        bodyRef: {
          turnId: stored.turnId,
          itemId: stored.itemId,
          revision: stored.revision,
        },
      }),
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
    ...(range.durationMs !== undefined && { durationMs: range.durationMs }),
  }));
}

export function paginateTranscript(
  nativeId: string,
  snapshot: TranscriptWindowSource,
  count: number,
  before?: string,
  toolBodiesMode?: 'on-demand',
): TranscriptPage {
  const { ranges } = snapshot;
  const cursor = (turn: TurnRange) =>
    `${nativeId}.${encodeURIComponent(turn.id)}.${turn.previousRevision}`;
  if (before !== undefined && !before.startsWith(`${nativeId}.`)) {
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
    messages: applyToolBodyMode(windowMessages, snapshot.toolBodies, toolBodiesMode),
    turns: summarizeRanges(selected),
    history: start > 0 ? { before: cursor(ranges[start]!) } : {},
  };
}

export function projectTranscriptPage(
  nativeId: string,
  snapshot: TranscriptWindowSource,
  options?: DetailReadOptions,
): TranscriptPage {
  if (options?.recentTurns !== undefined) {
    return paginateTranscript(
      nativeId,
      snapshot,
      options.recentTurns,
      undefined,
      options.toolBodies,
    );
  }
  return {
    messages: applyToolBodyMode(snapshot.messages, snapshot.toolBodies, options?.toolBodies),
    turns: summarizeRanges(snapshot.ranges),
    history: {},
  };
}

export function buildHistoryPage(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: TranscriptWindowSource,
  request: HistoryRequest,
): NativeHistoryPage {
  return {
    source,
    ...paginateTranscript(
      source.nativeId,
      snapshot,
      request.turns,
      request.before,
      request.toolBodies,
    ),
  };
}

export function resolveStoredToolBody(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: Pick<TranscriptWindowSource, 'toolBodies'>,
  ref: ToolBodyRef,
): NativeToolBody {
  const entry = snapshot.toolBodies.get(`${ref.turnId}/${ref.itemId}`);
  if (!entry) {
    throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
  }
  if (entry.revision !== ref.revision) {
    throw new PierError('tool_body_changed', '这条工具记录已更新，请刷新会话。', 409);
  }
  return { source: { ...source }, body: structuredClone(entry.body) };
}

import { createHash } from 'node:crypto';
import {
  PierError,
  type Activity,
  type DetailReadOptions,
  type HistoryObservation,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type ObservedTurn,
  type ToolBody,
  type ToolBodyRef,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';

import { selectLatestPlan } from '@ai-pier/core/timeline';
import type { TurnFocus } from './progress.ts';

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
  focus?: TurnFocus;
  revision: string;
  bytes: number;
  messages: Message[];
  ranges: TurnRange[];
  toolBodies: Map<string, StoredToolBody>;
  images: Map<string, StoredImage>;
  lastReplyModel?: string;
  firstStepIndex?: number;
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

/** Commands exceeding this UTF-8 byte size are compacted to a preview in `on-demand` mode. */
export const ON_DEMAND_COMMAND_MAX_BYTES = 1024;
/** Target UTF-8 byte budget for compacted `on-demand` command previews. */
export const ON_DEMAND_COMMAND_PREVIEW_BYTES = 512;

function compactUtf8Preview(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let cut = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
    cut = i;
  }
  return text.slice(0, cut) + '…';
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
    const compactCommand =
      compact.command &&
      stored.body.command?.text &&
      Buffer.byteLength(compact.command.text, 'utf8') > ON_DEMAND_COMMAND_MAX_BYTES
        ? {
            ...compact.command,
            text: compactUtf8Preview(compact.command.text, ON_DEMAND_COMMAND_PREVIEW_BYTES),
          }
        : compact.command;
    const compactText =
      Buffer.byteLength(message.text, 'utf8') > ON_DEMAND_COMMAND_MAX_BYTES
        ? compactUtf8Preview(message.text, ON_DEMAND_COMMAND_PREVIEW_BYTES)
        : message.text;
    return {
      ...message,
      text: compactText,
      presentation: {
        ...compact,
        ...(compactCommand && { command: compactCommand }),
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

function activityWithFocus(activity: Activity, snapshot: TranscriptSnapshot): Activity {
  const { focus } = snapshot;
  if (activity.state !== 'running' || !focus || focus.turnId !== snapshot.ranges.at(-1)?.id) {
    return activity;
  }
  return { ...activity, focus: { text: focus.text, ...(focus.since && { since: focus.since }) } };
}

function planMetadata(snapshot: TranscriptSnapshot) {
  const latestPlan = selectLatestPlan(snapshot.messages);
  return latestPlan ? { latestPlan } : {};
}

/** Read the same reconciled snapshot for full detail, bounded history and observation. */
export function projectSnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  activity: Activity,
  selection?: DetailReadOptions | { observe: HistoryObservationRequest },
) {
  let page: TranscriptPage;
  let observation: HistoryObservation | undefined;
  if (selection && 'observe' in selection) {
    const { observation: history, ...observed } = observeSnapshot(snapshot, selection.observe);
    observation = history;
    page = observed;
  } else if (selection?.recentTurns !== undefined) {
    page = paginateSnapshot(
      nativeId,
      snapshot,
      selection.recentTurns,
      undefined,
      selection.toolBodies,
    );
  } else {
    page = {
      messages: applyToolBodyMode(snapshot.messages, snapshot.toolBodies, selection?.toolBodies),
      turns: summarizeRanges(snapshot.ranges),
      ...planMetadata(snapshot),
    };
  }
  return { activity: activityWithFocus(activity, snapshot), page, observation };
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
    ...planMetadata(snapshot),
    messages: applyToolBodyMode(windowMessages, snapshot.toolBodies, toolBodies),
    turns: summarizeRanges(selected),
    history: start > 0 ? { before: cursor(ranges[start]) } : {},
  };
}

export function observeSnapshot(
  snapshot: TranscriptSnapshot,
  request: HistoryObservationRequest,
): Pick<TranscriptPage, 'latestPlan'> & {
  messages: Message[];
  turns: TurnSummary[];
  observation: HistoryObservation;
} {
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
    ...planMetadata(snapshot),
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
    ...(tail.focus && { focus: tail.focus }),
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

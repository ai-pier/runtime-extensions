import { createHash, type Hash } from 'node:crypto';
import type { Message, TurnSummary } from '@ai-pier/core';
import type {
  StoredImage,
  StoredToolBody,
  TranscriptSnapshot,
  TurnFocus,
  TurnRange,
} from '@ai-pier/adapter-acp/core';
import type { NativeErrorStep } from './native-errors.ts';
import { projectRowSegment, type RawTranscriptRow, type SnapshotReuseIndex } from './transcript.ts';

/**
 * Cached per-turn range revision. The revision hash covers the turn's status
 * and every message; stable (identity-equal) message groups reuse it without
 * re-serializing the whole history on each append.
 */
export interface CachedTurnRange {
  revision: string;
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
  messages: Message[];
}

export type TurnMetaEntry = {
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
};

/**
 * Incremental equivalent of the shared `buildTurnRanges` hash chain. The hash
 * contract (domain prefix, per-line JSON, base64url, prefix chaining) must
 * stay byte-identical; the transcript equality tests guard against drift.
 * Only turns whose message identities or metadata changed are re-hashed.
 */
export function buildTurnRangesCached(
  messages: readonly Message[],
  turnMeta: ReadonlyMap<string, TurnMetaEntry>,
  cache?: Map<string, CachedTurnRange>,
  prefix: Hash = createHash('sha256'),
  baseMessageOffset = 0,
): TurnRange[] {
  const ranges: TurnRange[] = [];
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    const id = first.turnId ?? `prefix:${first.id}`;
    const meta = turnMeta.get(id);
    const status = meta?.status ?? 'completed';
    let end = start;
    while (end < messages.length && (messages[end].turnId ?? `prefix:${messages[end].id}`) === id) {
      end++;
    }
    const group = messages.slice(start, end);
    const startedAt = meta?.startedAt;
    const completedAt = meta?.completedAt;
    const cached = cache?.get(id);
    const unchanged =
      cached !== undefined &&
      cached.status === status &&
      cached.startedAt === startedAt &&
      cached.completedAt === completedAt &&
      cached.messages.length === group.length &&
      cached.messages.every((message, index) => message === group[index]);

    let revision: string;
    if (unchanged && cached) {
      revision = cached.revision;
    } else {
      const hash = createHash('sha256').update(JSON.stringify([id, status]) + '\n');
      for (const message of group) hash.update(JSON.stringify(message) + '\n');
      revision = hash.digest('base64url');
      cache?.set(id, {
        revision,
        status,
        ...(startedAt && { startedAt }),
        ...(completedAt && { completedAt }),
        messages: group,
      });
    }

    ranges.push({
      id,
      start: baseMessageOffset + start,
      end: baseMessageOffset + end,
      status,
      ...(startedAt && { startedAt }),
      ...(completedAt && { completedAt }),
      revision,
      previousRevision: prefix.copy().digest('base64url'),
    });
    prefix.update(revision);
    start = end;
  }
  return ranges;
}

function isUserInputRow(row: RawTranscriptRow): boolean {
  return row.type === 'USER_INPUT' || row.source === 'USER_EXPLICIT';
}

function isPlannerWithToolCalls(row: RawTranscriptRow): boolean {
  return (
    row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls) && row.tool_calls.length > 0
  );
}

/**
 * Two-level incremental projection state for one append-only Agy JSONL transcript:
 *
 * 1. Completed prefix turns are frozen into immutable `prefixMessages`, `prefixRanges`,
 *    `prefixHash`, `prefixToolBodies`, and `prefixImages`.
 * 2. Within the currently active trailing turn, already-closed rows (user inputs,
 *    tool-free planner responses, completed tool batches) are also frozen into
 *    `tailFrozenMessages` with a rolling per-status SHA-256 hash (`tailHashByStatus`),
 *    keeping only the last open `PLANNER_RESPONSE(tool_calls) + GENERIC*` batch in
 *    `tailOpenRows`.
 *
 * Appending a line to either a 20 MiB multi-turn or a 20 MiB single-turn (1,280+
 * responses) transcript projects and hashes only the newly appended row(s) in O(1)
 * while staying 100% byte-identical to cold `buildSnapshotFromRows`.
 */
export interface IncrementalProjectionState {
  nativeId: string;
  errorsRevision: string;
  /** Number of raw rows already frozen (prefix turns + closed rows of the tail turn). */
  frozenRowCount: number;
  /** Cursor into `nativeErrors` consumed by frozen rows. */
  frozenErrorCursor: number;
  prefixMessages: Message[];
  prefixRanges: TurnRange[];
  prefixHash: Hash;
  prefixToolBodies: Map<string, StoredToolBody>;
  prefixImages: Map<string, StoredImage>;
  prefixLastReplyModel?: string;
  firstStepIndex?: number;
  /** Active trailing turn state. */
  tailTurnId: string;
  tailMeta?: TurnMetaEntry;
  tailFocus?: TurnFocus;
  tailLastReplyModel?: string;
  tailFrozenMessages: Message[];
  tailFrozenToolBodies: Map<string, StoredToolBody>;
  tailFrozenImages: Map<string, StoredImage>;
  /** Rolling SHA-256 over `[tailTurnId, status]` + `tailFrozenMessages` keyed by status. */
  tailHashByStatus: Map<TurnSummary['status'], Hash>;
  /** Unclosed trailing rows (at most one `PLANNER_RESPONSE(calls>0)` plus its `GENERIC` outputs). */
  tailOpenRows: RawTranscriptRow[];
  /** Incrementally tracked V8 heap estimate (bytes) for frozen messages, tool bodies, and images. */
  estimatedBytes: number;
  reuse: SnapshotReuseIndex;
}

function estimateStringBytes(value: string | undefined): number {
  return value ? value.length : 0;
}

function estimateUnknownBytes(value: unknown, depth = 0): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateStringBytes(value);
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (depth >= 4) return 64;
  if (Array.isArray(value)) {
    let total = 32;
    for (const item of value) total += estimateUnknownBytes(item, depth + 1);
    return total;
  }
  if (typeof value === 'object') {
    let total = 64;
    for (const [k, v] of Object.entries(value)) {
      total += estimateStringBytes(k) + estimateUnknownBytes(v, depth + 1);
    }
    return total;
  }
  return 0;
}

function estimateToolBodyFields(body: StoredToolBody['body']): number {
  let bytes = 0;
  if (body.command) {
    bytes += 64 + estimateStringBytes(body.command.text) + estimateStringBytes(body.command.title);
  }
  if (body.input !== undefined) bytes += estimateUnknownBytes(body.input);
  if (body.output !== undefined) bytes += estimateUnknownBytes(body.output);
  if (body.changes) {
    for (const change of body.changes) {
      bytes += 96 + estimateStringBytes(change.path) + estimateStringBytes(change.diff);
    }
  }
  return bytes;
}

function estimateMessageBytes(message: Message, hasExternalToolBody: boolean): number {
  let bytes = 256 + estimateStringBytes(message.text);
  if (message.presentation) {
    if (message.presentation.kind === 'tool') {
      bytes += estimateStringBytes(message.presentation.name);
      // When the full payload is stored in `toolBodies`, both objects share the same
      // string references in V8; count the body payload once in `toolBodies`.
      if (!hasExternalToolBody && !message.presentation.bodyRef) {
        bytes += estimateToolBodyFields(message.presentation);
      }
    } else if (message.presentation.kind === 'notice') {
      bytes +=
        estimateStringBytes(message.presentation.title) +
        estimateUnknownBytes(message.presentation.detail);
    }
  }
  return bytes;
}

function estimateToolBodyBytes(entry: StoredToolBody): number {
  return 256 + estimateToolBodyFields(entry.body);
}

export function estimateSnapshotMemoryBytes(snapshot: TranscriptSnapshot): number {
  let bytes = 4096 + snapshot.ranges.length * 160;
  for (const message of snapshot.messages) {
    bytes += estimateMessageBytes(message, snapshot.toolBodies.has(message.id));
  }
  for (const entry of snapshot.toolBodies.values()) bytes += estimateToolBodyBytes(entry);
  bytes += snapshot.images.size * 256;
  return bytes;
}

export function createIncrementalProjection(
  nativeId: string,
  errorsRevision: string,
): IncrementalProjectionState {
  return {
    nativeId,
    errorsRevision,
    frozenRowCount: 0,
    frozenErrorCursor: 0,
    prefixMessages: [],
    prefixRanges: [],
    prefixHash: createHash('sha256'),
    prefixToolBodies: new Map(),
    prefixImages: new Map(),
    tailTurnId: 'turn-0',
    tailFrozenMessages: [],
    tailFrozenToolBodies: new Map(),
    tailFrozenImages: new Map(),
    tailHashByStatus: new Map(),
    tailOpenRows: [],
    estimatedBytes: 4096,
    reuse: {
      messages: new Map<string, Message>(),
      bodies: new Map<string, StoredToolBody>(),
      ranges: new Map<string, CachedTurnRange>(),
    },
  };
}

function getOrSeedTailHash(state: IncrementalProjectionState, status: TurnSummary['status']): Hash {
  let hash = state.tailHashByStatus.get(status);
  if (!hash) {
    hash = createHash('sha256').update(JSON.stringify([state.tailTurnId, status]) + '\n');
    for (const msg of state.tailFrozenMessages) {
      hash.update(JSON.stringify(msg) + '\n');
    }
    state.tailHashByStatus.set(status, hash);
  }
  return hash;
}

function appendFrozenTailMessages(
  state: IncrementalProjectionState,
  newMessages: readonly Message[],
): void {
  if (newMessages.length === 0) return;
  const activeStatus = state.tailMeta?.status ?? 'completed';
  // Ensure at least the current active status has a rolling hash seeded before pushing.
  getOrSeedTailHash(state, activeStatus);
  for (const msg of newMessages) {
    state.tailFrozenMessages.push(msg);
    const serialized = JSON.stringify(msg) + '\n';
    for (const hash of state.tailHashByStatus.values()) {
      hash.update(serialized);
    }
  }
}

/**
 * Project a closed batch of rows belonging to the current trailing turn and fold
 * them into `tailFrozen*` and the rolling SHA-256 hash.
 */
function foldRowsIntoTailFrozen(
  state: IncrementalProjectionState,
  rows: readonly RawTranscriptRow[],
  nativeErrors: readonly NativeErrorStep[],
  finalErrorCutoffStep?: number,
  closeTrailingRunningTurn = false,
): void {
  if (rows.length === 0 && finalErrorCutoffStep === undefined && !closeTrailingRunningTurn) return;

  const projected = projectRowSegment({
    nativeId: state.nativeId,
    rows,
    rowOffset: state.frozenRowCount,
    initialTurnId: state.tailTurnId,
    initialTurnMeta: state.tailMeta,
    initialFocus: state.tailFocus,
    initialFirstStepIndex: state.firstStepIndex,
    initialErrorCursor: state.frozenErrorCursor,
    nativeErrors,
    finalErrorCutoffStep,
    closeTrailingRunningTurn,
    reuse: state.reuse,
  });

  state.tailMeta = projected.turnMeta.get(state.tailTurnId);
  state.tailFocus = projected.focus;
  if (projected.lastReplyModel !== undefined) {
    state.tailLastReplyModel = projected.lastReplyModel;
  }
  if (state.firstStepIndex === undefined && projected.firstStepIndex !== undefined) {
    state.firstStepIndex = projected.firstStepIndex;
  }
  appendFrozenTailMessages(state, projected.messages);
  for (const msg of projected.messages) {
    state.estimatedBytes += estimateMessageBytes(msg, projected.toolBodies.has(msg.id));
  }
  for (const [key, body] of projected.toolBodies) {
    const prev = state.tailFrozenToolBodies.get(key) ?? state.prefixToolBodies.get(key);
    if (prev) state.estimatedBytes -= estimateToolBodyBytes(prev);
    state.tailFrozenToolBodies.set(key, body);
    state.estimatedBytes += estimateToolBodyBytes(body);
  }
  for (const [key, image] of projected.images) {
    if (!state.tailFrozenImages.has(key) && !state.prefixImages.has(key)) {
      state.estimatedBytes += 256;
    }
    state.tailFrozenImages.set(key, image);
  }
  state.frozenRowCount += rows.length;
  state.frozenErrorCursor = projected.errorCursor;
  // Once rows are folded into frozen storage they are never re-projected, so drop
  // their reuse-index entries to avoid pinning a second full-history map in heap.
  state.reuse.messages.clear();
  state.reuse.bodies.clear();
}

function flushOpenTailRows(
  state: IncrementalProjectionState,
  nativeErrors: readonly NativeErrorStep[],
  finalErrorCutoffStep?: number,
  closeTrailingRunningTurn = false,
): void {
  if (
    state.tailOpenRows.length === 0 &&
    finalErrorCutoffStep === undefined &&
    !closeTrailingRunningTurn
  ) {
    return;
  }
  const rows = state.tailOpenRows;
  state.tailOpenRows = [];
  foldRowsIntoTailFrozen(state, rows, nativeErrors, finalErrorCutoffStep, closeTrailingRunningTurn);
}

/**
 * Freeze the entire current trailing turn into the immutable multi-turn prefix
 * right before a new `USER_INPUT` starts the next turn.
 */
function freezeCurrentTailTurn(
  state: IncrementalProjectionState,
  nextUserStepIndex: number | undefined,
  nativeErrors: readonly NativeErrorStep[],
): void {
  if (state.tailFrozenMessages.length === 0 && state.tailOpenRows.length === 0) return;

  flushOpenTailRows(state, nativeErrors, nextUserStepIndex, true);

  if (state.tailFrozenMessages.length > 0) {
    const baseMessageOffset = state.prefixMessages.length;
    const status = state.tailMeta?.status ?? 'completed';
    const startedAt = state.tailMeta?.startedAt;
    const completedAt = state.tailMeta?.completedAt;
    const revision = getOrSeedTailHash(state, status).copy().digest('base64url');
    const previousRevision = state.prefixHash.copy().digest('base64url');

    for (const msg of state.tailFrozenMessages) {
      state.prefixMessages.push(msg);
    }
    state.prefixRanges.push({
      id: state.tailTurnId,
      start: baseMessageOffset,
      end: state.prefixMessages.length,
      status,
      ...(startedAt && { startedAt }),
      ...(completedAt && { completedAt }),
      revision,
      previousRevision,
    });
    state.prefixHash.update(revision);
  }

  for (const [key, body] of state.tailFrozenToolBodies) {
    state.prefixToolBodies.set(key, body);
  }
  for (const [key, image] of state.tailFrozenImages) {
    state.prefixImages.set(key, image);
  }
  if (state.tailLastReplyModel !== undefined) {
    state.prefixLastReplyModel = state.tailLastReplyModel;
  }

  state.tailMeta = undefined;
  state.tailFocus = undefined;
  state.tailLastReplyModel = undefined;
  state.tailFrozenMessages = [];
  state.tailFrozenToolBodies.clear();
  state.tailFrozenImages.clear();
  state.tailHashByStatus.clear();
  state.tailOpenRows = [];
}

/**
 * Append newly parsed JSONL rows into the two-level incremental projection state.
 */
export function appendRowsToIncrementalProjection(
  state: IncrementalProjectionState,
  newRows: readonly RawTranscriptRow[],
  nativeErrors: readonly NativeErrorStep[],
): void {
  for (const row of newRows) {
    if (isUserInputRow(row)) {
      const nextStepIndex =
        typeof row.step_index === 'number'
          ? row.step_index
          : state.frozenRowCount + state.tailOpenRows.length;
      freezeCurrentTailTurn(
        state,
        typeof row.step_index === 'number' ? row.step_index : undefined,
        nativeErrors,
      );
      state.tailTurnId = `turn-${nextStepIndex}`;
      foldRowsIntoTailFrozen(state, [row], nativeErrors);
      continue;
    }

    if (row.type === 'GENERIC' && state.tailOpenRows.length > 0) {
      // Pairs with the currently open PLANNER_RESPONSE(tool_calls > 0).
      state.tailOpenRows.push(row);
      continue;
    }

    // Any non-GENERIC row closes any preceding open tool-call batch.
    if (state.tailOpenRows.length > 0) {
      flushOpenTailRows(state, nativeErrors);
    }

    if (isPlannerWithToolCalls(row)) {
      state.tailOpenRows.push(row);
    } else {
      foldRowsIntoTailFrozen(state, [row], nativeErrors);
    }
  }
}

/**
 * Materialize a complete `TranscriptSnapshot` in O(tailOpenRows) + O(1) rolling hash.
 */
export function materializeIncrementalSnapshot(
  state: IncrementalProjectionState,
  revision: string,
  bytes: number,
  nativeErrors: readonly NativeErrorStep[],
): TranscriptSnapshot {
  const hasTrailingErrors = state.frozenErrorCursor < nativeErrors.length;
  const needOpenProjection = state.tailOpenRows.length > 0 || hasTrailingErrors;

  let openMessages: readonly Message[] = [];
  let tailMeta = state.tailMeta;
  let focus = state.tailFocus;
  let tailLastReplyModel = state.tailLastReplyModel;
  let firstStepIndex = state.firstStepIndex;
  let openToolBodies: Map<string, StoredToolBody> | undefined;
  let openImages: Map<string, StoredImage> | undefined;

  if (needOpenProjection) {
    const tail = projectRowSegment({
      nativeId: state.nativeId,
      rows: state.tailOpenRows,
      rowOffset: state.frozenRowCount,
      initialTurnId: state.tailTurnId,
      initialTurnMeta: state.tailMeta,
      initialFocus: state.tailFocus,
      initialFirstStepIndex: state.firstStepIndex,
      initialErrorCursor: state.frozenErrorCursor,
      nativeErrors,
      finalErrorCutoffStep: Number.POSITIVE_INFINITY,
      closeTrailingRunningTurn: false,
      reuse: state.reuse,
    });
    openMessages = tail.messages;
    tailMeta = tail.turnMeta.get(state.tailTurnId) ?? tailMeta;
    focus = tail.focus;
    tailLastReplyModel = tail.lastReplyModel ?? tailLastReplyModel;
    firstStepIndex = firstStepIndex ?? tail.firstStepIndex;
    openToolBodies = tail.toolBodies;
    openImages = tail.images;
  }

  const totalTailMessages = state.tailFrozenMessages.length + openMessages.length;
  const messages =
    state.prefixMessages.length === 0
      ? openMessages.length === 0
        ? [...state.tailFrozenMessages]
        : [...state.tailFrozenMessages, ...openMessages]
      : totalTailMessages === 0
        ? [...state.prefixMessages]
        : openMessages.length === 0
          ? [...state.prefixMessages, ...state.tailFrozenMessages]
          : [...state.prefixMessages, ...state.tailFrozenMessages, ...openMessages];

  const ranges = [...state.prefixRanges];
  if (totalTailMessages > 0) {
    const firstTailMsg =
      state.tailFrozenMessages.length > 0 ? state.tailFrozenMessages[0] : openMessages[0];
    const rangeId = firstTailMsg.turnId ?? `prefix:${firstTailMsg.id}`;
    const status = tailMeta?.status ?? 'completed';
    const startedAt = tailMeta?.startedAt;
    const completedAt = tailMeta?.completedAt;

    const hash =
      rangeId === state.tailTurnId
        ? getOrSeedTailHash(state, status).copy()
        : (() => {
            const h = createHash('sha256').update(JSON.stringify([rangeId, status]) + '\n');
            for (const msg of state.tailFrozenMessages) h.update(JSON.stringify(msg) + '\n');
            return h;
          })();
    for (const msg of openMessages) {
      hash.update(JSON.stringify(msg) + '\n');
    }
    const tailRevision = hash.digest('base64url');
    const previousRevision = state.prefixHash.copy().digest('base64url');
    ranges.push({
      id: rangeId,
      start: state.prefixMessages.length,
      end: state.prefixMessages.length + totalTailMessages,
      status,
      ...(startedAt && { startedAt }),
      ...(completedAt && { completedAt }),
      revision: tailRevision,
      previousRevision,
    });
  }

  const toolBodies = new Map(state.prefixToolBodies);
  for (const [key, body] of state.tailFrozenToolBodies) {
    toolBodies.set(key, body);
  }
  if (openToolBodies) {
    for (const [key, body] of openToolBodies) {
      toolBodies.set(key, body);
    }
  }

  const images = new Map(state.prefixImages);
  for (const [key, image] of state.tailFrozenImages) {
    images.set(key, image);
  }
  if (openImages) {
    for (const [key, image] of openImages) {
      images.set(key, image);
    }
  }

  const lastReplyModel = tailLastReplyModel ?? state.prefixLastReplyModel;

  return {
    revision,
    bytes,
    ...(focus && { focus }),
    messages,
    ranges,
    toolBodies,
    images,
    lastReplyModel,
    ...(firstStepIndex !== undefined && { firstStepIndex }),
  };
}

export type TurnMetaMap = Map<
  string,
  { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
>;

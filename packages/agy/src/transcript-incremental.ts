import { createHash, type Hash } from 'node:crypto';
import type { Message, TurnSummary } from '@ai-pier/core';
import type {
  StoredImage,
  StoredToolBody,
  TranscriptSnapshot,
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

/**
 * Incremental projection state for one append-only Agy JSONL transcript.
 *
 * Completed prefix turns are frozen into immutable `prefixMessages`,
 * `prefixRanges`, `prefixHash`, `prefixToolBodies`, and `prefixImages`.
 * Only the trailing active turn's `RawTranscriptRow[]` is retained and
 * re-projected on each append, reducing 20 MB incremental tail updates from
 * O(all rows) to O(tail turn rows) while producing a byte-identical
 * `TranscriptSnapshot`.
 */
export interface IncrementalProjectionState {
  nativeId: string;
  errorsRevision: string;
  /** Number of raw rows already frozen into the immutable prefix. */
  prefixRowCount: number;
  /** Cursor into `nativeErrors` already consumed by the frozen prefix. */
  prefixErrorCursor: number;
  prefixMessages: Message[];
  prefixRanges: TurnRange[];
  prefixHash: Hash;
  prefixToolBodies: Map<string, StoredToolBody>;
  prefixImages: Map<string, StoredImage>;
  prefixLastReplyModel?: string;
  prefixFirstStepIndex?: number;
  /** Turn ID of the currently open trailing turn (`'turn-0'` before any USER_INPUT). */
  tailTurnId: string;
  /** Raw rows belonging exclusively to the trailing active turn. */
  tailRows: RawTranscriptRow[];
  reuse: SnapshotReuseIndex;
}

export function createIncrementalProjection(
  nativeId: string,
  errorsRevision: string,
): IncrementalProjectionState {
  return {
    nativeId,
    errorsRevision,
    prefixRowCount: 0,
    prefixErrorCursor: 0,
    prefixMessages: [],
    prefixRanges: [],
    prefixHash: createHash('sha256'),
    prefixToolBodies: new Map(),
    prefixImages: new Map(),
    tailTurnId: 'turn-0',
    tailRows: [],
    reuse: {
      messages: new Map<string, Message>(),
      bodies: new Map<string, StoredToolBody>(),
      ranges: new Map<string, CachedTurnRange>(),
    },
  };
}

function freezeCurrentTailTurn(
  state: IncrementalProjectionState,
  nextUserStepIndex: number | undefined,
  nativeErrors: readonly NativeErrorStep[],
): void {
  if (state.tailRows.length === 0) return;

  const projected = projectRowSegment({
    nativeId: state.nativeId,
    rows: state.tailRows,
    rowOffset: state.prefixRowCount,
    initialTurnId: state.tailTurnId,
    initialFirstStepIndex: state.prefixFirstStepIndex,
    initialErrorCursor: state.prefixErrorCursor,
    nativeErrors,
    finalErrorCutoffStep: nextUserStepIndex,
    closeTrailingRunningTurn: true,
    reuse: state.reuse,
  });

  const baseMessageOffset = state.prefixMessages.length;
  for (const msg of projected.messages) {
    state.prefixMessages.push(msg);
  }
  const newRanges = buildTurnRangesCached(
    projected.messages,
    projected.turnMeta,
    state.reuse.ranges,
    state.prefixHash,
    baseMessageOffset,
  );
  for (const range of newRanges) {
    state.prefixRanges.push(range);
  }
  for (const [key, body] of projected.toolBodies) {
    state.prefixToolBodies.set(key, body);
  }
  for (const [key, image] of projected.images) {
    state.prefixImages.set(key, image);
  }
  if (projected.lastReplyModel !== undefined) {
    state.prefixLastReplyModel = projected.lastReplyModel;
  }
  if (state.prefixFirstStepIndex === undefined && projected.firstStepIndex !== undefined) {
    state.prefixFirstStepIndex = projected.firstStepIndex;
  }
  state.prefixRowCount += state.tailRows.length;
  state.prefixErrorCursor = projected.errorCursor;
  state.tailRows = [];
}

/**
 * Append newly parsed JSONL rows into the incremental projection state.
 * Whenever a new `USER_INPUT` row arrives, the preceding trailing turn is
 * frozen into the immutable prefix and its raw rows are released.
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
          : state.prefixRowCount + state.tailRows.length;
      freezeCurrentTailTurn(
        state,
        typeof row.step_index === 'number' ? row.step_index : undefined,
        nativeErrors,
      );
      state.tailTurnId = `turn-${nextStepIndex}`;
    }
    state.tailRows.push(row);
  }
}

/**
 * Materialize a complete `TranscriptSnapshot` by projecting only `state.tailRows`
 * and combining them with the frozen immutable prefix.
 */
export function materializeIncrementalSnapshot(
  state: IncrementalProjectionState,
  revision: string,
  bytes: number,
  nativeErrors: readonly NativeErrorStep[],
): TranscriptSnapshot {
  const tail = projectRowSegment({
    nativeId: state.nativeId,
    rows: state.tailRows,
    rowOffset: state.prefixRowCount,
    initialTurnId: state.tailTurnId,
    initialFirstStepIndex: state.prefixFirstStepIndex,
    initialErrorCursor: state.prefixErrorCursor,
    nativeErrors,
    finalErrorCutoffStep: Number.POSITIVE_INFINITY,
    closeTrailingRunningTurn: false,
    reuse: state.reuse,
  });

  const baseMessageOffset = state.prefixMessages.length;
  const messages =
    tail.messages.length === 0
      ? [...state.prefixMessages]
      : [...state.prefixMessages, ...tail.messages];

  const tailPrefixHash = state.prefixHash.copy();
  const tailRanges = buildTurnRangesCached(
    tail.messages,
    tail.turnMeta,
    state.reuse.ranges,
    tailPrefixHash,
    baseMessageOffset,
  );
  const ranges =
    tailRanges.length === 0 ? [...state.prefixRanges] : [...state.prefixRanges, ...tailRanges];

  const toolBodies = new Map(state.prefixToolBodies);
  for (const [key, body] of tail.toolBodies) {
    toolBodies.set(key, body);
  }

  const images = new Map(state.prefixImages);
  for (const [key, image] of tail.images) {
    images.set(key, image);
  }

  const lastReplyModel = tail.lastReplyModel ?? state.prefixLastReplyModel;
  const firstStepIndex = state.prefixFirstStepIndex ?? tail.firstStepIndex;

  return {
    revision,
    bytes,
    ...(tail.focus && { focus: tail.focus }),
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

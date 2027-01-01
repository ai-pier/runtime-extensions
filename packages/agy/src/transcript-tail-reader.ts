import { type BigIntStats } from 'node:fs';
import { open, stat as defaultStat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import type { HistoryRequest, TranscriptPage } from '@ai-pier/core';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';
import {
  ensureImageAssetIndexLoaded,
  resolveRegisteredAssetIdSync,
  type ImageKeyResolver,
} from './input-binding/index.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  estimateSnapshotMemoryBytes,
  materializeIncrementalSnapshot,
} from './transcript-incremental.ts';
import { readHandleRangeIntoSink, type LineParseSink } from './transcript-stream.ts';
import { seedUsedTurnIdCounts } from './transcript-turn-boundary.ts';
import { tryLoadFreshTurnIndex } from './transcript-turn-index.ts';
import {
  parseWindowLines,
  readColdTailWindow,
  readExactRange,
  verifyTailWindowIntegrity,
  type TailBuildState,
} from './transcript-tail-window.ts';

/** Progressive reverse-window steps retained for compatibility exports. */
export const AGY_TAIL_WINDOW_STEPS = [64 * 1024, 256 * 1024, 512 * 1024] as const;

/** Files smaller than this threshold are fast enough for standard full incremental snapshots. */
export const AGY_TAIL_MIN_FILE_BYTES = 2 * 1024 * 1024;
/** Total compact tail-state cache budget across all active sessions. */
export const AGY_TAIL_CACHE_MAX_BYTES = 12 * 1024 * 1024;
const TAIL_CACHE_IDLE_TTL_MS = 5 * 60_000;
const TAIL_COMPACT_REANCHOR_TURNS = 32;

export interface TranscriptTailSnapshot {
  snapshot: TranscriptSnapshot;
  hasEarlier: boolean;
  windowStartOffset: number;
  /** Number of turns guaranteed to be covered by this window from EOF. */
  coveredTurns: number;
}

export interface ReadTranscriptTailOptions {
  recentTurns: number;
  /** Minimum file size in bytes to engage reverse tail-window (default 2 MiB; tests may pass 0). */
  minFileBytes?: number;
  readErrors?: (profile: string, nativeId: string) => Promise<NativeErrorSet>;
}

const tailStates = new LRUCache<string, TailBuildState>({
  max: 32,
  maxSize: AGY_TAIL_CACHE_MAX_BYTES,
  sizeCalculation: (state) => Math.max(4096, state.estimatedBytes),
  ttl: TAIL_CACHE_IDLE_TTL_MS,
  updateAgeOnGet: true,
});

const tailReadQueues = new Map<string, Promise<void>>();
let lastTailBytesRead = 0;

export function getAgyTailCacheStats(): {
  entries: number;
  bytes: number;
  lastBytesRead: number;
  hasState: (filePath: string) => boolean;
} {
  return {
    entries: tailStates.size,
    bytes: tailStates.calculatedSize,
    lastBytesRead: lastTailBytesRead,
    hasState: (filePath: string) => tailStates.peek(filePath) !== undefined,
  };
}

export function clearAgyTailCache(): void {
  tailStates.clear();
  lastTailBytesRead = 0;
}

export function invalidateTailCacheForFile(filePath: string): void {
  tailStates.delete(filePath);
}

function fileRevisionOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function enqueueTailRead<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const prev = tailReadQueues.get(filePath) ?? Promise.resolve();
  const result = prev.then(task);
  const next: Promise<void> = result.then(
    () => undefined,
    () => undefined,
  );
  tailReadQueues.set(filePath, next);
  void next.finally(() => {
    if (tailReadQueues.get(filePath) === next) tailReadQueues.delete(filePath);
  });
  return result;
}

/**
 * Turn-indexed & warm byte-offset incremental tail reader for Agy transcripts.
 * Uses persisted turn offsets to pread only the requested trailing turn slice in a
 * single read (eliminating progressive 64K->256K->1M->4M->16M re-reads), falling back
 * cleanly to `readTranscriptSnapshot` when the file is absent or below `minFileBytes`.
 */
export async function readTranscriptTailWindow(
  profile: string,
  nativeId: string,
  options: ReadTranscriptTailOptions,
): Promise<TranscriptTailSnapshot | undefined> {
  const requestedTurns = Math.max(1, Math.floor(options.recentTurns));
  const minFileBytes = options.minFileBytes ?? AGY_TAIL_MIN_FILE_BYTES;
  const readErrors = options.readErrors ?? readNativeErrorSteps;
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );

  let preInfo: BigIntStats;
  try {
    preInfo = await defaultStat(filePath, { bigint: true });
    if (!preInfo.isFile() || preInfo.size === 0n || Number(preInfo.size) < minFileBytes) {
      return undefined;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }

  const [errors] = await Promise.all([
    readErrors(profile, nativeId),
    ensureImageAssetIndexLoaded(profile, nativeId),
  ]);
  const resolveImageKey: ImageKeyResolver = (imgPath) =>
    resolveRegisteredAssetIdSync(profile, nativeId, imgPath);
  const preRevision = `${fileRevisionOf(preInfo)}#${errors.revision}`;
  const hot = tailStates.get(filePath);
  if (
    hot &&
    hot.lastRevision === preRevision &&
    hot.lastSnapshot &&
    hot.coveredTurns >= requestedTurns &&
    hot.projection.nativeId === nativeId
  ) {
    lastTailBytesRead = 0;
    return {
      snapshot: hot.lastSnapshot,
      hasEarlier: hot.hasEarlier,
      windowStartOffset: hot.windowStartOffset,
      coveredTurns: hot.coveredTurns,
    };
  }

  return enqueueTailRead(filePath, async () => {
    let handle: FileHandle;
    try {
      handle = await open(filePath, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        tailStates.delete(filePath);
        return undefined;
      }
      throw error;
    }

    try {
      const info = await handle.stat({ bigint: true });
      const bytes = Number(info.size);
      if (!info.isFile() || bytes === 0 || bytes < minFileBytes) {
        return undefined;
      }
      const fileRevision = fileRevisionOf(info);
      const revision = `${fileRevision}#${errors.revision}`;
      let state = tailStates.get(filePath);

      if (
        state &&
        state.lastRevision === revision &&
        state.lastSnapshot &&
        state.coveredTurns >= requestedTurns &&
        state.projection.nativeId === nativeId
      ) {
        lastTailBytesRead = 0;
        return {
          snapshot: state.lastSnapshot,
          hasEarlier: state.hasEarlier,
          windowStartOffset: state.windowStartOffset,
          coveredTurns: state.coveredTurns,
        };
      }

      const sameSizeModified =
        state !== undefined &&
        bytes === state.size &&
        (state.mtimeNs !== info.mtimeNs || state.ctimeNs !== info.ctimeNs);
      const needsReanchor =
        state !== undefined &&
        state.hasEarlier &&
        state.projection.prefixRanges.length > TAIL_COMPACT_REANCHOR_TURNS;
      const canAppend =
        state !== undefined &&
        !sameSizeModified &&
        !needsReanchor &&
        state.dev === info.dev &&
        state.ino === info.ino &&
        bytes >= state.size &&
        state.coveredTurns >= requestedTurns &&
        state.projection.nativeId === nativeId &&
        state.projection.errorsRevision === errors.revision;

      let intact = false;
      if (canAppend && state) {
        intact = await verifyTailWindowIntegrity(handle, state);
      }

      if (!canAppend || !intact || !state) {
        tailStates.delete(filePath);
        const cold = await readColdTailWindow({
          profile,
          filePath,
          handle,
          info,
          nativeId,
          requestedTurns,
          errors,
          maxSliceBytes: AGY_TAIL_CACHE_MAX_BYTES * 2,
          resolveImageKey,
          onBytesRead: (readBytes) => {
            lastTailBytesRead = readBytes;
          },
        });
        if (!cold) {
          return undefined;
        }
        state = cold;
      } else if (bytes > state.size) {
        state.projection.resolveImageKey = resolveImageKey;
        lastTailBytesRead = bytes - state.size;
        const activeState = state;
        const sink: LineParseSink = {
          pendingBytes: activeState.pendingBytes,
          badLine: activeState.badLine,
          rows: [],
          onRows: (batch) =>
            appendRowsToIncrementalProjection(activeState.projection, batch, errors.steps),
        };
        let result;
        try {
          result = await readHandleRangeIntoSink(
            handle,
            activeState.size,
            bytes,
            sink,
            activeState.tailCrc32,
          );
        } catch (error) {
          tailStates.delete(filePath);
          throw error;
        }
        if (!result.complete) {
          tailStates.delete(filePath);
          return undefined;
        }
        activeState.pendingBytes = sink.pendingBytes;
        activeState.badLine = sink.badLine;
        activeState.size = result.endPos;
        activeState.mtimeNs = info.mtimeNs;
        activeState.ctimeNs = info.ctimeNs;
        activeState.tailCrc32 = result.checksum;
      }

      const snapshot = materializeIncrementalSnapshot(
        state.projection,
        revision,
        bytes,
        errors.steps,
      );
      const fdAfter = await handle.stat({ bigint: true });
      const estimatedBytes = Math.max(
        state.projection.estimatedBytes,
        estimateSnapshotMemoryBytes(snapshot),
      );
      if (fileRevisionOf(fdAfter) === fileRevision && estimatedBytes <= AGY_TAIL_CACHE_MAX_BYTES) {
        state.estimatedBytes = estimatedBytes;
        state.lastSnapshot = snapshot;
        state.lastRevision = revision;
        tailStates.set(filePath, state);
      } else {
        tailStates.delete(filePath);
      }
      return {
        snapshot,
        hasEarlier: state.hasEarlier,
        windowStartOffset: state.windowStartOffset,
        coveredTurns: state.coveredTurns,
      };
    } finally {
      await handle.close();
    }
  });
}

const TAIL_CURSOR_PREFIX = 'tail:';

/**
 * Resolve a single turn's snapshot from the warm tail cache or persisted turn index
 * so on-demand `readToolBody` does not re-parse a 20+ MiB transcript from byte 0.
 */
export async function tryReadSingleTurnSnapshotForToolBody(
  profile: string,
  nativeId: string,
  turnId: string,
): Promise<TranscriptSnapshot | undefined> {
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const [errors] = await Promise.all([
    readNativeErrorSteps(profile, nativeId),
    ensureImageAssetIndexLoaded(profile, nativeId),
  ]);
  const resolveImageKey: ImageKeyResolver = (imgPath) =>
    resolveRegisteredAssetIdSync(profile, nativeId, imgPath);
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
    const revision = `${fileRevisionOf(info)}#${errors.revision}`;
    const hot = tailStates.get(filePath);
    if (
      hot?.lastRevision === revision &&
      hot.lastSnapshot &&
      hot.lastSnapshot.ranges.some((range) => range.id === turnId)
    ) {
      return hot.lastSnapshot;
    }
    const index = await tryLoadFreshTurnIndex(profile, nativeId, filePath, handle, info);
    if (!index) return undefined;
    const targetIdx = index.turns.findIndex((entry) => entry.turnId === turnId);
    if (targetIdx < 0) return undefined;
    const target = index.turns[targetIdx];
    const endOffset =
      target.turnId === index.turns.at(-1)?.turnId ? Number(info.size) : target.endOffset;
    const len = endOffset - target.startOffset;
    if (len <= 0 || len > AGY_TAIL_CACHE_MAX_BYTES * 2) return undefined;
    const rawBuf = await readExactRange(handle, target.startOffset, len);
    const parsed = parseWindowLines(rawBuf, target.startOffset);
    const initialUsedTurnIdCounts = seedUsedTurnIdCounts(
      index.turns.slice(0, targetIdx).map((entry) => entry.turnId),
    );
    const projection = createIncrementalProjection(
      nativeId,
      errors.revision,
      { afterFinal: target.beforeAfterFinal },
      target.rowOffset,
      resolveImageKey,
      initialUsedTurnIdCounts,
    );
    if (parsed.lines.length > 0) {
      appendRowsToIncrementalProjection(
        projection,
        parsed.lines.map((entry) => entry.row),
        errors.steps,
      );
    }
    return materializeIncrementalSnapshot(projection, revision, Number(info.size), errors.steps);
  } finally {
    await handle.close();
  }
}

export async function readRecentOrFullSnapshot(
  profile: string,
  nativeId: string,
  recentTurns: number,
  fallback: () => Promise<TranscriptSnapshot | undefined>,
): Promise<TranscriptSnapshot | undefined> {
  return (
    (await readTranscriptTailWindow(profile, nativeId, { recentTurns }))?.snapshot ?? fallback()
  );
}

export async function tryReadRecentTailWindow(
  profile: string,
  nativeId: string,
  selection: { recentTurns?: number; bypassCache?: boolean } | { observe: unknown } | undefined,
  allowed = true,
): Promise<TranscriptTailSnapshot | undefined> {
  if (!allowed || !selection || 'observe' in selection || selection.bypassCache) return undefined;
  const recentTurns = selection.recentTurns;
  if (recentTurns === undefined || recentTurns <= 0 || recentTurns > 24) return undefined;
  return readTranscriptTailWindow(profile, nativeId, { recentTurns });
}

export function withResolvedTailCursor(
  nativeId: string,
  request: HistoryRequest,
  fullSnapshot: TranscriptSnapshot,
): HistoryRequest {
  const before = resolveTailBeforeCursor(nativeId, request.before, fullSnapshot);
  return before && before !== request.before ? { ...request, before } : request;
}

/** Build a pagination `before` cursor for a tail-windowed page that resolves cleanly against full history. */
export function buildTailBeforeCursor(
  nativeId: string,
  turnId: string,
  windowStartOffset: number,
): string {
  return `${nativeId}.${encodeURIComponent(turnId)}.${TAIL_CURSOR_PREFIX}${windowStartOffset}`;
}

export function attachTailBeforeCursor(
  nativeId: string,
  page: TranscriptPage,
  tail: Pick<TranscriptTailSnapshot, 'hasEarlier' | 'windowStartOffset'> | undefined,
): TranscriptPage {
  if (!tail?.hasEarlier || !page.turns?.length) return page;
  const anchorTurn = page.turns.find((turn) => !turn.id.startsWith('pending-'));
  if (!anchorTurn) return page;
  return {
    ...page,
    history: {
      ...page.history,
      before: buildTailBeforeCursor(nativeId, anchorTurn.id, tail.windowStartOffset),
    },
  };
}

/**
 * Translate a tail-window `before` cursor into the matching full-snapshot cursor so
 * upward pagination (`readHistory`) seamlessly crosses from the fast tail window into full history.
 */
export function resolveTailBeforeCursor(
  nativeId: string,
  before: string | undefined,
  fullSnapshot: TranscriptSnapshot,
): string | undefined {
  if (!before) return undefined;
  const prefix = `${nativeId}.`;
  if (!before.startsWith(prefix)) return before;
  const rest = before.slice(prefix.length);
  const dot = rest.lastIndexOf('.');
  if (dot < 0) return before;
  const token = rest.slice(dot + 1);
  if (!token.startsWith(TAIL_CURSOR_PREFIX)) return before;
  const turnId = decodeURIComponent(rest.slice(0, dot));
  const match = fullSnapshot.ranges.find((range) => range.id === turnId);
  if (!match) return before;
  return `${nativeId}.${encodeURIComponent(match.id)}.${match.previousRevision}`;
}

import { type BigIntStats } from 'node:fs';
import { open, stat as defaultStat } from 'node:fs/promises';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import { selectLatestPlan } from '@ai-pier/core/timeline';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import { verifyPrefixFingerprint, type PrefixFingerprint } from './prefix-fingerprint.ts';
import {
  captureObservedInventoryFromHandle,
  deleteObservedTurnInventory,
} from './transcript-observed-inventory.ts';
import { invalidateTurnIndexForFile } from './transcript-turn-index.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  estimateSnapshotMemoryBytes,
  materializeIncrementalSnapshot,
  type IncrementalProjectionState,
} from './transcript-incremental.ts';
import {
  buildPrefixFingerprint,
  EMPTY_BUFFER,
  finishPendingLine,
  ingestBuffer,
  readHandleRangeIntoSink,
  type LineParseSink,
} from './transcript-stream.ts';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';
import {
  ensureImageAssetIndexLoaded,
  resolveRegisteredAssetIdSync,
  type ImageKeyResolver,
} from './input-binding/index.ts';

const CACHE_IDLE_TTL_MS = 5 * 60_000;

/**
 * Total estimated projected heap budget for cached full transcript snapshots.
 * Kept tightly bounded so broker RSS remains well under 250 MB across all adapters
 * while hot recent reads are served by the persisted turn index and compact tail cache.
 */
export const AGY_TRANSCRIPT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** Total estimated projected heap budget for incremental full-file build states. */
export const AGY_BUILD_STATE_CACHE_MAX_BYTES = 24 * 1024 * 1024;

function fileRevisionOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

const snapshots = new LRUCache<string, TranscriptSnapshot>({
  max: 16,
  maxSize: AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  sizeCalculation: (snapshot) => Math.max(4096, estimateSnapshotMemoryBytes(snapshot)),
  ttl: CACHE_IDLE_TTL_MS,
  updateAgeOnGet: true,
});

const pendingSnapshots = new Map<string, Promise<TranscriptSnapshot | undefined>>();
const fileReadQueues = new Map<string, Promise<void>>();

export type TranscriptReadTail = (filePath: string, start: number, end: number) => Promise<Buffer>;

export type TranscriptStat = (filePath: string, options: { bigint: true }) => Promise<BigIntStats>;

export interface ReadTranscriptSnapshotOptions {
  stat?: TranscriptStat;
  readTail?: TranscriptReadTail;
  readErrors?: (profile: string, nativeId: string) => Promise<NativeErrorSet>;
  bypassCache?: boolean;
}

export function peekCachedTranscriptSnapshot(
  filePath: string,
  fileRevision: string,
): TranscriptSnapshot | undefined {
  const cached = snapshots.peek(filePath);
  return cached?.revision.startsWith(`${fileRevision}#`) ? cached : undefined;
}

export function invalidateTranscriptCacheForFile(filePath: string): void {
  snapshots.delete(filePath);
  buildStates.delete(filePath);
}

export function getAgyTranscriptCacheStats(): {
  snapshots: number;
  buildStates: number;
  snapshotsBytes: number;
  buildStatesBytes: number;
  hasSnapshot: (filePath: string) => boolean;
  hasBuildState: (filePath: string) => boolean;
} {
  return {
    snapshots: snapshots.size,
    buildStates: buildStates.size,
    snapshotsBytes: snapshots.calculatedSize,
    buildStatesBytes: buildStates.calculatedSize,
    hasSnapshot: (filePath: string) => snapshots.peek(filePath) !== undefined,
    hasBuildState: (filePath: string) => buildStates.peek(filePath) !== undefined,
  };
}

function enqueueFileRead<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = fileReadQueues.get(filePath) ?? Promise.resolve();
  const result = previous.then(task);
  const tail: Promise<void> = result.then(
    () => undefined,
    () => undefined,
  );
  fileReadQueues.set(filePath, tail);
  void tail.finally(() => {
    if (fileReadQueues.get(filePath) === tail) fileReadQueues.delete(filePath);
  });
  return result;
}

/**
 * Incremental build state per transcript file. Completed prefix turns and closed
 * rows of the trailing turn are frozen into immutable DTOs, so each append reads
 * only newly written bytes and projects only the newly appended rows.
 */
interface BuildState {
  projection: IncrementalProjectionState;
  /** Byte offset up to which the file has been consumed. */
  size: number;
  /** Estimated projected V8 heap footprint in bytes for LRU accounting. */
  estimatedBytes: number;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  prefix?: PrefixFingerprint;
  /** Unterminated trailing raw bytes carried across chunks and reads (UTF-8 safe). */
  pendingBytes: Buffer;
  /** A LF-terminated line failed to parse and a following line appeared. */
  badLine: boolean;
}

const buildStates = new LRUCache<string, BuildState>({
  max: 8,
  maxSize: AGY_BUILD_STATE_CACHE_MAX_BYTES,
  sizeCalculation: (state) => Math.max(4096, state.estimatedBytes),
  ttl: CACHE_IDLE_TTL_MS,
  updateAgeOnGet: true,
});

function createBuildState(
  nativeId: string,
  errorsRevision: string,
  dev: bigint,
  ino: bigint,
  mtimeNs: bigint,
  ctimeNs: bigint,
  resolveImageKey?: ImageKeyResolver,
): BuildState {
  return {
    projection: createIncrementalProjection(
      nativeId,
      errorsRevision,
      undefined,
      0,
      resolveImageKey,
    ),
    size: 0,
    estimatedBytes: 4096,
    dev,
    ino,
    mtimeNs,
    ctimeNs,
    pendingBytes: EMPTY_BUFFER,
    badLine: false,
  };
}

function canReuseBuildState(
  state: BuildState | undefined,
  nativeId: string,
  errorsRevision: string,
  info: BigIntStats,
  bytes: number,
): state is BuildState {
  if (!state) return false;
  const sameSizeModified =
    bytes === state.size && (state.mtimeNs !== info.mtimeNs || state.ctimeNs !== info.ctimeNs);
  return (
    state.dev === info.dev &&
    state.ino === info.ino &&
    bytes >= state.size &&
    !sameSizeModified &&
    state.projection.nativeId === nativeId &&
    state.projection.errorsRevision === errorsRevision
  );
}

async function readWithCustomTail(
  filePath: string,
  nativeId: string,
  info: BigIntStats,
  fileRevision: string,
  revision: string,
  statImpl: TranscriptStat,
  readTailImpl: TranscriptReadTail,
  errors: NativeErrorSet,
  resolveImageKey?: ImageKeyResolver,
): Promise<TranscriptSnapshot> {
  const bytes = Number(info.size);
  const existing = buildStates.get(filePath);
  const state = canReuseBuildState(existing, nativeId, errors.revision, info, bytes)
    ? existing
    : createBuildState(
        nativeId,
        errors.revision,
        info.dev,
        info.ino,
        info.mtimeNs,
        info.ctimeNs,
        resolveImageKey,
      );
  state.projection.resolveImageKey = resolveImageKey;

  if (bytes > state.size) {
    const sink: LineParseSink = {
      pendingBytes: state.pendingBytes,
      badLine: state.badLine,
      rows: [],
      onRows: (batch) => appendRowsToIncrementalProjection(state.projection, batch, errors.steps),
    };
    try {
      const buffer = await readTailImpl(filePath, state.size, bytes - 1);
      ingestBuffer(sink, buffer);
      finishPendingLine(sink);
      state.pendingBytes = sink.pendingBytes;
      state.badLine = sink.badLine;
      state.size = bytes;
      state.mtimeNs = info.mtimeNs;
      state.ctimeNs = info.ctimeNs;
      state.prefix = undefined;
    } catch (error) {
      buildStates.delete(filePath);
      throw error;
    }
  }

  const snapshot = materializeIncrementalSnapshot(state.projection, revision, bytes, errors.steps);
  const current = await statImpl(filePath, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    },
  );
  const estimatedBytes = Math.max(
    state.projection.estimatedBytes,
    estimateSnapshotMemoryBytes(snapshot),
  );
  if (
    current &&
    fileRevisionOf(current) === fileRevision &&
    estimatedBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES
  ) {
    state.estimatedBytes = estimatedBytes;
    if (estimatedBytes <= AGY_BUILD_STATE_CACHE_MAX_BYTES) {
      buildStates.set(filePath, state);
    } else {
      buildStates.delete(filePath);
    }
    snapshots.set(filePath, snapshot);
  } else {
    buildStates.delete(filePath);
    if (estimatedBytes > AGY_TRANSCRIPT_CACHE_MAX_BYTES) snapshots.delete(filePath);
  }
  return snapshot;
}

async function readRevision(
  filePath: string,
  nativeId: string,
  statImpl: TranscriptStat,
  readTailImpl: TranscriptReadTail | undefined,
  errors: NativeErrorSet,
  resolveImageKey?: ImageKeyResolver,
): Promise<TranscriptSnapshot | undefined> {
  if (readTailImpl) {
    let info: BigIntStats;
    try {
      info = await statImpl(filePath, { bigint: true });
      if (!info.isFile() || info.size === 0n) {
        buildStates.delete(filePath);
        return undefined;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        buildStates.delete(filePath);
        deleteObservedTurnInventory(filePath);
        invalidateTurnIndexForFile(filePath);
        return undefined;
      }
      throw error;
    }
    const fileRevision = fileRevisionOf(info);
    const revision = `${fileRevision}#${errors.revision}`;
    const cached = snapshots.get(filePath);
    if (cached?.revision === revision) return cached;
    return readWithCustomTail(
      filePath,
      nativeId,
      info,
      fileRevision,
      revision,
      statImpl,
      readTailImpl,
      errors,
      resolveImageKey,
    );
  }

  // Single-handle read: open once and fstat the descriptor so (dev, ino, size,
  // mtimeNs, ctimeNs), prefix CRC32 verification, and tail read share one inode.
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      buildStates.delete(filePath);
      return undefined;
    }
    throw error;
  }

  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) {
      buildStates.delete(filePath);
      return undefined;
    }
    const fileRevision = fileRevisionOf(info);
    const revision = `${fileRevision}#${errors.revision}`;
    const cached = snapshots.get(filePath);
    if (cached?.revision === revision) return cached;

    const bytes = Number(info.size);
    const existing = buildStates.get(filePath);
    let state = canReuseBuildState(existing, nativeId, errors.revision, info, bytes)
      ? existing
      : createBuildState(
          nativeId,
          errors.revision,
          info.dev,
          info.ino,
          info.mtimeNs,
          info.ctimeNs,
          resolveImageKey,
        );
    state.projection.resolveImageKey = resolveImageKey;

    let readComplete = true;
    if (bytes > state.size) {
      try {
        if (state.size > 0) {
          const prefixIntact =
            state.prefix !== undefined && (await verifyPrefixFingerprint(handle, state.prefix));
          if (!prefixIntact) {
            state = createBuildState(
              nativeId,
              errors.revision,
              info.dev,
              info.ino,
              info.mtimeNs,
              info.ctimeNs,
              resolveImageKey,
            );
          }
        }
        const initialChecksum =
          state.size > 0 && state.prefix?.kind === 'crc32' ? state.prefix.checksum : 0;
        const sink: LineParseSink = {
          pendingBytes: state.pendingBytes,
          badLine: state.badLine,
          rows: [],
          onRows: (batch) =>
            appendRowsToIncrementalProjection(state.projection, batch, errors.steps),
        };
        const result = await readHandleRangeIntoSink(
          handle,
          state.size,
          bytes,
          sink,
          initialChecksum,
        );
        readComplete = result.complete;
        state.pendingBytes = sink.pendingBytes;
        state.badLine = sink.badLine;
        state.size = result.endPos;
        if (readComplete) {
          state.mtimeNs = info.mtimeNs;
          state.ctimeNs = info.ctimeNs;
          state.prefix = buildPrefixFingerprint(state.size, result.checksum);
        }
      } catch (error) {
        buildStates.delete(filePath);
        throw error;
      }
    }

    if (!readComplete) {
      buildStates.delete(filePath);
    }

    const snapshot = materializeIncrementalSnapshot(
      state.projection,
      revision,
      bytes,
      errors.steps,
    );
    const fdAfter = await handle.stat({ bigint: true });
    const pathAfter = await statImpl(filePath, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      },
    );
    const stable =
      readComplete &&
      fileRevisionOf(fdAfter) === fileRevision &&
      pathAfter !== undefined &&
      fileRevisionOf(pathAfter) === fileRevision;
    const sameInodeAppendable =
      readComplete &&
      fdAfter.dev === info.dev &&
      fdAfter.ino === info.ino &&
      fdAfter.size >= info.size &&
      pathAfter !== undefined &&
      pathAfter.dev === info.dev &&
      pathAfter.ino === info.ino &&
      pathAfter.size >= info.size &&
      !(fdAfter.size === info.size && !stable);
    const estimatedBytes = Math.max(
      state.projection.estimatedBytes,
      estimateSnapshotMemoryBytes(snapshot),
    );
    if (sameInodeAppendable) {
      const latestPlan = selectLatestPlan(snapshot.messages);
      await captureObservedInventoryFromHandle(
        filePath,
        handle,
        info,
        errors.revision,
        snapshot.ranges.map((range) => ({
          id: range.id,
          status: range.status,
          ...(range.startedAt && { startedAt: range.startedAt }),
          ...(range.completedAt && { completedAt: range.completedAt }),
          revision: range.revision,
          previousRevision: range.previousRevision,
        })),
        {
          ...(snapshot.lastReplyModel !== undefined && { lastReplyModel: snapshot.lastReplyModel }),
          ...(snapshot.firstStepIndex !== undefined && { firstStepIndex: snapshot.firstStepIndex }),
          ...(latestPlan && { latestPlan }),
        },
      );
    }
    if (stable && estimatedBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES) {
      state.estimatedBytes = estimatedBytes;
      if (estimatedBytes <= AGY_BUILD_STATE_CACHE_MAX_BYTES) {
        buildStates.set(filePath, state);
      } else {
        buildStates.delete(filePath);
      }
      snapshots.set(filePath, snapshot);
    } else {
      buildStates.delete(filePath);
      if (estimatedBytes > AGY_TRANSCRIPT_CACHE_MAX_BYTES) snapshots.delete(filePath);
    }
    return snapshot;
  } finally {
    await handle.close();
  }
}

async function readRevisionUncached(
  filePath: string,
  nativeId: string,
  info: BigIntStats,
  revision: string,
  readTailImpl: TranscriptReadTail | undefined,
  errors: NativeErrorSet,
  resolveImageKey?: ImageKeyResolver,
): Promise<TranscriptSnapshot> {
  const bytes = Number(info.size);
  const projection = createIncrementalProjection(
    nativeId,
    errors.revision,
    undefined,
    0,
    resolveImageKey,
  );
  const sink: LineParseSink = {
    pendingBytes: EMPTY_BUFFER,
    badLine: false,
    rows: [],
    onRows: (batch) => appendRowsToIncrementalProjection(projection, batch, errors.steps),
  };
  if (readTailImpl) {
    const buffer = await readTailImpl(filePath, 0, bytes - 1);
    ingestBuffer(sink, buffer);
    finishPendingLine(sink);
  } else {
    const handle = await open(filePath, 'r');
    try {
      await readHandleRangeIntoSink(handle, 0, bytes, sink);
    } finally {
      await handle.close();
    }
  }
  return materializeIncrementalSnapshot(projection, revision, bytes, errors.steps);
}

export async function readTranscriptSnapshot(
  profile: string,
  nativeId: string,
  options: ReadTranscriptSnapshotOptions = {},
): Promise<TranscriptSnapshot | undefined> {
  const statImpl = options.stat ?? defaultStat;
  const readTailImpl = options.readTail;
  const readErrors = options.readErrors ?? readNativeErrorSteps;
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let info: BigIntStats;
  try {
    info = await statImpl(filePath, { bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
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
  const revision = `${fileRevisionOf(info)}#${errors.revision}`;
  if (options.bypassCache) {
    const hot = snapshots.peek(filePath);
    if (hot?.revision === revision) return hot;
    return readRevisionUncached(
      filePath,
      nativeId,
      info,
      revision,
      readTailImpl,
      errors,
      resolveImageKey,
    );
  }
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  // Coalesce concurrent reads for the exact same file revision; distinct revisions
  // queue per file so their shared BuildState advances monotonically.
  const key = JSON.stringify([filePath, revision]);
  const pending = pendingSnapshots.get(key);
  if (pending) return pending;
  const reading = enqueueFileRead(filePath, () =>
    readRevision(filePath, nativeId, statImpl, readTailImpl, errors, resolveImageKey),
  ).finally(() => {
    pendingSnapshots.delete(key);
  });
  pendingSnapshots.set(key, reading);
  return reading;
}

import { type BigIntStats } from 'node:fs';
import { open, stat as defaultStat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { LRUCache } from 'lru-cache';
import type { HistoryRequest, TranscriptPage } from '@ai-pier/core';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';
import type { RawTranscriptRow } from './transcript.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  estimateSnapshotMemoryBytes,
  materializeIncrementalSnapshot,
  type IncrementalProjectionState,
} from './transcript-incremental.ts';
import {
  corruptHistory,
  EMPTY_BUFFER,
  parseTranscriptRecord,
  readHandleRangeIntoSink,
  type LineParseSink,
} from './transcript-stream.ts';
import {
  findProvedTurnBoundaries,
  INITIAL_TURN_BOUNDARY_STATE,
  type TurnBoundaryState,
} from './transcript-turn-boundary.ts';

/** Progressive reverse-window sizes from EOF (64 KiB -> 256 KiB -> 1 MiB -> 4 MiB -> 16 MiB). */
export const AGY_TAIL_WINDOW_STEPS = [
  64 * 1024,
  256 * 1024,
  1024 * 1024,
  4 * 1024 * 1024,
  16 * 1024 * 1024,
] as const;

/** Files smaller than this threshold are fast enough for standard full incremental snapshots. */
export const AGY_TAIL_MIN_FILE_BYTES = 2 * 1024 * 1024;
/** Total compact tail-state cache budget across all active sessions. */
export const AGY_TAIL_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const TAIL_CACHE_IDLE_TTL_MS = 5 * 60_000;
const TAIL_COMPACT_REANCHOR_TURNS = 32;
const HEAD_SAMPLE_BYTES = 64;
const CRC_VERIFY_CHUNK_BYTES = 1024 * 1024;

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

interface TailBuildState {
  projection: IncrementalProjectionState;
  size: number;
  windowStartOffset: number;
  hasEarlier: boolean;
  coveredTurns: number;
  estimatedBytes: number;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  headSample: Buffer;
  tailCrc32: number;
  pendingBytes: Buffer;
  badLine: boolean;
  lastSnapshot?: TranscriptSnapshot;
  lastRevision?: string;
}

const tailStates = new LRUCache<string, TailBuildState>({
  max: 64,
  maxSize: AGY_TAIL_CACHE_MAX_BYTES,
  sizeCalculation: (state) => Math.max(4096, state.estimatedBytes),
  ttl: TAIL_CACHE_IDLE_TTL_MS,
  updateAgeOnGet: true,
});

const tailReadQueues = new Map<string, Promise<void>>();

export function getAgyTailCacheStats(): {
  entries: number;
  bytes: number;
  hasState: (filePath: string) => boolean;
} {
  return {
    entries: tailStates.size,
    bytes: tailStates.calculatedSize,
    hasState: (filePath: string) => tailStates.peek(filePath) !== undefined,
  };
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

async function readExactRange(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return EMPTY_BUFFER;
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buf, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

async function verifyTailWindowIntegrity(
  handle: FileHandle,
  state: TailBuildState,
): Promise<boolean> {
  if (state.headSample.length > 0) {
    const actualHead = await readExactRange(handle, 0, state.headSample.length);
    if (actualHead.length !== state.headSample.length || !actualHead.equals(state.headSample)) {
      return false;
    }
  }
  const len = state.size - state.windowStartOffset;
  if (len <= 0) return state.tailCrc32 === 0;
  const chunkSize = Math.min(CRC_VERIFY_CHUNK_BYTES, len);
  const buf = Buffer.allocUnsafe(chunkSize);
  let pos = state.windowStartOffset;
  let checksum = 0;
  while (pos < state.size) {
    const toRead = Math.min(chunkSize, state.size - pos);
    const { bytesRead } = await handle.read(buf, 0, toRead, pos);
    if (bytesRead === 0) return false;
    checksum = crc32(buf.subarray(0, bytesRead), checksum) >>> 0;
    pos += bytesRead;
  }
  return checksum === state.tailCrc32;
}

interface ParsedWindowLine {
  offset: number;
  row: RawTranscriptRow;
}

function parseWindowLines(
  buf: Buffer,
  baseOffset: number,
): { lines: ParsedWindowLine[]; pendingBytes: Buffer; badLine: boolean } {
  const lines: ParsedWindowLine[] = [];
  let start = 0;
  let badLine = false;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    if (nl === -1) break;
    const rawLine = buf.subarray(start, nl);
    const trimmedLen =
      rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
        ? rawLine.length - 1
        : rawLine.length;
    const text = rawLine.subarray(0, trimmedLen).toString('utf8').trim();
    if (text) {
      if (badLine) throw corruptHistory();
      const record = parseTranscriptRecord(text);
      if (record === undefined) {
        badLine = true;
      } else {
        badLine = false;
        if (record) {
          lines.push({ offset: baseOffset + start, row: record });
        }
      }
    }
    start = nl + 1;
  }
  let pendingBytes: Buffer = EMPTY_BUFFER;
  if (start < buf.length) {
    const tailSlice = buf.subarray(start);
    const tailText = tailSlice.toString('utf8').trim();
    if (tailText) {
      if (badLine) throw corruptHistory();
      const record = parseTranscriptRecord(tailText);
      if (record === undefined) {
        // Tolerate unterminated trailing JSON fragment being flushed by writer.
        badLine = false;
        pendingBytes = Buffer.from(tailSlice);
      } else {
        badLine = false;
        if (record) {
          lines.push({ offset: baseOffset + start, row: record });
        }
      }
    }
  }
  return { lines, pendingBytes, badLine };
}

async function readColdTailWindow(
  handle: FileHandle,
  info: BigIntStats,
  nativeId: string,
  requestedTurns: number,
  errors: NativeErrorSet,
): Promise<TailBuildState | undefined> {
  const size = Number(info.size);
  const headLen = Math.min(HEAD_SAMPLE_BYTES, size);
  const headSample = await readExactRange(handle, 0, headLen);
  if (headSample.length !== headLen) return undefined;

  for (const stepBytes of AGY_TAIL_WINDOW_STEPS) {
    const rawStart = Math.max(0, size - stepBytes);
    const rawBuf = await readExactRange(handle, rawStart, size - rawStart);
    if (rawBuf.length !== size - rawStart) return undefined;

    let sliceInBuf = 0;
    let alignedStart = rawStart;
    if (rawStart > 0) {
      const firstNl = rawBuf.indexOf(0x0a, 0);
      if (firstNl === -1) {
        // Single line exceeds this window; expand to next window size.
        continue;
      }
      sliceInBuf = firstNl + 1;
      alignedStart = rawStart + sliceInBuf;
    }

    const windowBuf = rawBuf.subarray(sliceInBuf);
    const parsed = parseWindowLines(windowBuf, alignedStart);
    const reachedHead = alignedStart === 0;
    const windowRows = parsed.lines.map((entry) => entry.row);
    const boundaries = findProvedTurnBoundaries(windowRows, reachedHead);

    if (!reachedHead && boundaries.length < requestedTurns) {
      continue;
    }

    let firstLineIdx = 0;
    let initialBoundaryState: TurnBoundaryState = INITIAL_TURN_BOUNDARY_STATE;
    let selectedBoundaryIdx = 0;
    if (!reachedHead && boundaries.length >= requestedTurns) {
      selectedBoundaryIdx = boundaries.length - requestedTurns;
      firstLineIdx = boundaries[selectedBoundaryIdx].lineIndex;
      initialBoundaryState = boundaries[selectedBoundaryIdx].beforeState;
    }
    const selectedLines = parsed.lines.slice(firstLineIdx);
    const selectedBoundaries = boundaries.slice(selectedBoundaryIdx);
    if (
      !reachedHead &&
      selectedBoundaries.some(
        (boundary) => typeof parsed.lines[boundary.lineIndex].row.step_index !== 'number',
      )
    ) {
      // Without explicit step_index, truncated tail turn IDs would not match full-file turn IDs.
      return undefined;
    }
    const windowStartOffset = selectedLines.length > 0 ? selectedLines[0].offset : alignedStart;
    const hasEarlier = windowStartOffset > 0;
    const coveredTurns = reachedHead
      ? Number.POSITIVE_INFINITY
      : Math.max(requestedTurns, selectedBoundaries.length);

    const crcStartInRaw = windowStartOffset - rawStart;
    const tailCrc32 =
      crcStartInRaw >= 0 && crcStartInRaw <= rawBuf.length
        ? crc32(rawBuf.subarray(crcStartInRaw), 0) >>> 0
        : 0;

    const projection = createIncrementalProjection(nativeId, errors.revision, initialBoundaryState);
    if (selectedLines.length > 0) {
      appendRowsToIncrementalProjection(
        projection,
        selectedLines.map((entry) => entry.row),
        errors.steps,
      );
    }

    return {
      projection,
      size,
      windowStartOffset,
      hasEarlier,
      coveredTurns,
      estimatedBytes: projection.estimatedBytes,
      dev: info.dev,
      ino: info.ino,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      headSample,
      tailCrc32,
      pendingBytes: parsed.pendingBytes,
      badLine: parsed.badLine,
    };
  }

  // Even the 16 MiB reverse window did not contain enough turns; caller falls back to full stream.
  return undefined;
}

/**
 * Cold reverse tail-window + warm byte-offset incremental reader for Agy transcripts.
 * Returns `undefined` when the file is absent, below `minFileBytes`, or exceeds the 16 MiB
 * reverse window (signaling the caller to fall back cleanly to `readTranscriptSnapshot`).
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

  const errors = await readErrors(profile, nativeId);
  const preRevision = `${fileRevisionOf(preInfo)}#${errors.revision}`;
  const hot = tailStates.get(filePath);
  if (
    hot &&
    hot.lastRevision === preRevision &&
    hot.lastSnapshot &&
    hot.coveredTurns >= requestedTurns &&
    hot.projection.nativeId === nativeId
  ) {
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
        const cold = await readColdTailWindow(handle, info, nativeId, requestedTurns, errors);
        if (!cold) {
          return undefined;
        }
        state = cold;
      } else if (bytes > state.size) {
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
  return {
    ...page,
    history: {
      ...page.history,
      before: buildTailBeforeCursor(nativeId, page.turns[0].id, tail.windowStartOffset),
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

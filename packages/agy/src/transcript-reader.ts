import { type BigIntStats } from 'node:fs';
import { open, stat as defaultStat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import { PierError } from '@ai-pier/core';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import {
  capturePrefixFingerprint,
  verifyPrefixFingerprint,
  type PrefixFingerprint,
} from './prefix-fingerprint.ts';
import { buildSnapshotFromRows, type RawTranscriptRow } from './transcript.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  materializeIncrementalSnapshot,
  type IncrementalProjectionState,
} from './transcript-incremental.ts';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';

const READ_CHUNK_BYTES = 2 * 1024 * 1024;
const CACHE_IDLE_TTL_MS = 5 * 60_000;
const EMPTY_BUFFER = Buffer.alloc(0);

export const AGY_TRANSCRIPT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const AGY_HEAP_EXPANSION_FACTOR = 2.5;

function estimateTranscriptMemoryBytes(rawBytes: number): number {
  return Math.max(4096, Math.ceil(rawBytes * AGY_HEAP_EXPANSION_FACTOR));
}

// Bound both snapshot and incremental build caches by estimated V8 heap bytes
// (raw file size * 2.5x object expansion) so large transcripts never pin hundreds
// of megabytes in the broker process.
const snapshots = new LRUCache<string, TranscriptSnapshot>({
  max: 32,
  maxSize: AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  sizeCalculation: (snapshot) => estimateTranscriptMemoryBytes(snapshot.bytes),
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
 * Incremental build state per transcript file. The JSONL is append-only and a
 * row's position is stable, so completed prefix turns are frozen into immutable
 * projected DTOs and only newly appended bytes + the trailing active turn are
 * re-projected on each update.
 */
interface BuildState {
  projection: IncrementalProjectionState;
  /** Byte offset up to which the file has been read. */
  size: number;
  /** Estimated V8 heap footprint in bytes for LRU accounting. */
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
  max: 12,
  maxSize: AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  sizeCalculation: (state) => state.estimatedBytes,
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
): BuildState {
  return {
    projection: createIncrementalProjection(nativeId, errorsRevision),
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

function corruptHistory(): PierError {
  return new PierError('source_unavailable', 'Agy CLI 会话历史包含无法解析的记录。', 502);
}

/**
 * Decode one line. Returns `undefined` for invalid JSON (a torn flush), `null`
 * for valid JSON that is not a record object, and the row otherwise.
 */
function parseRecord(line: string): RawTranscriptRow | null | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as RawTranscriptRow;
  }
  return null;
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isAsciiBlank(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a && b !== 0x0b && b !== 0x0c) {
      return false;
    }
  }
  return true;
}

interface LineParseSink {
  pendingBytes: Buffer;
  badLine: boolean;
  rows: RawTranscriptRow[];
}

function ingestCompleteLine(sink: LineParseSink, rawBuf: Buffer): void {
  const len =
    rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0d ? rawBuf.length - 1 : rawBuf.length;
  const lineBuf = len === rawBuf.length ? rawBuf : rawBuf.subarray(0, len);
  if (isAsciiBlank(lineBuf)) return;
  const line = lineBuf.toString('utf8');
  if (!line.trim()) return;
  if (sink.badLine) throw corruptHistory();
  const record = parseRecord(line);
  if (record === undefined) {
    sink.badLine = true;
    return;
  }
  sink.badLine = false;
  if (record) sink.rows.push(record);
}

/**
 * Ingest a raw UTF-8 byte chunk by scanning for LF (`0x0a`). Because `0x0a`
 * never occurs inside multibyte UTF-8 sequences, buffering raw unterminated
 * bytes across chunks preserves split multibyte characters without assembling
 * whole-file strings.
 */
function ingestBuffer(sink: LineParseSink, chunk: Buffer): void {
  if (chunk.length === 0) return;
  let start = 0;
  const firstNl = chunk.indexOf(0x0a, 0);
  if (firstNl === -1) {
    sink.pendingBytes =
      sink.pendingBytes.length > 0 ? Buffer.concat([sink.pendingBytes, chunk]) : Buffer.from(chunk);
    return;
  }
  if (sink.pendingBytes.length > 0) {
    const combined = Buffer.concat([sink.pendingBytes, chunk.subarray(0, firstNl)]);
    sink.pendingBytes = EMPTY_BUFFER;
    ingestCompleteLine(sink, combined);
  } else {
    ingestCompleteLine(sink, chunk.subarray(0, firstNl));
  }
  start = firstNl + 1;

  while (start < chunk.length) {
    const nl = chunk.indexOf(0x0a, start);
    if (nl === -1) break;
    ingestCompleteLine(sink, chunk.subarray(start, nl));
    start = nl + 1;
  }
  if (start < chunk.length) {
    sink.pendingBytes = Buffer.from(chunk.subarray(start));
  }
}

/**
 * Evaluate any unterminated trailing bytes after the final chunk of a read.
 * Mirrors whole-file tolerance: a parse failure is tolerated only while it is
 * the final line; a complete JSON object without a trailing LF is accepted early.
 */
function finishPendingLine(sink: LineParseSink): void {
  if (sink.pendingBytes.length === 0) return;
  const tail = sink.pendingBytes.toString('utf8');
  if (tail.trim()) {
    if (sink.badLine) throw corruptHistory();
    const record = parseRecord(stripCr(tail));
    if (record === undefined) {
      // The owner may still be flushing the final line or a split UTF-8 codepoint.
      sink.badLine = false;
      return;
    }
    sink.pendingBytes = EMPTY_BUFFER;
    sink.badLine = false;
    if (record) sink.rows.push(record);
    return;
  }
  sink.pendingBytes = EMPTY_BUFFER;
}

async function readHandleRangeIntoSink(
  handle: FileHandle,
  start: number,
  endExclusive: number,
  sink: LineParseSink,
): Promise<{ complete: boolean; endPos: number }> {
  const remaining = endExclusive - start;
  if (remaining <= 0) return { complete: true, endPos: start };
  const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = start;
  while (pos < endExclusive) {
    const toRead = Math.min(chunkSize, endExclusive - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) {
      finishPendingLine(sink);
      return { complete: false, endPos: pos };
    }
    pos += bytesRead;
    ingestBuffer(sink, readBuf.subarray(0, bytesRead));
  }
  finishPendingLine(sink);
  return { complete: true, endPos: pos };
}

async function readRevision(
  filePath: string,
  nativeId: string,
  statImpl: TranscriptStat,
  readTailImpl: TranscriptReadTail | undefined,
  errors: NativeErrorSet,
): Promise<TranscriptSnapshot | undefined> {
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
      return undefined;
    }
    throw error;
  }

  const fileRevision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const revision = `${fileRevision}#${errors.revision}`;
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  const bytes = Number(info.size);
  const estimatedBytes = estimateTranscriptMemoryBytes(bytes);
  const cacheable = estimatedBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES;
  if (!cacheable) {
    buildStates.delete(filePath);
    snapshots.delete(filePath);
    return readRevisionUncached(filePath, nativeId, info, revision, readTailImpl, errors);
  }

  let state = buildStates.get(filePath);
  const sameSizeModified =
    state !== undefined &&
    bytes === state.size &&
    (state.mtimeNs !== info.mtimeNs || state.ctimeNs !== info.ctimeNs);
  if (
    !state ||
    state.dev !== info.dev ||
    state.ino !== info.ino ||
    bytes < state.size ||
    sameSizeModified ||
    state.projection.nativeId !== nativeId ||
    state.projection.errorsRevision !== errors.revision
  ) {
    state = createBuildState(
      nativeId,
      errors.revision,
      info.dev,
      info.ino,
      info.mtimeNs,
      info.ctimeNs,
    );
  }

  let readComplete = true;
  const newRows: RawTranscriptRow[] = [];
  if (bytes > state.size) {
    const sink: LineParseSink = {
      pendingBytes: state.pendingBytes,
      badLine: state.badLine,
      rows: newRows,
    };
    try {
      if (readTailImpl) {
        const buffer = await readTailImpl(filePath, state.size, bytes - 1);
        ingestBuffer(sink, buffer);
        finishPendingLine(sink);
        state.pendingBytes = sink.pendingBytes;
        state.badLine = sink.badLine;
        state.size = bytes;
        state.mtimeNs = info.mtimeNs;
        state.ctimeNs = info.ctimeNs;
        state.prefix = undefined;
      } else {
        const handle = await open(filePath, 'r');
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
              );
              sink.pendingBytes = EMPTY_BUFFER;
              sink.badLine = false;
              newRows.length = 0;
            }
          }
          const result = await readHandleRangeIntoSink(handle, state.size, bytes, sink);
          readComplete = result.complete;
          state.pendingBytes = sink.pendingBytes;
          state.badLine = sink.badLine;
          state.size = result.endPos;
          if (readComplete) {
            state.mtimeNs = info.mtimeNs;
            state.ctimeNs = info.ctimeNs;
            state.prefix = await capturePrefixFingerprint(handle, state.size, state.prefix);
          }
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      buildStates.delete(filePath);
      throw error;
    }
  }
  if (!readComplete) {
    buildStates.delete(filePath);
  }

  if (newRows.length > 0) {
    appendRowsToIncrementalProjection(state.projection, newRows, errors.steps);
  }
  const snapshot = materializeIncrementalSnapshot(state.projection, revision, bytes, errors.steps);

  const current = await statImpl(filePath, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    },
  );
  const currentFileRevision = current
    ? `${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}`
    : undefined;
  if (readComplete && currentFileRevision === fileRevision) {
    state.estimatedBytes = estimatedBytes;
    buildStates.set(filePath, state);
    snapshots.set(filePath, snapshot);
  } else {
    // Any concurrent mutation (including a rewrite followed by an append) could
    // have altered bytes between parsing and prefix fingerprinting; drop the
    // incremental build state so the next read rebuilds from a clean snapshot.
    buildStates.delete(filePath);
  }
  return snapshot;
}

async function readRevisionUncached(
  filePath: string,
  nativeId: string,
  info: BigIntStats,
  revision: string,
  readTailImpl: TranscriptReadTail | undefined,
  errors: NativeErrorSet,
): Promise<TranscriptSnapshot> {
  const bytes = Number(info.size);
  const sink: LineParseSink = {
    pendingBytes: EMPTY_BUFFER,
    badLine: false,
    rows: [],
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
  return buildSnapshotFromRows(nativeId, sink.rows, revision, bytes, undefined, errors.steps);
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
  let info;
  try {
    info = await statImpl(filePath, { bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  const errors = await readErrors(profile, nativeId);
  const revision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}#${errors.revision}`;
  if (options.bypassCache) {
    const hot = snapshots.peek(filePath);
    if (hot?.revision === revision) return hot;
    return readRevisionUncached(filePath, nativeId, info, revision, readTailImpl, errors);
  }
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  // A change can wake the observer and several HTTP readers together. Only
  // coalesce reads for exactly this file revision. Different revisions still
  // queue on one file so their shared BuildState advances one revision at a time.
  const key = JSON.stringify([filePath, revision]);
  const pending = pendingSnapshots.get(key);
  if (pending) return pending;
  const reading = enqueueFileRead(filePath, () =>
    readRevision(filePath, nativeId, statImpl, readTailImpl, errors),
  ).finally(() => {
    pendingSnapshots.delete(key);
  });
  pendingSnapshots.set(key, reading);
  return reading;
}

import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import type { NativeErrorSet } from './native-errors.ts';
import type { RawTranscriptRow } from './transcript.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  type IncrementalProjectionState,
} from './transcript-incremental.ts';
import { corruptHistory, EMPTY_BUFFER, parseTranscriptRecord } from './transcript-stream.ts';
import { seedUsedTurnIdCounts, type TurnBoundaryState } from './transcript-turn-boundary.ts';
import {
  buildAndPersistTurnIndex,
  tryLoadFreshTurnIndex,
  type PersistedTurnIndex,
} from './transcript-turn-index.ts';
import type { ImageKeyResolver } from './input-binding/image-keys.ts';

/** Single bounded fast reverse-probe size when no persisted turn index exists yet. */
export const FAST_REVERSE_PROBE_BYTES = 512 * 1024;
const HEAD_SAMPLE_BYTES = 64;
const CRC_VERIFY_CHUNK_BYTES = 1024 * 1024;

export interface TailBuildState {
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

export interface ParsedWindowLine {
  offset: number;
  row: RawTranscriptRow;
}

export async function readExactRange(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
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

export async function verifyTailWindowIntegrity(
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

export function parseWindowLines(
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

async function buildTailStateFromTurnIndex(
  handle: FileHandle,
  info: BigIntStats,
  nativeId: string,
  requestedTurns: number,
  errors: NativeErrorSet,
  headSample: Buffer,
  index: PersistedTurnIndex,
  maxSliceBytes: number,
  onBytesRead: (bytes: number) => void,
  resolveImageKey?: ImageKeyResolver,
): Promise<TailBuildState | undefined> {
  if (index.turns.length === 0) return undefined;
  const size = Number(info.size);
  const startTurnIdx = Math.max(0, index.turns.length - requestedTurns);
  const startTurn = index.turns[startTurnIdx];
  const windowStartOffset = startTurn.startOffset;
  const sliceLen = size - windowStartOffset;
  if (sliceLen <= 0 || sliceLen > maxSliceBytes) return undefined;

  const rawBuf = await readExactRange(handle, windowStartOffset, sliceLen);
  onBytesRead(rawBuf.length);
  if (rawBuf.length !== sliceLen) return undefined;

  const parsed = parseWindowLines(rawBuf, windowStartOffset);
  const initialBoundaryState: TurnBoundaryState = { afterFinal: startTurn.beforeAfterFinal };
  const hasEarlier = windowStartOffset > 0;
  const coveredTurns = !hasEarlier
    ? Number.POSITIVE_INFINITY
    : Math.max(requestedTurns, index.turns.length - startTurnIdx);
  const tailCrc32 = crc32(rawBuf, 0) >>> 0;

  const initialUsedTurnIdCounts = seedUsedTurnIdCounts(
    index.turns.slice(0, startTurnIdx).map((entry) => entry.turnId),
  );
  const projection = createIncrementalProjection(
    nativeId,
    errors.revision,
    initialBoundaryState,
    startTurn.rowOffset,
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
  if (!projection.prefixLastReplyModel && !projection.tailLastReplyModel && index.lastReplyModel) {
    projection.prefixLastReplyModel = index.lastReplyModel;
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

export async function readColdTailWindow(input: {
  profile: string;
  filePath: string;
  handle: FileHandle;
  info: BigIntStats;
  nativeId: string;
  requestedTurns: number;
  errors: NativeErrorSet;
  maxSliceBytes: number;
  resolveImageKey?: ImageKeyResolver;
  onBytesRead: (bytes: number) => void;
}): Promise<TailBuildState | undefined> {
  const {
    profile,
    filePath,
    handle,
    info,
    nativeId,
    requestedTurns,
    errors,
    maxSliceBytes,
    resolveImageKey,
    onBytesRead,
  } = input;
  const size = Number(info.size);
  const headLen = Math.min(HEAD_SAMPLE_BYTES, size);
  const headSample = await readExactRange(handle, 0, headLen);
  if (headSample.length !== headLen) return undefined;

  // 1. Check persisted/cached turn byte-offset index first: O(1) exact single pread.
  const existingIndex = await tryLoadFreshTurnIndex(profile, nativeId, filePath, handle, info);
  if (existingIndex) {
    const indexedState = await buildTailStateFromTurnIndex(
      handle,
      info,
      nativeId,
      requestedTurns,
      errors,
      headSample,
      existingIndex,
      maxSliceBytes,
      onBytesRead,
      resolveImageKey,
    );
    if (indexedState) return indexedState;
  }

  // 2. No persisted turn index yet: build & persist the full-prefix turn byte-offset index
  // in one fixed 256 KiB streaming pass so duplicate step_index turn-ID counts (`turn-N#k`),
  // rowOffset, and lastReplyModel match full history byte-for-byte, then pread ONLY the
  // exact requested tail slice. Never synthesize turn IDs from an unindexed truncated suffix.
  const builtIndex = await buildAndPersistTurnIndex(profile, nativeId, filePath, handle, info);
  if (builtIndex) {
    return buildTailStateFromTurnIndex(
      handle,
      info,
      nativeId,
      requestedTurns,
      errors,
      headSample,
      builtIndex,
      maxSliceBytes,
      onBytesRead,
      resolveImageKey,
    );
  }

  // If index build aborted due to corrupt JSONL near the tail, parse the tail to surface corruptHistory().
  const checkStart = Math.max(0, size - FAST_REVERSE_PROBE_BYTES);
  const checkBuf = await readExactRange(handle, checkStart, size - checkStart);
  const firstNl = checkStart > 0 ? checkBuf.indexOf(0x0a, 0) : -1;
  const checkSlice = checkStart > 0 && firstNl >= 0 ? checkBuf.subarray(firstNl + 1) : checkBuf;
  parseWindowLines(checkSlice, checkStart + (firstNl >= 0 ? firstNl + 1 : 0));
  return undefined;
}

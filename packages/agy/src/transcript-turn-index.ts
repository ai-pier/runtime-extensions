import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { BigIntStats } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LRUCache } from 'lru-cache';
import type { RawTranscriptRow } from './transcript.ts';
import {
  advanceTurnBoundary,
  allocateUniqueTurnId,
  INITIAL_TURN_BOUNDARY_STATE,
  seedUsedTurnIdCounts,
  type TurnBoundaryState,
} from './transcript-turn-boundary.ts';
import { EMPTY_BUFFER, parseTranscriptRecord } from './transcript-stream.ts';

const diagnostics = channel('ai-pier.agy.turn-index');

export const TURN_INDEX_VERSION = 2;
export const TURN_INDEX_SCAN_CHUNK_BYTES = 256 * 1024;
export const TURN_INDEX_MAX_LINE_BYTES = 2 * 1024 * 1024;
export const TURN_INDEX_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const TURN_INDEX_CACHE_TTL_MS = 15 * 60_000;
const FINGERPRINT_SAMPLE_BYTES = 64;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

// Fast ASCII needles for skipping full JSON.parse on pure GENERIC tool output lines.
const B_UNICODE_ESCAPE = Buffer.from('\\u');
const B_GENERIC = Buffer.from('"GENERIC"');
const B_USER_EXPLICIT = Buffer.from('"USER_EXPLICIT"');
const B_USER_INPUT = Buffer.from('"USER_INPUT"');
const B_PLANNER = Buffer.from('"PLANNER_RESPONSE"');
const B_SYSTEM_MESSAGE = Buffer.from('"SYSTEM_MESSAGE"');

export interface IndexedTurnEntry {
  turnId: string;
  startOffset: number;
  endOffset: number;
  rowOffset: number;
  beforeAfterFinal: boolean;
  hasExplicitStepIndex: boolean;
}

export interface PersistedTurnIndex {
  version: number;
  nativeId: string;
  dev: string;
  ino: string;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  completeOffset: number;
  headSampleHex: string;
  tailSampleHex: string;
  boundaryAfterFinal: boolean;
  rowCount: number;
  firstStepIndex?: number;
  lastReplyModel?: string;
  turns: IndexedTurnEntry[];
}

function estimateIndexBytes(index: PersistedTurnIndex): number {
  return 512 + index.turns.length * 120;
}

const turnIndexCache = new LRUCache<string, PersistedTurnIndex>({
  max: 256,
  maxSize: TURN_INDEX_CACHE_MAX_BYTES,
  sizeCalculation: (entry) => estimateIndexBytes(entry),
  ttl: TURN_INDEX_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

let indexDiskHits = 0;
let indexMemoryHits = 0;
let indexIncrementalUpdates = 0;
let indexFullBuilds = 0;

export function getAgyTurnIndexStats(): {
  entries: number;
  bytes: number;
  diskHits: number;
  memoryHits: number;
  incrementalUpdates: number;
  fullBuilds: number;
} {
  return {
    entries: turnIndexCache.size,
    bytes: turnIndexCache.calculatedSize,
    diskHits: indexDiskHits,
    memoryHits: indexMemoryHits,
    incrementalUpdates: indexIncrementalUpdates,
    fullBuilds: indexFullBuilds,
  };
}

export function clearAgyTurnIndexCache(): void {
  turnIndexCache.clear();
  indexDiskHits = 0;
  indexMemoryHits = 0;
  indexIncrementalUpdates = 0;
  indexFullBuilds = 0;
}

export function safeCacheFileKey(nativeId: string): string {
  if (SAFE_ID_PATTERN.test(nativeId) && nativeId !== '.' && nativeId !== '..') {
    return nativeId;
  }
  return createHash('sha256').update(nativeId).digest('hex');
}

export function turnIndexDiskPath(profile: string, nativeId: string): string {
  return join(profile, '.pier-cache', 'turn-index', `${safeCacheFileKey(nativeId)}.json`);
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

export async function readExactSlice(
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

export async function captureBoundarySamples(
  handle: FileHandle,
  completeOffset: number,
): Promise<{ headSample: Buffer; tailSample: Buffer }> {
  if (completeOffset <= 0) {
    return { headSample: EMPTY_BUFFER, tailSample: EMPTY_BUFFER };
  }
  const headLen = Math.min(FINGERPRINT_SAMPLE_BYTES, completeOffset);
  const headSample = await readExactSlice(handle, 0, headLen);
  const tailLen = Math.min(FINGERPRINT_SAMPLE_BYTES, completeOffset);
  const tailOffset = completeOffset - tailLen;
  const tailSample =
    tailOffset === 0 && tailLen === headSample.length
      ? headSample
      : await readExactSlice(handle, tailOffset, tailLen);
  return { headSample, tailSample };
}

export async function verifyBoundarySamples(
  handle: FileHandle,
  completeOffset: number,
  headSample: Buffer,
  tailSample: Buffer,
): Promise<boolean> {
  if (completeOffset === 0) return headSample.length === 0 && tailSample.length === 0;
  if (headSample.length > 0) {
    const actualHead = await readExactSlice(handle, 0, headSample.length);
    if (actualHead.length !== headSample.length || !actualHead.equals(headSample)) {
      return false;
    }
  }
  if (tailSample.length > 0) {
    const tailOffset = completeOffset - tailSample.length;
    if (tailOffset < 0) return false;
    const actualTail = await readExactSlice(handle, tailOffset, tailSample.length);
    if (actualTail.length !== tailSample.length || !actualTail.equals(tailSample)) {
      return false;
    }
  }
  return true;
}

function isFastSkippableGenericLine(lineBuf: Buffer, hasFirstStepIndex: boolean): boolean {
  if (!hasFirstStepIndex) return false;
  if (lineBuf.length < 2 || lineBuf[0] !== 0x7b || lineBuf[lineBuf.length - 1] !== 0x7d) {
    return false;
  }
  if (lineBuf.indexOf(B_UNICODE_ESCAPE) !== -1) return false;
  if (lineBuf.indexOf(B_GENERIC) === -1) return false;
  return (
    lineBuf.indexOf(B_USER_EXPLICIT) === -1 &&
    lineBuf.indexOf(B_USER_INPUT) === -1 &&
    lineBuf.indexOf(B_PLANNER) === -1 &&
    lineBuf.indexOf(B_SYSTEM_MESSAGE) === -1
  );
}

function trimLineSlice(buf: Buffer): Buffer {
  let lo = 0;
  let hi = buf.length;
  while (lo < hi) {
    const b = buf[lo];
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) lo++;
    else break;
  }
  while (hi > lo) {
    const b = buf[hi - 1];
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) hi--;
    else break;
  }
  return lo === 0 && hi === buf.length ? buf : buf.subarray(lo, hi);
}

interface ScanMutableState {
  boundaryState: TurnBoundaryState;
  rowCount: number;
  firstStepIndex?: number;
  lastReplyModel?: string;
  usedTurnIdCounts: Map<string, number>;
  turns: IndexedTurnEntry[];
}

function ingestIndexedRow(
  state: ScanMutableState,
  row: RawTranscriptRow,
  lineStartOffset: number,
  lineEndOffset: number,
): void {
  const rowIndex = state.rowCount;
  state.rowCount += 1;
  if (state.firstStepIndex === undefined && typeof row.step_index === 'number') {
    state.firstStepIndex = row.step_index;
  }
  if (row.type === 'PLANNER_RESPONSE' && typeof row.model === 'string' && row.model) {
    state.lastReplyModel = row.model;
  }
  const beforeState = state.boundaryState;
  const decision = advanceTurnBoundary(beforeState, row);
  state.boundaryState = decision.next;

  if (decision.boundary !== undefined) {
    const prev = state.turns.at(-1);
    if (prev) prev.endOffset = lineStartOffset;
    const hasExplicitStepIndex = typeof row.step_index === 'number';
    const stepIndex = hasExplicitStepIndex ? (row.step_index as number) : rowIndex;
    state.turns.push({
      turnId: allocateUniqueTurnId(`turn-${stepIndex}`, state.usedTurnIdCounts),
      startOffset: lineStartOffset,
      endOffset: lineEndOffset,
      rowOffset: rowIndex,
      beforeAfterFinal: beforeState.afterFinal,
      hasExplicitStepIndex,
    });
    return;
  }

  const current = state.turns.at(-1);
  if (current) {
    current.endOffset = lineEndOffset;
  } else {
    state.turns.push({
      turnId: allocateUniqueTurnId('turn-0', state.usedTurnIdCounts),
      startOffset: lineStartOffset,
      endOffset: lineEndOffset,
      rowOffset: rowIndex,
      beforeAfterFinal: beforeState.afterFinal,
      hasExplicitStepIndex: typeof row.step_index === 'number',
    });
  }
}

async function scanRangeIntoIndex(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  state: ScanMutableState,
): Promise<{ completeOffset: number; aborted: boolean }> {
  const remaining = endOffset - startOffset;
  if (remaining <= 0) return { completeOffset: startOffset, aborted: false };
  const chunkSize = Math.min(TURN_INDEX_SCAN_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = startOffset;
  let completeOffset = startOffset;
  let carryChunks: Buffer[] = [];
  let carryBytes = 0;
  let carryStartOffset = startOffset;

  while (pos < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) return { completeOffset, aborted: true };
    const chunkStart = pos;
    pos += bytesRead;
    const slice = readBuf.subarray(0, bytesRead);
    let cursor = 0;

    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      if (nl === -1) break;
      const segLen = nl - cursor;
      const lineStartOffset = carryChunks.length > 0 ? carryStartOffset : chunkStart + cursor;
      const lineEndOffset = chunkStart + nl + 1;
      let rawLine: Buffer;
      if (carryChunks.length > 0) {
        const totalBytes = carryBytes + segLen;
        if (totalBytes > TURN_INDEX_MAX_LINE_BYTES) {
          diagnostics.publish({ stage: 'scan-line-limit', code: 'line_too_large' });
          return { completeOffset, aborted: true };
        }
        rawLine =
          segLen > 0
            ? Buffer.concat([...carryChunks, slice.subarray(cursor, nl)], totalBytes)
            : Buffer.concat(carryChunks, totalBytes);
        carryChunks = [];
        carryBytes = 0;
      } else {
        if (segLen > TURN_INDEX_MAX_LINE_BYTES) {
          diagnostics.publish({ stage: 'scan-line-limit', code: 'line_too_large' });
          return { completeOffset, aborted: true };
        }
        rawLine = slice.subarray(cursor, nl);
      }
      const trimmed = trimLineSlice(rawLine);
      if (trimmed.length > 0) {
        if (isFastSkippableGenericLine(trimmed, state.firstStepIndex !== undefined)) {
          state.rowCount += 1;
          state.boundaryState = { afterFinal: false };
          const current = state.turns.at(-1);
          if (current) current.endOffset = lineEndOffset;
        } else {
          const parsed = parseTranscriptRecord(trimmed.toString('utf8'));
          if (parsed === undefined) return { completeOffset, aborted: true };
          if (parsed !== null) {
            ingestIndexedRow(state, parsed, lineStartOffset, lineEndOffset);
          }
        }
      }
      cursor = nl + 1;
      completeOffset = lineEndOffset;
    }

    if (cursor < slice.length) {
      const tailLen = slice.length - cursor;
      const nextCarryBytes = carryBytes + tailLen;
      if (nextCarryBytes > TURN_INDEX_MAX_LINE_BYTES) {
        diagnostics.publish({ stage: 'scan-line-limit', code: 'line_too_large' });
        return { completeOffset, aborted: true };
      }
      if (carryChunks.length === 0) carryStartOffset = chunkStart + cursor;
      carryChunks.push(Buffer.from(slice.subarray(cursor)));
      carryBytes = nextCarryBytes;
    } else {
      carryStartOffset = pos;
    }
  }

  return { completeOffset, aborted: false };
}

function isValidPersistedTurnIndex(value: unknown, nativeId: string): value is PersistedTurnIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.version === TURN_INDEX_VERSION &&
    obj.nativeId === nativeId &&
    typeof obj.dev === 'string' &&
    typeof obj.ino === 'string' &&
    typeof obj.size === 'number' &&
    typeof obj.mtimeNs === 'string' &&
    typeof obj.ctimeNs === 'string' &&
    typeof obj.completeOffset === 'number' &&
    typeof obj.headSampleHex === 'string' &&
    typeof obj.tailSampleHex === 'string' &&
    typeof obj.boundaryAfterFinal === 'boolean' &&
    typeof obj.rowCount === 'number' &&
    Array.isArray(obj.turns)
  );
}

async function loadPersistedIndexFromDisk(
  profile: string,
  nativeId: string,
): Promise<PersistedTurnIndex | undefined> {
  const path = turnIndexDiskPath(profile, nativeId);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isValidPersistedTurnIndex(parsed, nativeId) ? parsed : undefined;
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      diagnostics.publish({ stage: 'load-disk', code });
    }
    return undefined;
  }
}

async function savePersistedIndexToDisk(
  profile: string,
  nativeId: string,
  index: PersistedTurnIndex,
): Promise<void> {
  const path = turnIndexDiskPath(profile, nativeId);
  const tmpPath = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmpPath, JSON.stringify(index), 'utf8');
    await rename(tmpPath, path);
  } catch (error) {
    diagnostics.publish({ stage: 'save-disk', code: errorCode(error) });
    await unlink(tmpPath).catch((cleanupError: unknown) => {
      if (errorCode(cleanupError) !== 'ENOENT') {
        diagnostics.publish({ stage: 'save-disk-cleanup', code: errorCode(cleanupError) });
      }
    });
  }
}

function sameIdentityUnchanged(index: PersistedTurnIndex, info: BigIntStats): boolean {
  return (
    index.dev === info.dev.toString() &&
    index.ino === info.ino.toString() &&
    index.size === Number(info.size) &&
    index.mtimeNs === info.mtimeNs.toString() &&
    index.ctimeNs === info.ctimeNs.toString()
  );
}

function canIncrementallyExtend(index: PersistedTurnIndex, info: BigIntStats): boolean {
  const bytes = Number(info.size);
  return (
    index.dev === info.dev.toString() &&
    index.ino === info.ino.toString() &&
    bytes > index.size &&
    index.completeOffset > 0 &&
    bytes >= index.completeOffset
  );
}

export async function tryLoadFreshTurnIndex(
  profile: string,
  nativeId: string,
  filePath: string,
  handle: FileHandle,
  info: BigIntStats,
): Promise<PersistedTurnIndex | undefined> {
  let candidate = turnIndexCache.get(filePath);
  let fromDisk = false;
  if (!candidate) {
    candidate = await loadPersistedIndexFromDisk(profile, nativeId);
    fromDisk = candidate !== undefined;
  }
  if (!candidate) return undefined;

  const bytes = Number(info.size);
  if (sameIdentityUnchanged(candidate, info)) {
    if (fromDisk) {
      const ok = await verifyBoundarySamples(
        handle,
        candidate.completeOffset,
        Buffer.from(candidate.headSampleHex, 'hex'),
        Buffer.from(candidate.tailSampleHex, 'hex'),
      );
      if (!ok) {
        turnIndexCache.delete(filePath);
        return undefined;
      }
      indexDiskHits += 1;
      turnIndexCache.set(filePath, candidate);
    } else {
      indexMemoryHits += 1;
    }
    return candidate;
  }

  if (canIncrementallyExtend(candidate, info)) {
    const ok = await verifyBoundarySamples(
      handle,
      candidate.completeOffset,
      Buffer.from(candidate.headSampleHex, 'hex'),
      Buffer.from(candidate.tailSampleHex, 'hex'),
    );
    if (!ok) {
      turnIndexCache.delete(filePath);
      return undefined;
    }
    const state: ScanMutableState = {
      boundaryState: { afterFinal: candidate.boundaryAfterFinal },
      rowCount: candidate.rowCount,
      firstStepIndex: candidate.firstStepIndex,
      lastReplyModel: candidate.lastReplyModel,
      usedTurnIdCounts: seedUsedTurnIdCounts(candidate.turns.map((turn) => turn.turnId)),
      turns: candidate.turns.map((turn) => ({ ...turn })),
    };
    const scanned = await scanRangeIntoIndex(handle, candidate.completeOffset, bytes, state);
    if (scanned.aborted) {
      turnIndexCache.delete(filePath);
      return undefined;
    }
    const samples = await captureBoundarySamples(handle, scanned.completeOffset);
    const updated: PersistedTurnIndex = {
      version: TURN_INDEX_VERSION,
      nativeId,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      size: bytes,
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
      completeOffset: scanned.completeOffset,
      headSampleHex: samples.headSample.toString('hex'),
      tailSampleHex: samples.tailSample.toString('hex'),
      boundaryAfterFinal: state.boundaryState.afterFinal,
      rowCount: state.rowCount,
      ...(state.firstStepIndex !== undefined && { firstStepIndex: state.firstStepIndex }),
      ...(state.lastReplyModel !== undefined && { lastReplyModel: state.lastReplyModel }),
      turns: state.turns,
    };
    indexIncrementalUpdates += 1;
    turnIndexCache.set(filePath, updated);
    await savePersistedIndexToDisk(profile, nativeId, updated);
    return updated;
  }

  turnIndexCache.delete(filePath);
  return undefined;
}

export async function buildAndPersistTurnIndex(
  profile: string,
  nativeId: string,
  filePath: string,
  handle: FileHandle,
  info: BigIntStats,
): Promise<PersistedTurnIndex | undefined> {
  const bytes = Number(info.size);
  const state: ScanMutableState = {
    boundaryState: { ...INITIAL_TURN_BOUNDARY_STATE },
    rowCount: 0,
    usedTurnIdCounts: new Map(),
    turns: [],
  };
  const scanned = await scanRangeIntoIndex(handle, 0, bytes, state);
  if (scanned.aborted) {
    turnIndexCache.delete(filePath);
    return undefined;
  }
  const samples = await captureBoundarySamples(handle, scanned.completeOffset);
  const after = await handle.stat({ bigint: true });
  const sameSizeModified =
    after.size === info.size && (after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs);
  if (
    after.dev !== info.dev ||
    after.ino !== info.ino ||
    after.size < info.size ||
    sameSizeModified
  ) {
    return undefined;
  }
  if (
    after.size > info.size &&
    !(await verifyBoundarySamples(
      handle,
      scanned.completeOffset,
      samples.headSample,
      samples.tailSample,
    ))
  ) {
    return undefined;
  }
  const index: PersistedTurnIndex = {
    version: TURN_INDEX_VERSION,
    nativeId,
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    size: bytes,
    mtimeNs: info.mtimeNs.toString(),
    ctimeNs: info.ctimeNs.toString(),
    completeOffset: scanned.completeOffset,
    headSampleHex: samples.headSample.toString('hex'),
    tailSampleHex: samples.tailSample.toString('hex'),
    boundaryAfterFinal: state.boundaryState.afterFinal,
    rowCount: state.rowCount,
    ...(state.firstStepIndex !== undefined && { firstStepIndex: state.firstStepIndex }),
    ...(state.lastReplyModel !== undefined && { lastReplyModel: state.lastReplyModel }),
    turns: state.turns,
  };
  indexFullBuilds += 1;
  turnIndexCache.set(filePath, index);
  await savePersistedIndexToDisk(profile, nativeId, index);
  return index;
}

export async function getOrBuildTurnIndex(
  profile: string,
  nativeId: string,
  filePath: string,
  handle: FileHandle,
  info: BigIntStats,
): Promise<PersistedTurnIndex | undefined> {
  const existing = await tryLoadFreshTurnIndex(profile, nativeId, filePath, handle, info);
  if (existing) return existing;
  return buildAndPersistTurnIndex(profile, nativeId, filePath, handle, info);
}

export function invalidateTurnIndexForFile(filePath: string): void {
  turnIndexCache.delete(filePath);
}

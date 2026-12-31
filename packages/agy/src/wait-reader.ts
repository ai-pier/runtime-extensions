import { open, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import type { ActivityWaitItem } from '@ai-pier/core';
import {
  capturePrefixFingerprint,
  verifyPrefixFingerprint,
  type PrefixFingerprint,
} from './prefix-fingerprint.ts';
import { estimateStringBytes, estimateUnknownBytes } from './transcript-memory.ts';
import {
  createWaitScanner,
  type WaitScanResult,
  type WaitScanner,
  type WaitTranscriptRow,
} from './wait-scanner.ts';

/**
 * Incremental chunked reader for `transcript_full.jsonl` wait state.
 *
 * Maintains a bounded LRU cache of reduced {@link WaitScanner} snapshots keyed
 * by transcript path:
 * - Unchanged file stat within the timer deadline returns cached items in O(1).
 * - Unchanged file stat past a timer deadline re-projects the cached scanner
 *   in memory without re-reading disk.
 * - Append-only growth (same `dev`/`ino`, `size >= completeOffset`, matching
 *   64-byte head & tail fingerprints) reads only newly appended bytes in 2 MiB
 *   chunks via `Buffer.indexOf(0x0a)`.
 * - Truncation, inode replacement, or in-place rewrite falls back cleanly to a
 *   full cold chunked scan.
 * - Unterminated trailing lines (torn flushes or complete final lines lacking
 *   `\n`) are never committed into `completeOffset`, so partial lines recover
 *   losslessly on the next append and complete final lines are projected via a
 *   cloned scanner without double ingestion.
 */

const READ_CHUNK_BYTES = 2 * 1024 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);

// Exact ASCII needles covering every state-mutating branch in `wait-tracker.ts`.
// Any line lacking all active needles (and shaped like `{...}`) cannot mutate
// wait state and advances only the scanner ordinal without UTF-8 decode/parse.
const B_UNICODE_ESCAPE = Buffer.from('\\u');
const B_TOOL_CALLS = Buffer.from('"tool_calls"');
const B_TOOL_NAMES = [
  Buffer.from('invoke_subagent'),
  Buffer.from('run_command'),
  Buffer.from('run_workflow'),
  Buffer.from('schedule'),
  Buffer.from('manage_task'),
  Buffer.from('manage_subagents'),
];
const B_TASK_START = Buffer.from('Tool is running as a background task with task id:');
const B_RUNNING = Buffer.from('RUNNING');
const B_SUBAGENT_CREATED = Buffer.from('Created the following subagent:');
const B_SYSTEM_MESSAGE = Buffer.from('SYSTEM_MESSAGE');
const B_GENERIC = Buffer.from('GENERIC');
const B_TASK_ID = Buffer.from('task-');
const B_STEP_INDEX = Buffer.from('"step_index"');
const B_CONTEXT_SUMMARY = Buffer.from('CONTEXT_SUMMARY');
const B_CHECKPOINT = Buffer.from('CHECKPOINT');

export interface TranscriptWaitSnapshot {
  items: ActivityWaitItem[];
  timerBackingTaskIds?: ReadonlyMap<string, string>;
}

const EMPTY_WAIT_SNAPSHOT: TranscriptWaitSnapshot = { items: [] };

interface WaitReaderEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  /** Byte offset immediately after the last `\n` committed into `scanner`. */
  completeOffset: number;
  prefix: PrefixFingerprint;
  scanner: WaitScanner;
  /** Parsed trailing line after `completeOffset` when file lacks a final `\n`. */
  trailingRow?: WaitTranscriptRow;
  lastRevision: string;
  lastScannedAt: number;
  lastExpiresAt: number;
  lastItems: ActivityWaitItem[];
  lastTimerBackingTaskIds?: ReadonlyMap<string, string>;
  estimatedBytes: number;
}

export const AGY_WAIT_CACHE_MAX = 1024;
export const AGY_WAIT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const AGY_WAIT_CACHE_IDLE_TTL_MS = 15 * 60_000;

export interface AgyWaitReaderOptions {
  max?: number;
  maxBytes?: number;
  ttlMs?: number;
}

function estimateWaitReaderEntryBytes(entry: Omit<WaitReaderEntry, 'estimatedBytes'>): number {
  let bytes =
    576 +
    estimateStringBytes(entry.lastRevision) +
    entry.scanner.estimateBytes() +
    (entry.trailingRow ? estimateUnknownBytes(entry.trailingRow) : 0);
  for (const item of entry.lastItems) {
    bytes +=
      160 +
      estimateStringBytes(item.id) +
      estimateStringBytes(item.label) +
      estimateStringBytes(item.since);
  }
  return Math.max(512, bytes);
}

function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0d ||
    byte === 0x0a ||
    byte === 0x0b ||
    byte === 0x0c
  );
}

function trimAsciiSlice(buf: Buffer): Buffer {
  let lo = 0;
  let hi = buf.length;
  while (lo < hi && isAsciiWhitespace(buf[lo])) lo++;
  while (hi > lo && isAsciiWhitespace(buf[hi - 1])) hi--;
  return lo === 0 && hi === buf.length ? buf : buf.subarray(lo, hi);
}

function hasAnyWaitToolName(buf: Buffer): boolean {
  for (const needle of B_TOOL_NAMES) {
    if (buf.indexOf(needle) !== -1) return true;
  }
  return false;
}

function mayAffectWaitState(trimmed: Buffer, scanner: WaitScanner): boolean {
  if (scanner.expectsTaskListResult()) return true;
  // Non-object JSON (or BOM/unusual framing) and Unicode-escaped strings go
  // through JSON.parse so wait detection and ordinal tracking stay 100%
  // identical to full parsing.
  if (trimmed[0] !== 0x7b || trimmed[trimmed.length - 1] !== 0x7d) return true;
  if (trimmed.indexOf(B_UNICODE_ESCAPE) !== -1) return true;
  if (trimmed.indexOf(B_TOOL_CALLS) !== -1 && hasAnyWaitToolName(trimmed)) return true;
  if (trimmed.indexOf(B_TASK_START) !== -1 && trimmed.indexOf(B_RUNNING) !== -1) return true;
  if (scanner.hasPendingInvokes() && trimmed.indexOf(B_SUBAGENT_CREATED) !== -1) return true;
  const openTasks = scanner.hasOpenTasks();
  const openSubagents = scanner.hasOpenSubagents();
  if (
    (openTasks ||
      openSubagents ||
      scanner.hasOpenTimers() ||
      scanner.hasPendingInvokes() ||
      scanner.hasPendingHints()) &&
    trimmed.indexOf(B_SYSTEM_MESSAGE) !== -1
  ) {
    return true;
  }
  if (openTasks && trimmed.indexOf(B_GENERIC) !== -1 && trimmed.indexOf(B_TASK_ID) !== -1) {
    return true;
  }
  if (openTasks && trimmed.indexOf(B_STEP_INDEX) !== -1 && scanner.hasOpenTaskStepNeedle(trimmed)) {
    return true;
  }
  if ((openSubagents || openTasks) && trimmed.indexOf(B_CONTEXT_SUMMARY) !== -1) return true;
  if (openTasks && trimmed.indexOf(B_CHECKPOINT) !== -1) return true;
  return false;
}

function parseWaitRow(line: string): WaitTranscriptRow | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === 'object') return parsed as WaitTranscriptRow;
  } catch {
    // A partially flushed or malformed line is ignored, matching full-scan behavior.
  }
  return undefined;
}

function processCompleteLine(lineBuf: Buffer, scanner: WaitScanner): void {
  const trimmed = trimAsciiSlice(lineBuf);
  if (trimmed.length === 0) return;
  if (!mayAffectWaitState(trimmed, scanner)) {
    scanner.skipRow();
    return;
  }
  const row = parseWaitRow(trimmed.toString('utf8'));
  if (row) scanner.ingest(row);
}

interface ScanRangeResult {
  completeOffset: number;
  trailingRow?: WaitTranscriptRow;
  truncated: boolean;
}

async function scanFileRange(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  scanner: WaitScanner,
): Promise<ScanRangeResult> {
  const remaining = endOffset - startOffset;
  if (remaining <= 0) {
    return { completeOffset: startOffset, truncated: false };
  }
  const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = startOffset;
  let completeOffset = startOffset;
  let carry = EMPTY_BUFFER;
  let truncated = false;

  while (pos < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) {
      truncated = true;
      break;
    }
    const chunkStartOffset = pos;
    pos += bytesRead;
    const slice = readBuf.subarray(0, bytesRead);
    const carryLen = carry.length;
    const work = carryLen > 0 ? Buffer.concat([carry, slice]) : slice;
    let cursor = 0;

    while (cursor < work.length) {
      const nl = work.indexOf(0x0a, cursor);
      if (nl === -1) break;
      processCompleteLine(work.subarray(cursor, nl), scanner);
      cursor = nl + 1;
      completeOffset = chunkStartOffset - carryLen + cursor;
    }

    carry = cursor < work.length ? Buffer.from(work.subarray(cursor)) : EMPTY_BUFFER;
  }

  let trailingRow: WaitTranscriptRow | undefined;
  if (carry.length > 0) {
    const trimmed = trimAsciiSlice(carry);
    if (trimmed.length > 0) {
      trailingRow = parseWaitRow(trimmed.toString('utf8'));
    }
  }

  return { completeOffset, trailingRow, truncated };
}

function projectEntry(
  scanner: WaitScanner,
  trailingRow: WaitTranscriptRow | undefined,
  nowMs: number,
): WaitScanResult {
  if (!trailingRow) return scanner.finalize(nowMs);
  const speculative = scanner.clone();
  speculative.ingest(trailingRow);
  return speculative.finalize(nowMs);
}

function fileRevisionOf(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function createAgyWaitReader(options: AgyWaitReaderOptions = {}) {
  const maxBytes = Math.max(512, options.maxBytes ?? AGY_WAIT_CACHE_MAX_BYTES);
  const cache = new LRUCache<string, WaitReaderEntry>({
    max: Math.max(1, options.max ?? AGY_WAIT_CACHE_MAX),
    maxSize: maxBytes,
    sizeCalculation: (entry) => Math.max(512, entry.estimatedBytes),
    ttl: options.ttlMs ?? AGY_WAIT_CACHE_IDLE_TTL_MS,
    updateAgeOnGet: true,
  });
  const fileQueues = new Map<string, Promise<void>>();

  function enqueueWaitRead<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = fileQueues.get(filePath) ?? Promise.resolve();
    const result = previous.then(task);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    fileQueues.set(filePath, tail);
    void tail.finally(() => {
      if (fileQueues.get(filePath) === tail) fileQueues.delete(filePath);
    });
    return result;
  }

  function clear(): void {
    cache.clear();
  }

  function stats(): { entries: number; bytes: number } {
    return { entries: cache.size, bytes: cache.calculatedSize };
  }

  async function readTranscriptWaitSnapshot(
    profile: string,
    nativeId: string,
    nowMs: number = Date.now(),
  ): Promise<TranscriptWaitSnapshot> {
    const filePath = join(
      profile,
      'brain',
      nativeId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );

    // Fast O(1) path before queueing when stat is unchanged and still valid.
    let outerRevision: string;
    try {
      const info = await stat(filePath, { bigint: true });
      if (!info.isFile() || info.size === 0n) {
        cache.delete(filePath);
        return EMPTY_WAIT_SNAPSHOT;
      }
      outerRevision = fileRevisionOf(info);
      const cached = cache.get(filePath);
      if (
        cached &&
        cached.lastRevision === outerRevision &&
        cached.lastScannedAt <= nowMs &&
        nowMs < cached.lastExpiresAt
      ) {
        return {
          items: cached.lastItems,
          ...(cached.lastTimerBackingTaskIds && {
            timerBackingTaskIds: cached.lastTimerBackingTaskIds,
          }),
        };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        cache.delete(filePath);
        return EMPTY_WAIT_SNAPSHOT;
      }
      throw error;
    }

    return enqueueWaitRead(filePath, async () => {
      let handle: FileHandle;
      try {
        handle = await open(filePath, 'r');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          cache.delete(filePath);
          return EMPTY_WAIT_SNAPSHOT;
        }
        throw error;
      }

      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile() || info.size === 0n) {
          cache.delete(filePath);
          return EMPTY_WAIT_SNAPSHOT;
        }
        const revision = fileRevisionOf(info);
        const size = Number(info.size);
        const cached = cache.get(filePath);

        if (cached && cached.lastRevision === revision) {
          if (cached.lastScannedAt <= nowMs && nowMs < cached.lastExpiresAt) {
            return {
              items: cached.lastItems,
              ...(cached.lastTimerBackingTaskIds && {
                timerBackingTaskIds: cached.lastTimerBackingTaskIds,
              }),
            };
          }
          const projected = projectEntry(cached.scanner, cached.trailingRow, nowMs);
          cached.lastScannedAt = nowMs;
          cached.lastExpiresAt = projected.expiresAt;
          cached.lastItems = projected.items;
          cached.lastTimerBackingTaskIds = projected.timerBackingTaskIds;
          return {
            items: projected.items,
            ...(projected.timerBackingTaskIds && {
              timerBackingTaskIds: projected.timerBackingTaskIds,
            }),
          };
        }

        const canAppend =
          cached !== undefined &&
          cached.dev === info.dev &&
          cached.ino === info.ino &&
          cached.completeOffset > 0 &&
          size > cached.completeOffset &&
          info.size > cached.size &&
          (await verifyPrefixFingerprint(handle, cached.prefix));

        const workingScanner = canAppend
          ? cached.scanner.clone()
          : createWaitScanner({ sessionId: nativeId });
        const startOffset = canAppend ? cached.completeOffset : 0;
        const scanned = await scanFileRange(handle, startOffset, size, workingScanner);
        const projected = projectEntry(workingScanner, scanned.trailingRow, nowMs);
        const snapshot: TranscriptWaitSnapshot = {
          items: projected.items,
          ...(projected.timerBackingTaskIds && {
            timerBackingTaskIds: projected.timerBackingTaskIds,
          }),
        };

        if (scanned.truncated) {
          cache.delete(filePath);
          return snapshot;
        }

        const prefix =
          canAppend && scanned.completeOffset === cached.completeOffset
            ? cached.prefix
            : await capturePrefixFingerprint(handle, scanned.completeOffset);

        const after = await handle.stat({ bigint: true });
        if (!prefix || fileRevisionOf(after) !== revision) {
          return snapshot;
        }

        const baseEntry = {
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          completeOffset: scanned.completeOffset,
          prefix,
          scanner: workingScanner,
          trailingRow: scanned.trailingRow,
          lastRevision: revision,
          lastScannedAt: nowMs,
          lastExpiresAt: projected.expiresAt,
          lastItems: projected.items,
          ...(projected.timerBackingTaskIds && {
            lastTimerBackingTaskIds: projected.timerBackingTaskIds,
          }),
        };
        const estimatedBytes = estimateWaitReaderEntryBytes(baseEntry);
        if (estimatedBytes <= maxBytes) {
          cache.set(filePath, { ...baseEntry, estimatedBytes });
        } else {
          cache.delete(filePath);
        }
        return snapshot;
      } finally {
        await handle.close();
      }
    });
  }

  async function readTranscriptWaitItems(
    profile: string,
    nativeId: string,
    nowMs: number = Date.now(),
  ): Promise<ActivityWaitItem[]> {
    return (await readTranscriptWaitSnapshot(profile, nativeId, nowMs)).items;
  }

  return { readTranscriptWaitItems, readTranscriptWaitSnapshot, clear, stats };
}

const defaultAgyWaitReader = createAgyWaitReader();

export function clearWaitReaderCache(): void {
  defaultAgyWaitReader.clear();
}

export function getWaitReaderCacheStats(): { entries: number; bytes: number } {
  return defaultAgyWaitReader.stats();
}

export function readTranscriptWaitItems(
  profile: string,
  nativeId: string,
  nowMs: number = Date.now(),
): Promise<ActivityWaitItem[]> {
  return defaultAgyWaitReader.readTranscriptWaitItems(profile, nativeId, nowMs);
}

export function readTranscriptWaitSnapshot(
  profile: string,
  nativeId: string,
  nowMs: number = Date.now(),
): Promise<TranscriptWaitSnapshot> {
  return defaultAgyWaitReader.readTranscriptWaitSnapshot(profile, nativeId, nowMs);
}

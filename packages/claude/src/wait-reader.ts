import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { open, type FileHandle } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import { PierError, type ActivityWaitItem } from '@ai-pier/core';
import {
  capturePrefixFingerprint,
  verifyPrefixFingerprint,
  type PrefixFingerprint,
} from './prefix-fingerprint.ts';
import {
  activeClaudeWaitItems,
  createClaudeWaitScanner,
  type ClaudeWaitEntry,
  type ClaudeWaitRow,
  type ClaudeWaitScanner,
} from './wait-tracker.ts';

/**
 * Incremental chunked reader for raw Claude `.jsonl` transcript wait state.
 *
 * Single source of truth shared by `listClaudeSessions`, `findClaudeSession`,
 * and `readClaudeHistory`:
 * - Scans raw main-session JSONL lines (skipping `isSidechain: true`), so
 *   concurrent sibling-branch `tool_result` rows and `uuid`-less
 *   `queue-operation` `<task-notification>` envelopes are never dropped.
 * - Unchanged file revision returns cached entries in O(1) while evaluating
 *   live wall-clock expiry on every read.
 * - Pure appends (same `dev`/`ino`, `size >= completeOffset`, matching 64-byte
 *   head & tail fingerprints) scan only newly appended bytes in 2 MiB chunks.
 * - Truncation, inode replacement, or in-place rewrite resets cleanly to a
 *   cold full scan.
 */

export interface ClaudeWaitFile {
  path: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  revision: string;
}

export interface ClaudeWaitCacheStats {
  hits: number;
  incrementalReads: number;
  fullReads: number;
  bytesRead: number;
}

export interface ReadWaitItemsOptions {
  /** Reject any malformed complete line with 502 `source_unavailable` (bypassing keyword pre-filter). */
  strict?: boolean;
}

const diagnostics = channel('ai-pier.claude.history');
const READ_CHUNK_BYTES = 2 * 1024 * 1024;
const WAIT_BATCH_CONCURRENCY = 16;
export const WAIT_CACHE_MAX = 4096;
export const WAIT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const WAIT_CACHE_IDLE_TTL_MS = 15 * 60_000;

export interface ClaudeWaitReaderOptions {
  max?: number;
  maxBytes?: number;
  ttlMs?: number;
}

// Exact ASCII needles covering every state-mutating branch in `wait-tracker.ts`.
const B_UNICODE_ESCAPE = Buffer.from('\\u');
const B_TOOL_USE = Buffer.from('"tool_use"');
const B_TOOL_RESULT = Buffer.from('"tool_result"');
const B_SYSTEM = Buffer.from('"system"');
const B_SYSTEM_SUBTYPES = [
  Buffer.from('background_tasks_changed'),
  Buffer.from('task_started'),
  Buffer.from('task_progress'),
  Buffer.from('task_updated'),
  Buffer.from('task_notification'),
];
const B_TASK_NOTIFICATION = Buffer.from('task-notification');

interface WaitReaderEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  /** Byte offset right after the last `\n` committed into `scanner`. */
  completeOffset: number;
  prefix: PrefixFingerprint;
  scanner: ClaudeWaitScanner;
  entries: readonly ClaudeWaitEntry[];
  strict: boolean;
  lastRevision: string;
  estimatedBytes: number;
}

function estimateWaitReaderEntryBytes(entry: Omit<WaitReaderEntry, 'estimatedBytes'>): number {
  let bytes = 512 + entry.lastRevision.length * 2 + entry.scanner.estimateBytes();
  if (entry.prefix.kind === 'sha256') bytes += entry.prefix.digest.byteLength + 64;
  for (const item of entry.entries) {
    bytes +=
      160 +
      (item.item.id?.length ?? 0) * 2 +
      (item.item.label?.length ?? 0) * 2 +
      (item.item.since?.length ?? 0) * 2;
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

function hasSystemWaitSubtype(buf: Buffer): boolean {
  for (const needle of B_SYSTEM_SUBTYPES) {
    if (buf.indexOf(needle) !== -1) return true;
  }
  return false;
}

function mayAffectClaudeWaitState(trimmed: Buffer, scanner: ClaudeWaitScanner): boolean {
  if (trimmed[0] !== 0x7b || trimmed[trimmed.length - 1] !== 0x7d) return true;
  if (trimmed.indexOf(B_UNICODE_ESCAPE) !== -1) return true;
  if (trimmed.indexOf(B_TOOL_USE) !== -1) return true;
  if (scanner.hasPendingToolResults() && trimmed.indexOf(B_TOOL_RESULT) !== -1) return true;
  if (trimmed.indexOf(B_SYSTEM) !== -1 && hasSystemWaitSubtype(trimmed)) return true;
  if (scanner.hasOpenWaits() && trimmed.indexOf(B_TASK_NOTIFICATION) !== -1) return true;
  return false;
}

function parseWaitRow(line: string): { row?: ClaudeWaitRow; partial: boolean } {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { row: parsed as ClaudeWaitRow, partial: false };
    }
    return { partial: false };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Match `json-lines.ts`: a trailing partial record is tolerated until a subsequent record arrives.
    return { partial: true };
  }
}

function processCompleteLine(
  lineBuf: Buffer,
  scanner: ClaudeWaitScanner,
  partialSeen: boolean,
  strict: boolean,
): { partial: boolean } {
  const trimmed = trimAsciiSlice(lineBuf);
  if (trimmed.length === 0) return { partial: partialSeen };
  if (strict) {
    if (partialSeen) {
      throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
    }
    const parsed = parseWaitRow(trimmed.toString('utf8'));
    if (parsed.row) scanner.ingest(parsed.row);
    return { partial: parsed.partial };
  }
  if (!mayAffectClaudeWaitState(trimmed, scanner)) return { partial: false };
  const parsed = parseWaitRow(trimmed.toString('utf8'));
  if (parsed.partial) {
    diagnostics.publish({ stage: 'wait-scan', code: 'malformed_line' });
    return { partial: false };
  }
  if (parsed.row) scanner.ingest(parsed.row);
  return { partial: false };
}

interface ScanRangeResult {
  completeOffset: number;
  trailingRow?: ClaudeWaitRow;
  truncated: boolean;
  bytesRead: number;
  prefix?: PrefixFingerprint;
}

async function scanFileRange(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  scanner: ClaudeWaitScanner,
  strict: boolean,
): Promise<ScanRangeResult> {
  const remaining = endOffset - startOffset;
  if (remaining <= 0) {
    return {
      completeOffset: startOffset,
      truncated: false,
      bytesRead: 0,
      ...(startOffset === 0 && { prefix: { kind: 'empty', completeOffset: 0 } }),
    };
  }
  const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = startOffset;
  let completeOffset = startOffset;
  const carryChunks: Buffer[] = [];
  let carryBytes = 0;
  let truncated = false;
  let partialSeen = false;
  let totalRead = 0;
  const hash = startOffset === 0 ? createHash('sha256') : undefined;
  let hashValid = hash !== undefined;

  while (pos < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) {
      truncated = true;
      break;
    }
    totalRead += bytesRead;
    const chunkStartOffset = pos;
    pos += bytesRead;
    const slice = readBuf.subarray(0, bytesRead);
    const firstNl = slice.indexOf(0x0a);

    if (firstNl === -1) {
      carryChunks.push(Buffer.from(slice));
      carryBytes += slice.length;
      continue;
    }

    let cursor = 0;
    if (carryBytes > 0) {
      const lineBuf =
        firstNl > 0
          ? Buffer.concat([...carryChunks, slice.subarray(0, firstNl)], carryBytes + firstNl)
          : carryChunks.length === 1
            ? carryChunks[0]
            : Buffer.concat(carryChunks, carryBytes);
      const outcome = processCompleteLine(lineBuf, scanner, partialSeen, strict);
      partialSeen = outcome.partial;
      cursor = firstNl + 1;
      if (!partialSeen) {
        completeOffset = chunkStartOffset + cursor;
        if (hashValid && hash) {
          for (const chunk of carryChunks) hash.update(chunk);
          hash.update(slice.subarray(0, cursor));
        }
      } else {
        hashValid = false;
      }
      carryChunks.length = 0;
      carryBytes = 0;
    }

    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      if (nl === -1) break;
      const outcome = processCompleteLine(slice.subarray(cursor, nl), scanner, partialSeen, strict);
      partialSeen = outcome.partial;
      const lineStart = cursor;
      cursor = nl + 1;
      // In strict mode do not commit an unparseable trailing line into `completeOffset` so an
      // append after it re-evaluates and surfaces `source_unavailable` identically to full scan.
      if (!partialSeen) {
        completeOffset = chunkStartOffset + cursor;
        if (hashValid && hash) hash.update(slice.subarray(lineStart, cursor));
      } else {
        hashValid = false;
      }
    }

    if (cursor < slice.length) {
      const rem = Buffer.from(slice.subarray(cursor));
      carryChunks.push(rem);
      carryBytes = rem.length;
    }
  }

  let trailingRow: ClaudeWaitRow | undefined;
  if (carryBytes > 0) {
    const trailingBuf =
      carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes);
    const trimmed = trimAsciiSlice(trailingBuf);
    if (trimmed.length > 0) {
      if (strict && partialSeen) {
        throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
      }
      trailingRow = parseWaitRow(trimmed.toString('utf8')).row;
    }
  }

  const prefix: PrefixFingerprint | undefined =
    hashValid && hash && !truncated
      ? completeOffset > 0
        ? { kind: 'sha256', completeOffset, digest: hash.digest() }
        : { kind: 'empty', completeOffset: 0 }
      : undefined;

  return { completeOffset, trailingRow, truncated, bytesRead: totalRead, prefix };
}

function projectEntries(
  scanner: ClaudeWaitScanner,
  trailingRow: ClaudeWaitRow | undefined,
): ClaudeWaitEntry[] {
  if (!trailingRow) return scanner.entries();
  const speculative = scanner.clone();
  speculative.ingest(trailingRow);
  return speculative.entries();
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

function isAbsentWaitError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export function createClaudeWaitReader(options: ClaudeWaitReaderOptions = {}) {
  const maxBytes = Math.max(512, options.maxBytes ?? WAIT_CACHE_MAX_BYTES);
  const cache = new LRUCache<string, WaitReaderEntry>({
    max: Math.max(1, options.max ?? WAIT_CACHE_MAX),
    maxSize: maxBytes,
    sizeCalculation: (entry) => Math.max(512, entry.estimatedBytes),
    ttl: options.ttlMs ?? WAIT_CACHE_IDLE_TTL_MS,
    updateAgeOnGet: true,
  });
  const fileQueues = new Map<string, Promise<void>>();
  const stats: ClaudeWaitCacheStats = {
    hits: 0,
    incrementalReads: 0,
    fullReads: 0,
    bytesRead: 0,
  };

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
    stats.hits = 0;
    stats.incrementalReads = 0;
    stats.fullReads = 0;
    stats.bytesRead = 0;
  }

  function getStats(): Readonly<ClaudeWaitCacheStats> {
    return { ...stats };
  }

  function getMemoryStats(): { entries: number; bytes: number } {
    return { entries: cache.size, bytes: cache.calculatedSize };
  }

  async function readWaitItems(
    file: ClaudeWaitFile,
    nowMs: number = Date.now(),
    readOptions?: ReadWaitItemsOptions,
  ): Promise<ActivityWaitItem[]> {
    const strict = readOptions?.strict === true;
    const fast = cache.get(file.path);
    if (fast && fast.lastRevision === file.revision && (!strict || fast.strict)) {
      stats.hits += 1;
      return activeClaudeWaitItems(fast.entries, nowMs);
    }

    return enqueueWaitRead(file.path, async () => {
      const queued = cache.get(file.path);
      if (queued && queued.lastRevision === file.revision && (!strict || queued.strict)) {
        stats.hits += 1;
        return activeClaudeWaitItems(queued.entries, nowMs);
      }

      let handle: FileHandle;
      try {
        handle = await open(file.path, 'r');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') cache.delete(file.path);
        throw error;
      }

      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile() || info.size === 0n) {
          cache.delete(file.path);
          return [];
        }
        const revision = fileRevisionOf(info);
        const size = Number(info.size);
        const cached = cache.get(file.path);
        if (cached && cached.lastRevision === revision && (!strict || cached.strict)) {
          stats.hits += 1;
          return activeClaudeWaitItems(cached.entries, nowMs);
        }

        const canAppend =
          cached !== undefined &&
          (!strict || cached.strict) &&
          cached.dev === info.dev &&
          cached.ino === info.ino &&
          cached.completeOffset > 0 &&
          size > cached.completeOffset &&
          info.size > cached.size &&
          (await verifyPrefixFingerprint(handle, cached.prefix));

        const workingScanner = canAppend ? cached.scanner.clone() : createClaudeWaitScanner();
        const startOffset = canAppend ? cached.completeOffset : 0;
        const scanned = await scanFileRange(handle, startOffset, size, workingScanner, strict);

        stats.bytesRead += scanned.bytesRead;
        if (canAppend) stats.incrementalReads += 1;
        else stats.fullReads += 1;

        const entries = projectEntries(workingScanner, scanned.trailingRow);
        if (scanned.truncated) {
          cache.delete(file.path);
          return activeClaudeWaitItems(entries, nowMs);
        }

        const prefix =
          scanned.prefix ??
          (canAppend && scanned.completeOffset === cached.completeOffset
            ? cached.prefix
            : await capturePrefixFingerprint(handle, scanned.completeOffset));
        const after = await handle.stat({ bigint: true });
        if (!prefix || fileRevisionOf(after) !== revision) {
          return activeClaudeWaitItems(entries, nowMs);
        }

        const baseEntry = {
          dev: info.dev,
          ino: info.ino,
          size: info.size,
          completeOffset: scanned.completeOffset,
          prefix,
          scanner: workingScanner,
          entries,
          strict,
          lastRevision: revision,
        };
        const estimatedBytes = estimateWaitReaderEntryBytes(baseEntry);
        if (estimatedBytes <= maxBytes) {
          cache.set(file.path, { ...baseEntry, estimatedBytes });
        } else {
          cache.delete(file.path);
        }
        return activeClaudeWaitItems(entries, nowMs);
      } finally {
        await handle.close();
      }
    });
  }

  async function readWaitItemsBatch(
    files: readonly ClaudeWaitFile[],
    nowMs: number = Date.now(),
  ): Promise<Record<string, ActivityWaitItem[]>> {
    const result: Record<string, ActivityWaitItem[]> = {};
    for (let i = 0; i < files.length; i += WAIT_BATCH_CONCURRENCY) {
      const chunk = files.slice(i, i + WAIT_BATCH_CONCURRENCY);
      const itemsList = await Promise.all(
        chunk.map(async (file) => {
          try {
            const items = await readWaitItems(file, nowMs);
            return { path: file.path, items };
          } catch (error) {
            if (isAbsentWaitError(error)) {
              diagnostics.publish({ stage: 'wait-scan', code: 'transcript_vanished' });
              return { path: file.path, items: [] as ActivityWaitItem[] };
            }
            diagnostics.publish({
              stage: 'wait-scan',
              code:
                error instanceof PierError
                  ? error.code
                  : error instanceof Error
                    ? error.name
                    : 'unknown',
            });
            return { path: file.path, items: [] as ActivityWaitItem[] };
          }
        }),
      );
      for (const { path, items } of itemsList) {
        if (items.length > 0) result[path] = items;
      }
    }
    return result;
  }

  return { clear, getStats, getMemoryStats, readWaitItems, readWaitItemsBatch };
}

const defaultClaudeWaitReader = createClaudeWaitReader();

export function clearClaudeWaitCache(): void {
  defaultClaudeWaitReader.clear();
}

export function getClaudeWaitCacheStats(): Readonly<ClaudeWaitCacheStats> {
  return defaultClaudeWaitReader.getStats();
}

export function getClaudeWaitCacheMemoryStats(): { entries: number; bytes: number } {
  return defaultClaudeWaitReader.getMemoryStats();
}

export function readWaitItems(
  file: ClaudeWaitFile,
  nowMs: number = Date.now(),
  options?: ReadWaitItemsOptions,
): Promise<ActivityWaitItem[]> {
  return defaultClaudeWaitReader.readWaitItems(file, nowMs, options);
}

/**
 * Batch wait-state reader sharing the worker's bounded `WAIT_CACHE_MAX` LRU cache.
 * Per-file absence or read failures are isolated so one vanished transcript
 * never fails a catalog listing.
 */
export function readWaitItemsBatch(
  files: readonly ClaudeWaitFile[],
  nowMs: number = Date.now(),
): Promise<Record<string, ActivityWaitItem[]>> {
  return defaultClaudeWaitReader.readWaitItemsBatch(files, nowMs);
}

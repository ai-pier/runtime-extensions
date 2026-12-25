import { createHash, type Hash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { open, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { LRUCache } from 'lru-cache';
import { PierError, type ActivityWaitItem } from '@ai-pier/core';
import { fingerprintOf, resumePrefixHash, type PrefixFingerprint } from './prefix-fingerprint.ts';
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
 * - Pure appends (same `dev`/`ino`, `size >= completeOffset`, matching SHA-256
 *   of the scanned prefix) scan only newly appended bytes in 2 MiB chunks. The
 *   digest covers exactly the bytes the scanner consumed, so a scan stays reusable
 *   even when the live session appended to the file in the meantime.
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
export const WAIT_CACHE_MAX = 4096;
const EMPTY_BUFFER = Buffer.alloc(0);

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
}

const cache = new LRUCache<string, WaitReaderEntry>({ max: WAIT_CACHE_MAX });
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
}

async function scanFileRange(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  scanner: ClaudeWaitScanner,
  strict: boolean,
  /** Hash of `[0, startOffset)`; extended with every byte committed into `scanner`. */
  prefixHash: Hash,
): Promise<ScanRangeResult> {
  const remaining = endOffset - startOffset;
  if (remaining <= 0) {
    return { completeOffset: startOffset, truncated: false, bytesRead: 0 };
  }
  const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = startOffset;
  let completeOffset = startOffset;
  let carry = EMPTY_BUFFER;
  let truncated = false;
  let partialSeen = false;
  let totalRead = 0;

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
    const carryLen = carry.length;
    const work = carryLen > 0 ? Buffer.concat([carry, slice]) : slice;
    let cursor = 0;

    while (cursor < work.length) {
      const nl = work.indexOf(0x0a, cursor);
      if (nl === -1) break;
      const outcome = processCompleteLine(work.subarray(cursor, nl), scanner, partialSeen, strict);
      partialSeen = outcome.partial;
      cursor = nl + 1;
      // In strict mode do not commit an unparseable trailing line into `completeOffset` so an
      // append after it re-evaluates and surfaces `source_unavailable` identically to full scan.
      if (!partialSeen) completeOffset = chunkStartOffset - carryLen + cursor;
    }

    // Committed lines are always a contiguous prefix of `work`.
    const committed = completeOffset - (chunkStartOffset - carryLen);
    if (committed > 0) prefixHash.update(work.subarray(0, committed));
    carry = cursor < work.length ? Buffer.from(work.subarray(cursor)) : EMPTY_BUFFER;
  }

  let trailingRow: ClaudeWaitRow | undefined;
  if (carry.length > 0) {
    const trimmed = trimAsciiSlice(carry);
    if (trimmed.length > 0) {
      if (strict && partialSeen) {
        throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
      }
      trailingRow = parseWaitRow(trimmed.toString('utf8')).row;
    }
  }

  return { completeOffset, trailingRow, truncated, bytesRead: totalRead };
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

export function clearClaudeWaitCache(): void {
  cache.clear();
  stats.hits = 0;
  stats.incrementalReads = 0;
  stats.fullReads = 0;
  stats.bytesRead = 0;
}

export function getClaudeWaitCacheStats(): Readonly<ClaudeWaitCacheStats> {
  return { ...stats };
}

/**
 * Scans running on behalf of the catalog, by path. At most one runs per file, so repeated catalog
 * refreshes never pile up full reads, and few run at once so they cannot starve other requests.
 */
const catalogScans = new Set<string>();
const queuedScans = new Map<string, QueuedScan>();
const CATALOG_SCAN_CONCURRENCY = 2;

interface QueuedScan {
  file: ClaudeWaitFile;
  promise: Promise<ActivityWaitItem[]>;
  start(): Promise<ActivityWaitItem[]>;
}

function pumpCatalogScans(): void {
  for (const [path, queued] of queuedScans) {
    if (catalogScans.size >= CATALOG_SCAN_CONCURRENCY) return;
    if (catalogScans.has(path)) continue;
    queuedScans.delete(path);
    const finished = () => {
      catalogScans.delete(path);
      pumpCatalogScans();
    };
    catalogScans.add(path);
    queued.start().then(finished, finished);
  }
}

/** Scan the file once a slot is free, sharing a scan that is still waiting for one. */
function queueCatalogScan(file: ClaudeWaitFile): Promise<ActivityWaitItem[]> {
  const waiting = queuedScans.get(file.path);
  if (waiting) {
    waiting.file = file;
    return waiting.promise;
  }
  let release!: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued: QueuedScan = {
    file,
    promise: slot.then(() => readWaitItems(queued.file)),
    start() {
      release();
      return queued.promise;
    },
  };
  queuedScans.set(file.path, queued);
  pumpCatalogScans();
  return queued.promise;
}

export interface CatalogWaitItems {
  items: ActivityWaitItem[];
  /** The scan did not finish in time; `items` is the last known state and a scan continues. */
  deferred: boolean;
}

/**
 * Catalog variant of `readWaitItems` that never waits past `deadline` (`performance.now()` clock).
 *
 * A cold scan reads whole transcripts, so a large profile can need minutes. Waiting for all of it
 * exceeds the catalog and worker timeouts, and restarting the worker discards every finished scan.
 * Past the deadline the scan keeps running in this worker, so later catalog reads pick it up.
 */
export async function readCatalogWaitItems(
  file: ClaudeWaitFile,
  deadline: number,
): Promise<CatalogWaitItems> {
  if (cache.get(file.path)?.lastRevision === file.revision)
    return { items: await readWaitItems(file), deferred: false };
  const remaining = deadline - performance.now();
  // Past the deadline, a scan already running for this file is enough progress: a live transcript
  // changes on every read and would otherwise always have another scan queued behind it.
  const scan = remaining <= 0 && catalogScans.has(file.path) ? undefined : queueCatalogScan(file);
  if (scan && remaining > 0) {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), remaining);
    });
    try {
      const items = await Promise.race([scan, expired]);
      if (items) return { items, deferred: false };
    } finally {
      clearTimeout(timer);
    }
  }
  // Nobody waits for this scan any more, so its failure has to be reported here.
  scan?.catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    diagnostics.publish({
      stage: 'wait-scan',
      code: code ?? 'unknown',
      sessionId: basename(file.path, '.jsonl'),
    });
  });
  const known = cache.get(file.path);
  const usable = known && known.dev === file.dev && known.ino === file.ino;
  return {
    items: usable ? activeClaudeWaitItems(known.entries, Date.now()) : [],
    deferred: true,
  };
}

export async function readWaitItems(
  file: ClaudeWaitFile,
  nowMs: number = Date.now(),
  options?: ReadWaitItemsOptions,
): Promise<ActivityWaitItem[]> {
  const strict = options?.strict === true;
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

      const resumed =
        cached !== undefined &&
        (!strict || cached.strict) &&
        cached.dev === info.dev &&
        cached.ino === info.ino &&
        cached.completeOffset > 0 &&
        size > cached.completeOffset &&
        info.size > cached.size
          ? await resumePrefixHash(handle, cached.prefix)
          : undefined;
      const canAppend = cached !== undefined && resumed !== undefined;

      const workingScanner = canAppend ? cached.scanner.clone() : createClaudeWaitScanner();
      const startOffset = canAppend ? cached.completeOffset : 0;
      const prefixHash = resumed ?? createHash('sha256');
      const scanned = await scanFileRange(
        handle,
        startOffset,
        size,
        workingScanner,
        strict,
        prefixHash,
      );

      stats.bytesRead += scanned.bytesRead;
      if (canAppend) stats.incrementalReads += 1;
      else stats.fullReads += 1;

      const entries = projectEntries(workingScanner, scanned.trailingRow);
      if (scanned.truncated) {
        cache.delete(file.path);
        return activeClaudeWaitItems(entries, nowMs);
      }

      // A write during the scan changes the file revision, so the next read verifies this prefix
      // and either extends it or, after a rewrite, falls back to a cold scan.
      cache.set(file.path, {
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        completeOffset: scanned.completeOffset,
        prefix: fingerprintOf(prefixHash, scanned.completeOffset),
        scanner: workingScanner,
        entries,
        strict,
        lastRevision: revision,
      });
      return activeClaudeWaitItems(entries, nowMs);
    } finally {
      await handle.close();
    }
  });
}

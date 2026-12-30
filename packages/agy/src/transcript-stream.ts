import type { FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { PierError } from '@ai-pier/core';
import type { PrefixFingerprint } from './prefix-fingerprint.ts';
import type { RawTranscriptRow } from './transcript.ts';

export const READ_CHUNK_BYTES = 2 * 1024 * 1024;
export const EMPTY_BUFFER = Buffer.alloc(0);

export interface LineParseSink {
  pendingBytes: Buffer;
  badLine: boolean;
  rows: RawTranscriptRow[];
  /** Optional streaming consumer invoked after each ingested chunk to bound peak heap. */
  onRows?: (rows: readonly RawTranscriptRow[]) => void;
}

export interface StreamReadResult {
  complete: boolean;
  endPos: number;
  checksum: number;
}

export function corruptHistory(): PierError {
  return new PierError('source_unavailable', 'Agy CLI 会话历史包含无法解析的记录。', 502);
}

/**
 * Decode one line. Returns `undefined` for invalid JSON (a torn flush), `null`
 * for valid JSON that is not a record object, and the row otherwise.
 */
export function parseTranscriptRecord(line: string): RawTranscriptRow | null | undefined {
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

function ingestCompleteLine(sink: LineParseSink, rawBuf: Buffer): void {
  const len =
    rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0d ? rawBuf.length - 1 : rawBuf.length;
  const lineBuf = len === rawBuf.length ? rawBuf : rawBuf.subarray(0, len);
  if (isAsciiBlank(lineBuf)) return;
  const line = lineBuf.toString('utf8');
  if (!line.trim()) return;
  if (sink.badLine) throw corruptHistory();
  const record = parseTranscriptRecord(line);
  if (record === undefined) {
    sink.badLine = true;
    return;
  }
  sink.badLine = false;
  if (record) sink.rows.push(record);
}

export function flushSinkRows(sink: LineParseSink): void {
  if (!sink.onRows || sink.rows.length === 0) return;
  const batch = sink.rows;
  sink.rows = [];
  sink.onRows(batch);
}

/**
 * Ingest a raw UTF-8 byte chunk by scanning for LF (`0x0a`). Because `0x0a`
 * never occurs inside multibyte UTF-8 sequences, buffering raw unterminated
 * bytes across chunks preserves split multibyte characters without assembling
 * whole-file strings.
 */
export function ingestBuffer(sink: LineParseSink, chunk: Buffer): void {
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
  flushSinkRows(sink);
}

/**
 * Evaluate any unterminated trailing bytes after the final chunk of a read.
 * Mirrors whole-file tolerance: a parse failure is tolerated only while it is
 * the final line; a complete JSON object without a trailing LF is accepted early.
 */
export function finishPendingLine(sink: LineParseSink): void {
  if (sink.pendingBytes.length === 0) {
    flushSinkRows(sink);
    return;
  }
  const tail = sink.pendingBytes.toString('utf8');
  if (tail.trim()) {
    if (sink.badLine) throw corruptHistory();
    const record = parseTranscriptRecord(stripCr(tail));
    if (record === undefined) {
      // The owner may still be flushing the final line or a split UTF-8 codepoint.
      sink.badLine = false;
      flushSinkRows(sink);
      return;
    }
    sink.pendingBytes = EMPTY_BUFFER;
    sink.badLine = false;
    if (record) sink.rows.push(record);
    flushSinkRows(sink);
    return;
  }
  sink.pendingBytes = EMPTY_BUFFER;
  flushSinkRows(sink);
}

/**
 * Stream `[start, endExclusive)` from an already-open `FileHandle` in bounded 2 MiB
 * chunks, folding every byte into a running hardware CRC32 checksum so the caller
 * updates its `PrefixFingerprint` without re-reading the newly appended range.
 */
export async function readHandleRangeIntoSink(
  handle: FileHandle,
  start: number,
  endExclusive: number,
  sink: LineParseSink,
  initialChecksum = 0,
): Promise<StreamReadResult> {
  const remaining = endExclusive - start;
  let checksum = initialChecksum >>> 0;
  if (remaining <= 0) return { complete: true, endPos: start, checksum };
  const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = start;
  while (pos < endExclusive) {
    const toRead = Math.min(chunkSize, endExclusive - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) {
      finishPendingLine(sink);
      return { complete: false, endPos: pos, checksum };
    }
    pos += bytesRead;
    const slice = readBuf.subarray(0, bytesRead);
    checksum = crc32(slice, checksum) >>> 0;
    ingestBuffer(sink, slice);
  }
  finishPendingLine(sink);
  return { complete: true, endPos: pos, checksum };
}

export function buildPrefixFingerprint(
  completeOffset: number,
  checksum: number,
): PrefixFingerprint {
  if (completeOffset <= 0) return { kind: 'empty', completeOffset: 0 };
  return { kind: 'crc32', completeOffset, checksum: checksum >>> 0 };
}

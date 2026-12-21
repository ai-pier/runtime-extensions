import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import split from 'split2';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { PierError } from '@ai-pier/core';
import { object } from './tool-step.ts';

const READ_CHUNK_BYTES = 2 * 1024 * 1024;
const TOKEN_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;

// JSONL frames end at LF (or CRLF). Node readline also splits at U+2028 and
// U+2029, both legal characters inside provider text, tool results and CLI deltas.
export function jsonLines(input: Readable) {
  return input.pipe(split(/\r?\n/));
}

export interface TranscriptRecord {
  entry: SessionStoreEntry;
  endByte: number;
  /** Byte offset right after the trailing LF when the record was newline-terminated. */
  lineEndOffset?: number;
}

function parseRecordLine(
  lineBuf: Buffer,
  offset: number,
  terminated: boolean,
  partialSeen: boolean,
): { record?: TranscriptRecord; partial: boolean } {
  const line = lineBuf.toString('utf8');
  const trimmedEnd = line.trimEnd();
  if (!trimmedEnd.trimStart()) return { partial: partialSeen };
  if (partialSeen) throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
  let row: Record<string, unknown>;
  try {
    row = object(JSON.parse(line));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A snapshot can end during an append or at the title reader's byte limit.
    return { partial: true };
  }
  if (typeof row.type !== 'string') return { partial: false };
  const trailingBytes =
    trimmedEnd.length === line.length ? 0 : Buffer.byteLength(line.slice(trimmedEnd.length));
  const endByte = offset + lineBuf.length - trailingBytes;
  return {
    partial: false,
    record: {
      entry: row as SessionStoreEntry,
      endByte,
      ...(terminated ? { lineEndOffset: offset + lineBuf.length + 1 } : {}),
    },
  };
}

/**
 * Stream-parses JSONL records directly over 2 MiB Buffers using Buffer.indexOf(0x0a),
 * avoiding per-chunk string concatenation on multi-megabyte tool-result lines and
 * supporting incremental reads starting from a verified byte offset.
 */
export async function* transcriptEntries(
  path: string,
  maxBytes?: number,
  startOffset = 0,
  initialChunkBytes?: number,
): AsyncGenerator<TranscriptRecord> {
  const handle = await open(path, 'r');
  let offset = startOffset;
  let readPosition = startOffset;
  let remaining = maxBytes === undefined ? undefined : Math.max(0, maxBytes);
  const maxChunkSize =
    remaining === undefined ? READ_CHUNK_BYTES : Math.max(1, Math.min(READ_CHUNK_BYTES, remaining));
  let currentChunkSize =
    initialChunkBytes === undefined
      ? maxChunkSize
      : Math.max(1, Math.min(maxChunkSize, initialChunkBytes));
  let buffer = Buffer.allocUnsafe(currentChunkSize);
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  let partial = false;
  try {
    while (remaining === undefined || remaining > 0) {
      if (buffer.length < currentChunkSize) buffer = Buffer.allocUnsafe(currentChunkSize);
      const toRead =
        remaining === undefined ? currentChunkSize : Math.min(currentChunkSize, remaining);
      const { bytesRead } = await handle.read(buffer, 0, toRead, readPosition);
      if (bytesRead === 0) break;
      readPosition += bytesRead;
      if (remaining !== undefined) remaining -= bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl === -1) break;
        const segment = chunk.subarray(pos, nl);
        let lineBuf: Buffer;
        if (pendingParts.length) {
          pendingParts.push(segment);
          lineBuf = Buffer.concat(pendingParts, pendingBytes + segment.length);
          pendingParts = [];
          pendingBytes = 0;
        } else {
          lineBuf = segment;
        }
        const parsed = parseRecordLine(lineBuf, offset, true, partial);
        partial = parsed.partial;
        offset += lineBuf.length + 1;
        pos = nl + 1;
        if (parsed.record) yield parsed.record;
      }
      if (pos < chunk.length) {
        const tail = Buffer.from(chunk.subarray(pos));
        pendingParts.push(tail);
        pendingBytes += tail.length;
      }
      if (currentChunkSize < maxChunkSize) {
        currentChunkSize = maxChunkSize;
      }
    }
    if (pendingParts.length) {
      const lineBuf =
        pendingParts.length === 1 ? pendingParts[0] : Buffer.concat(pendingParts, pendingBytes);
      const parsed = parseRecordLine(lineBuf, offset, false, partial);
      if (parsed.record) yield parsed.record;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Exact UTF-8 byte presence pre-check across a transcript file without JSON parsing.
 * Used to prove a fresh request UUID cannot already exist in a large uncached transcript.
 */
export async function fileContainsUtf8Token(path: string, token: string): Promise<boolean> {
  if (!token) return false;
  const needle = Buffer.from(token, 'utf8');
  const handle = await open(path, 'r');
  const buffer = Buffer.allocUnsafe(TOKEN_SCAN_CHUNK_BYTES + needle.length);
  let carry = 0;
  try {
    while (true) {
      const { bytesRead } = await handle.read(buffer, carry, TOKEN_SCAN_CHUNK_BYTES, null);
      if (bytesRead === 0) return false;
      const total = carry + bytesRead;
      if (buffer.subarray(0, total).indexOf(needle) !== -1) return true;
      carry = Math.min(needle.length - 1, total);
      if (carry > 0) buffer.copy(buffer, 0, total - carry, total);
    }
  } finally {
    await handle.close();
  }
}

export async function readFileSlice(path: string, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(path, 'r');
  const buffer = Buffer.allocUnsafe(length);
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

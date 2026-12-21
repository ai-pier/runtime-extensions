import type { FileHandle } from 'node:fs/promises';

export const ROLLOUT_READ_CHUNK_BYTES = 2 * 1024 * 1024;
export const ROLLOUT_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
export const ROLLOUT_REVERSE_INITIAL_BYTES = 256 * 1024;
export const ROLLOUT_FINGERPRINT_BYTES = 64;

const HEADER_PEEK_BYTES = 192;
const HEADER_RE =
  /^\{"(?:timestamp":"[^"]*",)?"type":"([a-z_]+)","payload":\{(?:"type":"([a-z_]+)"[,}])?/;

export interface RolloutFingerprint {
  /** Byte offset immediately after the last complete LF-terminated line covered. */
  completeOffset: number;
  /** Leading bytes at offset 0..head.length to detect header/in-place rewrites. */
  head: Buffer;
  /** Trailing bytes ending at completeOffset to verify pure append continuity. */
  tail: Buffer;
}

export async function readHandleSlice(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

export async function captureRolloutFingerprint(
  handle: FileHandle,
  completeOffset: number,
): Promise<RolloutFingerprint | undefined> {
  if (completeOffset <= 0) return undefined;
  const sampleLen = Math.min(ROLLOUT_FINGERPRINT_BYTES, completeOffset);
  const head = await readHandleSlice(handle, 0, sampleLen);
  if (head.length !== sampleLen) return undefined;
  const tail =
    completeOffset <= sampleLen
      ? head
      : await readHandleSlice(handle, completeOffset - sampleLen, sampleLen);
  if (tail.length !== sampleLen) return undefined;
  return { completeOffset, head, tail };
}

export async function verifyRolloutFingerprint(
  handle: FileHandle,
  fingerprint: RolloutFingerprint,
): Promise<boolean> {
  const { completeOffset, head, tail } = fingerprint;
  if (
    completeOffset <= 0 ||
    head.length === 0 ||
    tail.length === 0 ||
    head.length > completeOffset ||
    tail.length > completeOffset
  ) {
    return false;
  }
  const actualHead = await readHandleSlice(handle, 0, head.length);
  if (actualHead.length !== head.length || !actualHead.equals(head)) return false;
  if (completeOffset <= head.length && tail === head) return true;
  const actualTail = await readHandleSlice(handle, completeOffset - tail.length, tail.length);
  return actualTail.length === tail.length && actualTail.equals(tail);
}

function trimCarriageReturn(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 0x0d
    ? line.subarray(0, line.length - 1)
    : line;
}

/**
 * Streams complete LF-terminated lines from `[startOffset, endOffset)` over 2 MiB
 * Buffers via `Buffer.indexOf(0x0a)`. Unterminated trailing bytes are skipped so
 * partially flushed records are never parsed. Returning `false` from `onLine` stops
 * immediately and returns the offset right after that line's LF.
 */
export async function scanRolloutLines(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  onLine: (line: Buffer, nextOffset: number) => boolean | void,
): Promise<number> {
  if (endOffset <= startOffset) return startOffset;
  const chunkSize = Math.min(ROLLOUT_READ_CHUNK_BYTES, endOffset - startOffset);
  const buffer = Buffer.allocUnsafe(chunkSize);
  let readPosition = startOffset;
  let lineStartOffset = startOffset;
  let completeOffset = startOffset;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;

  while (readPosition < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - readPosition);
    const { bytesRead } = await handle.read(buffer, 0, toRead, readPosition);
    if (bytesRead === 0) break;
    readPosition += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl === -1) break;
      const segment = chunk.subarray(pos, nl);
      let rawLine: Buffer;
      if (pendingParts.length > 0) {
        pendingParts.push(segment);
        rawLine = Buffer.concat(pendingParts, pendingBytes + segment.length);
        pendingParts = [];
        pendingBytes = 0;
      } else {
        rawLine = segment;
      }
      const nextOffset = lineStartOffset + rawLine.length + 1;
      lineStartOffset = nextOffset;
      completeOffset = nextOffset;
      pos = nl + 1;
      if (onLine(trimCarriageReturn(rawLine), nextOffset) === false) {
        return completeOffset;
      }
    }
    if (pos < chunk.length) {
      const tail = Buffer.from(chunk.subarray(pos));
      pendingParts.push(tail);
      pendingBytes += tail.length;
    }
  }
  return completeOffset;
}

/**
 * Scans `[startOffset, endOffset)` in 4 MiB chunks for any ASCII/UTF-8 needle while
 * tracking the byte offset right after the final LF. Stops immediately upon a match.
 */
export async function scanRolloutForNeedles(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  needles: readonly Buffer[],
): Promise<{ found: boolean; lastNewlineOffset: number }> {
  let lastNewlineOffset = startOffset;
  if (endOffset <= startOffset || needles.length === 0) {
    return { found: false, lastNewlineOffset };
  }
  let maxNeedle = 1;
  for (const needle of needles) {
    if (needle.length > maxNeedle) maxNeedle = needle.length;
  }
  const chunkSize = Math.min(ROLLOUT_SCAN_CHUNK_BYTES, endOffset - startOffset);
  const buffer = Buffer.allocUnsafe(chunkSize + maxNeedle);
  let carry = 0;
  let readPosition = startOffset;

  while (readPosition < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - readPosition);
    const { bytesRead } = await handle.read(buffer, carry, toRead, readPosition);
    if (bytesRead === 0) break;
    const newlyRead = buffer.subarray(carry, carry + bytesRead);
    const lastNl = newlyRead.lastIndexOf(0x0a);
    if (lastNl !== -1) {
      lastNewlineOffset = readPosition + lastNl + 1;
    }
    const window = buffer.subarray(0, carry + bytesRead);
    for (const needle of needles) {
      if (window.indexOf(needle) !== -1) {
        return { found: true, lastNewlineOffset };
      }
    }
    readPosition += bytesRead;
    carry = Math.min(maxNeedle - 1, window.length);
    if (carry > 0) buffer.copy(buffer, 0, window.length - carry, window.length);
  }
  return { found: false, lastNewlineOffset };
}

/**
 * Walks complete LF-terminated lines backwards from `endOffset` down to `0` using
 * 256 KiB -> 2 MiB chunks, dropping any unterminated trailing EOF fragment.
 * Returning `false` from `onLine` stops scanning immediately.
 */
export async function scanRolloutLinesReverse(
  handle: FileHandle,
  endOffset: number,
  onLine: (line: Buffer) => boolean | void,
): Promise<{ lastNewlineOffset: number }> {
  if (endOffset <= 0) return { lastNewlineOffset: 0 };
  let cursor = endOffset;
  let chunkBytes = ROLLOUT_REVERSE_INITIAL_BYTES;
  let seenEofNewline = false;
  let lastNewlineOffset = 0;
  let hasPendingLine = false;
  let suffixParts: Buffer[] = [];
  let suffixBytes = 0;

  while (cursor > 0) {
    const offset = Math.max(0, cursor - chunkBytes);
    const slice = await readHandleSlice(handle, offset, cursor - offset);
    if (slice.length === 0) break;
    let chunk = slice;
    if (!seenEofNewline) {
      const eofNl = chunk.lastIndexOf(0x0a);
      if (eofNl === -1) {
        cursor = offset;
        chunkBytes = ROLLOUT_READ_CHUNK_BYTES;
        continue;
      }
      seenEofNewline = true;
      lastNewlineOffset = offset + eofNl + 1;
      chunk = chunk.subarray(0, eofNl + 1);
    }

    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl === -1) {
      if (offset === 0) {
        const fullLine =
          suffixParts.length > 0
            ? Buffer.concat([chunk, ...suffixParts.reverse()], chunk.length + suffixBytes)
            : chunk;
        onLine(trimCarriageReturn(fullLine));
        return { lastNewlineOffset };
      }
      suffixParts.push(Buffer.from(chunk));
      suffixBytes += chunk.length;
      hasPendingLine = true;
      cursor = offset;
      chunkBytes = ROLLOUT_READ_CHUNK_BYTES;
      continue;
    }

    if (hasPendingLine) {
      const lead = chunk.subarray(lastNl + 1);
      const fullLine =
        suffixParts.length > 0
          ? Buffer.concat([lead, ...suffixParts.reverse()], lead.length + suffixBytes)
          : lead;
      suffixParts = [];
      suffixBytes = 0;
      hasPendingLine = false;
      if (onLine(trimCarriageReturn(fullLine)) === false) return { lastNewlineOffset };
    }

    let lineEnd = lastNl;
    while (lineEnd > 0) {
      const prevNl = chunk.lastIndexOf(0x0a, lineEnd - 1);
      if (prevNl === -1) {
        if (offset === 0) {
          onLine(trimCarriageReturn(chunk.subarray(0, lineEnd)));
          return { lastNewlineOffset };
        }
        const prefix = Buffer.from(chunk.subarray(0, lineEnd));
        suffixParts = [prefix];
        suffixBytes = prefix.length;
        hasPendingLine = true;
        break;
      }
      if (onLine(trimCarriageReturn(chunk.subarray(prevNl + 1, lineEnd))) === false) {
        return { lastNewlineOffset };
      }
      lineEnd = prevNl;
    }

    if (lineEnd === 0) {
      if (offset === 0) {
        onLine(Buffer.alloc(0));
        return { lastNewlineOffset };
      }
      suffixParts = [];
      suffixBytes = 0;
      hasPendingLine = true;
    }

    cursor = offset;
    chunkBytes = ROLLOUT_READ_CHUNK_BYTES;
  }

  return { lastNewlineOffset };
}

function endsWithClosingBrace(line: Buffer): boolean {
  for (let i = line.length - 1; i >= 0; i--) {
    const byte = line[i];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) continue;
    return byte === 0x7d;
  }
  return false;
}

/**
 * O(1) prefix filter for standard Codex JSONL records whose top-level/payload types
 * cannot affect the caller's state machine (such as multi-megabyte `mcp_tool_call_end`,
 * `compacted`, or `reasoning` records). Any non-standard key order or torn line returns
 * `false` so the caller falls back to full `JSON.parse`.
 */
export function isIgnorableRolloutLine(
  line: Buffer,
  allowedEvents: ReadonlySet<string>,
  allowedResponseItems: ReadonlySet<string>,
): boolean {
  if (line.length < 2 || line[0] !== 0x7b || !endsWithClosingBrace(line)) return false;
  const prefix = line.subarray(0, Math.min(HEADER_PEEK_BYTES, line.length)).toString('utf8');
  const match = HEADER_RE.exec(prefix);
  if (!match) return false;
  const topType = match[1];
  const payloadType = match[2];
  if (topType === 'turn_context') return false;
  if (topType === 'event_msg') return payloadType !== undefined && !allowedEvents.has(payloadType);
  if (topType === 'response_item') {
    return payloadType !== undefined && !allowedResponseItems.has(payloadType);
  }
  return true;
}

import type { FileHandle } from 'node:fs/promises';

/** Structural mirror of `@ai-pier/core` `Message` fields for input projection (keeps shared `packages/*.ts` workspace-agnostic). */
export interface ProseMessageInput {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  at?: string;
  completedAt?: string;
  sourceMessageId?: string;
  phase?: 'commentary' | 'final_answer';
  turnId?: string;
  nativeType?: string;
  presentation?: unknown;
}

/** Structural mirror of `@ai-pier/core` `Message` prose output (guaranteed free of tool/card `presentation`). */
export interface ProseMessage extends Omit<ProseMessageInput, 'presentation'> {
  presentation?: undefined;
}

/** Structural mirror of `@ai-pier/core` `AdapterDetailReadOptions`. */
export interface InternalDetailReadOptions {
  toolBodies?: 'on-demand';
  recentTurns?: number;
  bypassCache?: boolean;
  proseOnly?: boolean;
}

export interface ProseTranscriptResult<T extends ProseMessageInput = ProseMessage> {
  messages: T[];
  truncated: boolean;
}

export interface ProseWindowOptions {
  recentTurns?: number;
  headBytes?: number;
  tailBytes?: number;
}

export interface IndexedProseMessage<T extends ProseMessageInput = ProseMessage> {
  offset: number;
  turnOrder: number;
  message: T;
}

export const PROSE_HEAD_BYTES = 512 * 1024;
export const PROSE_TAIL_BYTES = 4 * 1024 * 1024;
export const PROSE_HEAD_USER_LIMIT = 5;
export const PROSE_DEFAULT_RECENT_TURNS = 200;
export const PROSE_MAX_CHARS = 12_000;
export const PROSE_MAX_PARSEABLE_LINE_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const OVERSIZED_PRECHECK_BYTES = 256 * 1024;
const PREFIX_PEEK_BYTES = 512;

/** Clip UTF-16 text to `maxChars` without splitting a surrogate pair. */
export function safeClipUtf16(text: string, maxChars = PROSE_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const code = text.charCodeAt(maxChars - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars);
}

function trimCr(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, -1) : buf;
}

export interface ScanProseLinesOptions {
  skipFirstPartialLine: boolean;
  acceptTrailingPartial: boolean;
  mayContainProse: (prefix: string) => boolean;
}

/**
 * Streams bounded JSONL lines from `[startOffset, endOffset)` in fixed 256 KiB buffers.
 * Aligns tail reads to the first LF byte (`0x0a`), which never appears inside multibyte
 * UTF-8 sequences, and drops oversized non-prose lines above 256 KiB before assembling
 * full buffers so multi-megabyte tool results / base64 images never spike heap memory.
 */
export async function scanProseLines(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  options: ScanProseLinesOptions,
  onLine: (line: Buffer, lineOffset: number) => boolean | void,
): Promise<{ consumedEnd: number; firstLineOffset: number }> {
  if (endOffset <= startOffset) {
    return { consumedEnd: startOffset, firstLineOffset: startOffset };
  }
  const chunkSize = Math.min(READ_CHUNK_BYTES, endOffset - startOffset);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let readPos = startOffset;
  let skippingFirst = options.skipFirstPartialLine;
  let firstLineOffset = startOffset;
  let sawFirst = !skippingFirst;
  let lineStart = startOffset;
  let consumedEnd = startOffset;
  let parts: Buffer[] = [];
  let lineBytes = 0;
  let prefixBuf = Buffer.alloc(0);
  let dropping = false;

  const append = (seg: Buffer) => {
    if (dropping || !seg.length) return;
    if (prefixBuf.length < PREFIX_PEEK_BYTES) {
      const slice = seg.subarray(0, Math.min(PREFIX_PEEK_BYTES - prefixBuf.length, seg.length));
      prefixBuf = prefixBuf.length ? Buffer.concat([prefixBuf, slice]) : Buffer.from(slice);
    }
    lineBytes += seg.length;
    if (
      lineBytes > PROSE_MAX_PARSEABLE_LINE_BYTES ||
      (lineBytes > OVERSIZED_PRECHECK_BYTES && !options.mayContainProse(prefixBuf.toString('utf8')))
    ) {
      dropping = true;
      parts = [];
      return;
    }
    parts.push(Buffer.from(seg));
  };

  while (readPos < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - readPos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, readPos);
    if (bytesRead === 0) break;
    const chunkBase = readPos;
    readPos += bytesRead;
    const chunk = readBuf.subarray(0, bytesRead);
    let pos = 0;
    if (skippingFirst) {
      const nl = chunk.indexOf(0x0a, 0);
      if (nl === -1) continue;
      skippingFirst = false;
      pos = nl + 1;
      firstLineOffset = lineStart = consumedEnd = chunkBase + pos;
      sawFirst = true;
    }
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl === -1) break;
      const seg = chunk.subarray(pos, nl);
      const nextOffset = chunkBase + nl + 1;
      if (!dropping) {
        let full = Buffer.alloc(0);
        if (parts.length) {
          append(seg);
          if (!dropping) full = Buffer.concat(parts, lineBytes);
        } else if (seg.length <= PROSE_MAX_PARSEABLE_LINE_BYTES) {
          full = seg;
        }
        const trimmed = trimCr(full);
        if (trimmed.length && onLine(trimmed, lineStart) === false) {
          return { consumedEnd: nextOffset, firstLineOffset };
        }
      }
      consumedEnd = lineStart = nextOffset;
      parts = [];
      lineBytes = 0;
      prefixBuf = Buffer.alloc(0);
      dropping = false;
      pos = nl + 1;
    }
    if (pos < chunk.length) append(chunk.subarray(pos));
  }

  if (options.acceptTrailingPartial && !skippingFirst && !dropping && parts.length) {
    const trimmed = trimCr(parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes));
    if (trimmed.length) onLine(trimmed, lineStart);
    consumedEnd = readPos;
  }
  return { consumedEnd, firstLineOffset: sawFirst ? firstLineOffset : readPos };
}

export function normalizeRecentTurns(recentTurns?: number): number {
  return Math.max(1, Math.trunc(recentTurns ?? PROSE_DEFAULT_RECENT_TURNS));
}

export function windowProseEntries<T extends ProseMessageInput = ProseMessage>(
  entries: readonly IndexedProseMessage<T>[],
  recentTurns: number,
  preserveHeadUsers: boolean,
): { kept: IndexedProseMessage<T>[]; truncated: boolean } {
  if (!entries.length) return { kept: [], truncated: false };
  const turns = [...new Set(entries.map((entry) => entry.turnOrder))];
  if (turns.length <= recentTurns) return { kept: [...entries], truncated: false };
  const keepTurns = new Set(turns.slice(-recentTurns));
  const kept: IndexedProseMessage<T>[] = [];
  const keptIds = new Set<string>();
  let headUsers = 0;
  for (const entry of entries) {
    const inTail = keepTurns.has(entry.turnOrder);
    const inHead =
      preserveHeadUsers && entry.message.role === 'user' && headUsers < PROSE_HEAD_USER_LIMIT;
    if (!inTail && !inHead) continue;
    if (inHead) headUsers += 1;
    if (keptIds.has(entry.message.id)) continue;
    keptIds.add(entry.message.id);
    kept.push(entry);
  }
  return { kept, truncated: true };
}

export function mergeHeadAndTailProse(
  headEntries: readonly IndexedProseMessage[],
  tailEntries: readonly IndexedProseMessage[],
  recentTurns: number,
  skippedMiddleBytes: boolean,
): ProseTranscriptResult {
  const { kept: tailKept, truncated: tailTruncated } = windowProseEntries(
    tailEntries,
    recentTurns,
    false,
  );
  const merged: IndexedProseMessage[] = [];
  const seenIds = new Set<string>();
  const seenOffsets = new Set<number>();
  for (const entry of [...headEntries, ...tailKept]) {
    if (seenOffsets.has(entry.offset) || seenIds.has(entry.message.id)) continue;
    seenOffsets.add(entry.offset);
    seenIds.add(entry.message.id);
    merged.push(entry);
  }
  merged.sort((a, b) => a.offset - b.offset);
  return {
    messages: merged.map((entry) => entry.message),
    truncated: tailTruncated || skippedMiddleBytes,
  };
}

/** Project visible user/assistant prose from an already-hot cached message list without mutating caches. */
export function projectCachedProseMessages(
  messages: readonly ProseMessageInput[],
  recentTurns?: number,
): ProseTranscriptResult {
  const entries: IndexedProseMessage[] = [];
  let turnOrder = 0;
  let lastTurnId: string | undefined;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if ((msg.role !== 'user' && msg.role !== 'assistant') || msg.presentation || !msg.text) {
      continue;
    }
    const key = msg.turnId ?? `msg-${i}`;
    if (key !== lastTurnId) {
      turnOrder += 1;
      lastTurnId = key;
    }
    const text = safeClipUtf16(msg.text, PROSE_MAX_CHARS);
    const { presentation: _ignored, ...rest } = msg;
    entries.push({ offset: i, turnOrder, message: { ...rest, text } });
  }
  const { kept, truncated } = windowProseEntries(entries, normalizeRecentTurns(recentTurns), true);
  return { messages: kept.map((entry) => entry.message), truncated };
}

export interface BoundedProseDriver {
  acceptTrailingPartial: boolean;
  mayContainProse: (prefix: string, userOnly: boolean) => boolean;
  createScanner: (
    userOnly: boolean,
  ) => (line: Buffer, offset: number, out: IndexedProseMessage[]) => void;
}

async function isTailAlignedToLineStart(handle: FileHandle, tailStart: number): Promise<boolean> {
  if (tailStart <= 0) return true;
  const probe = Buffer.allocUnsafe(1);
  const { bytesRead } = await handle.read(probe, 0, 1, tailStart - 1);
  return bytesRead === 1 && probe[0] === 0x0a;
}

/**
 * Shared Head (512 KiB, first 5 user prompts) + Tail (4 MiB, LF-aligned) streaming driver.
 * Small files (`<= headBytes + tailBytes`) are scanned in one streaming pass without caching.
 */
export async function readBoundedProseHandle(
  handle: FileHandle,
  size: number,
  options: ProseWindowOptions,
  driver: BoundedProseDriver,
): Promise<ProseTranscriptResult> {
  const recentTurns = normalizeRecentTurns(options.recentTurns);
  const headBytes = options.headBytes ?? PROSE_HEAD_BYTES;
  const tailBytes = options.tailBytes ?? PROSE_TAIL_BYTES;

  if (size <= headBytes + tailBytes) {
    const entries: IndexedProseMessage[] = [];
    const onLine = driver.createScanner(false);
    await scanProseLines(
      handle,
      0,
      size,
      {
        skipFirstPartialLine: false,
        acceptTrailingPartial: driver.acceptTrailingPartial,
        mayContainProse: (prefix) => driver.mayContainProse(prefix, false),
      },
      (line, offset) => {
        onLine(line, offset, entries);
      },
    );
    const { kept, truncated } = windowProseEntries(entries, recentTurns, true);
    return { messages: kept.map((entry) => entry.message), truncated };
  }

  const headEntries: IndexedProseMessage[] = [];
  const onHead = driver.createScanner(true);
  const headScan = await scanProseLines(
    handle,
    0,
    headBytes,
    {
      skipFirstPartialLine: false,
      acceptTrailingPartial: false,
      mayContainProse: (prefix) => driver.mayContainProse(prefix, true),
    },
    (line, offset) => {
      onHead(line, offset, headEntries);
      return headEntries.length < PROSE_HEAD_USER_LIMIT;
    },
  );
  if (headEntries.length > PROSE_HEAD_USER_LIMIT) headEntries.length = PROSE_HEAD_USER_LIMIT;

  const tailStart = Math.max(0, size - tailBytes);
  const alignedToLineStart = await isTailAlignedToLineStart(handle, tailStart);
  const tailEntries: IndexedProseMessage[] = [];
  const onTail = driver.createScanner(false);
  const tailScan = await scanProseLines(
    handle,
    tailStart,
    size,
    {
      skipFirstPartialLine: !alignedToLineStart,
      acceptTrailingPartial: driver.acceptTrailingPartial,
      mayContainProse: (prefix) => driver.mayContainProse(prefix, false),
    },
    (line, offset) => {
      onTail(line, offset, tailEntries);
    },
  );
  return mergeHeadAndTailProse(
    headEntries,
    tailEntries,
    recentTurns,
    tailScan.firstLineOffset > headScan.consumedEnd,
  );
}

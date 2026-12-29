import { constants, zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;

export interface ZstdFrameRange {
  readonly start: number;
  readonly end: number;
  readonly skippable?: boolean;
}

export interface ZstdFrameScan {
  readonly frames: ZstdFrameRange[];
  readonly tornStart?: number;
}

/**
 * Scan concatenated Zstandard frames (matching upstream deepseek-harness JSONL persistence).
 * Structurally invalid magic/header/block bits throw; EOF inside the final frame returns `tornStart`.
 */
export function scanZstdFrames(buffer: Buffer): ZstdFrameScan {
  const frames: ZstdFrameRange[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const payloadSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + payloadSize;
      if (end > buffer.length) return { frames, tornStart: start };
      frames.push({ start, end, skippable: true });
      offset = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Corrupt Zstandard stream: invalid frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`Corrupt Zstandard stream: reserved header bit at byte ${offset - 1}`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`Corrupt Zstandard stream: reserved block type at byte ${offset - 3}`);
      }
      // RLE block (type 1) stores a single repeated byte; raw (0) and compressed (2) store blockSize bytes.
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }

    frames.push({ start, end: offset });
  }

  return { frames };
}

/**
 * Decompress a concatenated multi-frame Zstandard JSONL log.
 * Complete frames are validated and decoded in order; an incomplete trailing frame
 * is best-effort flushed so already-complete prefix lines survive a crash mid-write.
 */
export function decompressMultiFrameZstd(buffer: Buffer, maxOutputBytes: number): string {
  const scan = scanZstdFrames(buffer);
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for (const frame of scan.frames) {
    if (frame.skippable) continue;
    const remaining = maxOutputBytes - totalBytes;
    if (remaining <= 0) break;
    const decoded = zstdDecompressSync(buffer.subarray(frame.start, frame.end), {
      maxOutputLength: remaining,
    });
    chunks.push(decoded);
    totalBytes += decoded.length;
  }

  if (scan.tornStart !== undefined && totalBytes < maxOutputBytes) {
    const tail = buffer.subarray(scan.tornStart);
    if (tail.length >= 4 && tail.readUInt32LE(0) === ZSTD_MAGIC) {
      try {
        const partial = zstdDecompressSync(tail, {
          finishFlush: constants.ZSTD_e_flush,
          maxOutputLength: maxOutputBytes - totalBytes,
        });
        if (partial.length > 0) {
          chunks.push(partial);
          totalBytes += partial.length;
        }
      } catch (error) {
        // An unrecoverable torn tail leaves all prior complete frames intact.
        process.emitWarning(`Ignored torn trailing Zstandard frame: ${String(error)}`, {
          code: 'DSH_STORAGE',
        });
      }
    }
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

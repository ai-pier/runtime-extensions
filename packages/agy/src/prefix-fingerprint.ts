import type { FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const CRC_CHUNK_BYTES = 1024 * 1024;

export type PrefixFingerprint =
  | { kind: 'empty'; completeOffset: 0 }
  | { kind: 'crc32'; completeOffset: number; checksum: number };

/**
 * Compute hardware-accelerated CRC32 over every byte in `[startOffset, endOffset)`
 * using double-buffered 1 MiB chunks so libuv disk reads overlap with SIMD CRC32.
 */
async function crc32Range(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  initialChecksum = 0,
): Promise<number | undefined> {
  const total = endOffset - startOffset;
  if (total <= 0) return initialChecksum >>> 0;
  const chunkSize = Math.min(CRC_CHUNK_BYTES, total);
  let activeBuf = Buffer.allocUnsafe(chunkSize);
  let nextBuf = total > chunkSize ? Buffer.allocUnsafe(chunkSize) : undefined;

  let checksum = initialChecksum >>> 0;
  let pos = startOffset;
  let pendingRead = handle.read(activeBuf, 0, Math.min(chunkSize, endOffset - pos), pos);

  while (pos < endOffset) {
    const { bytesRead } = await pendingRead;
    if (bytesRead === 0) return undefined;
    const processedBuf = activeBuf;
    pos += bytesRead;

    if (pos < endOffset && nextBuf) {
      const toRead = Math.min(chunkSize, endOffset - pos);
      pendingRead = handle.read(nextBuf, 0, toRead, pos);
      checksum = crc32(processedBuf.subarray(0, bytesRead), checksum);
      // Swap buffers for the next iteration.
      const swap = activeBuf;
      activeBuf = nextBuf;
      nextBuf = swap;
    } else {
      checksum = crc32(processedBuf.subarray(0, bytesRead), checksum);
    }
  }
  return checksum >>> 0;
}

/**
 * Capture a full-byte hardware-accelerated CRC32 checksum over `[0, completeOffset)`.
 * Every byte of the prefix is covered (zero sampling gaps), so any single-byte in-place
 * rewrite before an append forces a cold rebuild. When a verified `previous` fingerprint
 * is supplied, only the newly appended `[previous.completeOffset, completeOffset)` bytes
 * are folded into the running CRC32.
 */
export async function capturePrefixFingerprint(
  handle: FileHandle,
  completeOffset: number,
  previous?: PrefixFingerprint,
): Promise<PrefixFingerprint | undefined> {
  if (completeOffset <= 0) {
    return { kind: 'empty', completeOffset: 0 };
  }
  if (previous && previous.kind === 'crc32' && previous.completeOffset <= completeOffset) {
    if (previous.completeOffset === completeOffset) return previous;
    const checksum = await crc32Range(
      handle,
      previous.completeOffset,
      completeOffset,
      previous.checksum,
    );
    return checksum !== undefined ? { kind: 'crc32', completeOffset, checksum } : undefined;
  }
  const checksum = await crc32Range(handle, 0, completeOffset, 0);
  return checksum !== undefined ? { kind: 'crc32', completeOffset, checksum } : undefined;
}

export async function verifyPrefixFingerprint(
  handle: FileHandle,
  fingerprint: PrefixFingerprint,
): Promise<boolean> {
  if (fingerprint.kind === 'empty') return true;
  const checksum = await crc32Range(handle, 0, fingerprint.completeOffset, 0);
  return checksum !== undefined && checksum === fingerprint.checksum;
}

import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

const HASH_CHUNK_BYTES = 2 * 1024 * 1024;
/** Files up to 256 KB are hashed in full; larger append-only files use O(1) multi-window sampling. */
const FULL_HASH_THRESHOLD_BYTES = 256 * 1024;
const SAMPLE_WINDOW_BYTES = 4096;

export type PrefixFingerprint =
  | { kind: 'empty'; completeOffset: 0 }
  | { kind: 'sha256'; completeOffset: number; digest: Buffer }
  | { kind: 'sampled-sha256'; completeOffset: number; digest: Buffer };

async function hashPrefixRange(
  handle: FileHandle,
  completeOffset: number,
): Promise<Buffer | undefined> {
  const hash = createHash('sha256');
  const chunkSize = Math.min(HASH_CHUNK_BYTES, completeOffset);
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let pos = 0;
  while (pos < completeOffset) {
    const toRead = Math.min(chunkSize, completeOffset - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) return undefined;
    hash.update(readBuf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest();
}

async function hashSampledPrefix(
  handle: FileHandle,
  completeOffset: number,
): Promise<Buffer | undefined> {
  const maxStart = Math.max(0, completeOffset - SAMPLE_WINDOW_BYTES);
  const offsets = [
    0,
    Math.min(maxStart, Math.floor(completeOffset * 0.25)),
    Math.min(maxStart, Math.floor(completeOffset * 0.5)),
    Math.min(maxStart, Math.floor(completeOffset * 0.75)),
    maxStart,
  ];
  const hash = createHash('sha256');
  const readBuf = Buffer.allocUnsafe(SAMPLE_WINDOW_BYTES);
  for (const offset of offsets) {
    const toRead = Math.min(SAMPLE_WINDOW_BYTES, completeOffset - offset);
    if (toRead <= 0) continue;
    const { bytesRead } = await handle.read(readBuf, 0, toRead, offset);
    if (bytesRead < toRead) return undefined;
    hash.update(readBuf.subarray(0, bytesRead));
  }
  return hash.digest();
}

/**
 * Capture a prefix fingerprint of `[0, completeOffset)` so in-place rewrites
 * before an append force a cold rescan without re-reading multi-megabyte files.
 */
export async function capturePrefixFingerprint(
  handle: FileHandle,
  completeOffset: number,
): Promise<PrefixFingerprint | undefined> {
  if (completeOffset <= 0) {
    return { kind: 'empty', completeOffset: 0 };
  }
  if (completeOffset <= FULL_HASH_THRESHOLD_BYTES) {
    const digest = await hashPrefixRange(handle, completeOffset);
    return digest ? { kind: 'sha256', completeOffset, digest } : undefined;
  }
  const digest = await hashSampledPrefix(handle, completeOffset);
  return digest ? { kind: 'sampled-sha256', completeOffset, digest } : undefined;
}

export async function verifyPrefixFingerprint(
  handle: FileHandle,
  fingerprint: PrefixFingerprint,
): Promise<boolean> {
  if (fingerprint.kind === 'empty') return true;
  const digest =
    fingerprint.kind === 'sampled-sha256'
      ? await hashSampledPrefix(handle, fingerprint.completeOffset)
      : await hashPrefixRange(handle, fingerprint.completeOffset);
  return Boolean(digest && digest.equals(fingerprint.digest));
}

import { createHash, type Hash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

const HASH_CHUNK_BYTES = 2 * 1024 * 1024;

export type PrefixFingerprint =
  | { kind: 'empty'; completeOffset: 0 }
  | { kind: 'sha256'; completeOffset: number; digest: Buffer };

async function hashPrefixRange(
  handle: FileHandle,
  completeOffset: number,
): Promise<Hash | undefined> {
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
  return hash;
}

/**
 * Capture a cryptographic SHA-256 digest of `[0, completeOffset)` so any in-place
 * rewrite before an append — regardless of file size — forces a cold rescan.
 */
export async function capturePrefixFingerprint(
  handle: FileHandle,
  completeOffset: number,
): Promise<PrefixFingerprint | undefined> {
  if (completeOffset <= 0) {
    return { kind: 'empty', completeOffset: 0 };
  }
  const hash = await hashPrefixRange(handle, completeOffset);
  return hash && fingerprintOf(hash, completeOffset);
}

/** Fingerprint of `[0, completeOffset)` from a hash already fed exactly those bytes. */
export function fingerprintOf(hash: Hash, completeOffset: number): PrefixFingerprint {
  return completeOffset <= 0
    ? { kind: 'empty', completeOffset: 0 }
    : { kind: 'sha256', completeOffset, digest: hash.copy().digest() };
}

/** Verify the prefix and return its hash state, so an append can extend it without a second read. */
export async function resumePrefixHash(
  handle: FileHandle,
  fingerprint: PrefixFingerprint,
): Promise<Hash | undefined> {
  if (fingerprint.kind === 'empty') return createHash('sha256');
  const hash = await hashPrefixRange(handle, fingerprint.completeOffset);
  return hash?.copy().digest().equals(fingerprint.digest) ? hash : undefined;
}

export async function verifyPrefixFingerprint(
  handle: FileHandle,
  fingerprint: PrefixFingerprint,
): Promise<boolean> {
  return (await resumePrefixHash(handle, fingerprint)) !== undefined;
}

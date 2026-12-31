import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

const HEAD_PREFIX_BYTES = 64;
const SMALL_FILE_FULL_HASH_BYTES = 64 * 1024;
const SAMPLE_HEAD_BYTES = 4 * 1024;
const SAMPLE_MID_BYTES = 4 * 1024;
const SAMPLE_TAIL_BYTES = 8 * 1024;

const EMPTY_BUFFER = Buffer.alloc(0);
const EMPTY_CONTENT_HASH = createHash('sha256').digest('hex');

export interface FileContentSignature {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  /** Up to 64 leading bytes for prefix-integrity (append vs rewrite) verification. */
  headBytes: Buffer;
  /** Bounded SHA-256 over file size and head/mid/tail sections (or full file when <= 64 KiB). */
  contentHash: string;
}

export type FileChangeKind = 'unchanged' | 'created' | 'append' | 'rewrite' | 'transient-empty';

export interface FileProbeResult {
  exists: boolean;
  signature?: FileContentSignature;
  kind: FileChangeKind;
}

function readSyncSlice(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return EMPTY_BUFFER;
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const bytesRead = readSync(fd, buf, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

async function readAsyncSlice(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return EMPTY_BUFFER;
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buf, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function computeContentDigest(
  size: number,
  head: Buffer,
  mid?: Buffer,
  tail?: Buffer,
): { headBytes: Buffer; contentHash: string } {
  const headBytes = Buffer.from(head.subarray(0, Math.min(HEAD_PREFIX_BYTES, head.length)));
  const hash = createHash('sha256');
  hash.update(String(size));
  hash.update('\0');
  hash.update(head);
  if (mid && mid.length > 0) {
    hash.update('\0');
    hash.update(mid);
  }
  if (tail && tail.length > 0) {
    hash.update('\0');
    hash.update(tail);
  }
  return { headBytes, contentHash: hash.digest('hex') };
}

function signatureFromSyncFd(fd: number, info: BigIntStats): FileContentSignature {
  const bytes = Number(info.size);
  if (bytes <= 0) {
    return {
      dev: info.dev,
      ino: info.ino,
      size: 0n,
      mtimeNs: info.mtimeNs,
      headBytes: EMPTY_BUFFER,
      contentHash: EMPTY_CONTENT_HASH,
    };
  }
  if (bytes <= SMALL_FILE_FULL_HASH_BYTES) {
    const full = readSyncSlice(fd, 0, bytes);
    const { headBytes, contentHash } = computeContentDigest(bytes, full);
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
      headBytes,
      contentHash,
    };
  }
  const head = readSyncSlice(fd, 0, SAMPLE_HEAD_BYTES);
  const midOffset = Math.max(SAMPLE_HEAD_BYTES, Math.floor((bytes - SAMPLE_MID_BYTES) / 2));
  const mid = readSyncSlice(fd, midOffset, SAMPLE_MID_BYTES);
  const tailOffset = Math.max(0, bytes - SAMPLE_TAIL_BYTES);
  const tail = readSyncSlice(fd, tailOffset, bytes - tailOffset);
  const { headBytes, contentHash } = computeContentDigest(bytes, head, mid, tail);
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    headBytes,
    contentHash,
  };
}

/**
 * Classify a file change between `prev` and `next` signatures:
 * - `unchanged`: identical stat OR identical size + bounded section content hash (blocks stat/utimes/self-read jitter)
 * - `transient-empty`: previously non-empty file dropped to 0 bytes (atomic rewrite / WAL checkpoint window)
 * - `append`: same `(dev, ino)`, strictly grown size, and intact leading prefix bytes
 * - `rewrite`: shrunk size, inode replacement, or prefix/in-place mutation
 */
export function classifyFileChange(
  prev: FileContentSignature | undefined,
  next: FileContentSignature,
): FileChangeKind {
  if (!prev) return 'created';
  if (
    prev.dev === next.dev &&
    prev.ino === next.ino &&
    prev.size === next.size &&
    prev.mtimeNs === next.mtimeNs
  ) {
    return 'unchanged';
  }
  if (next.size === 0n) {
    return prev.size > 0n ? 'transient-empty' : 'unchanged';
  }
  if (next.size === prev.size && next.contentHash === prev.contentHash) {
    return 'unchanged';
  }
  if (
    next.dev === prev.dev &&
    next.ino === prev.ino &&
    next.size > prev.size &&
    (prev.headBytes.length === 0 ||
      (next.headBytes.length >= prev.headBytes.length &&
        next.headBytes.subarray(0, prev.headBytes.length).equals(prev.headBytes)))
  ) {
    return 'append';
  }
  return 'rewrite';
}

function isIgnorableFsCode(code: string | undefined): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM';
}

/**
 * Probe a watched file synchronously with zero reads on unchanged stat fast path
 * and bounded <=16 KiB single-fd sampling whenever stat metadata advanced.
 */
export function probeFileContentSignature(
  filePath: string,
  prev?: FileContentSignature,
): FileProbeResult {
  let st: BigIntStats | undefined;
  try {
    st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (isIgnorableFsCode((error as NodeJS.ErrnoException).code)) {
      return { exists: false, kind: prev ? 'rewrite' : 'created' };
    }
    throw error;
  }
  if (!st || !st.isFile()) {
    return { exists: false, kind: prev ? 'rewrite' : 'created' };
  }
  if (
    prev &&
    prev.dev === st.dev &&
    prev.ino === st.ino &&
    prev.size === st.size &&
    prev.mtimeNs === st.mtimeNs
  ) {
    return { exists: true, signature: prev, kind: 'unchanged' };
  }

  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY);
  } catch (error) {
    if (isIgnorableFsCode((error as NodeJS.ErrnoException).code)) {
      return { exists: false, kind: prev ? 'rewrite' : 'created' };
    }
    throw error;
  }
  try {
    const fstat = fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) {
      return { exists: false, kind: prev ? 'rewrite' : 'created' };
    }
    const next = signatureFromSyncFd(fd, fstat);
    return {
      exists: true,
      signature: next,
      kind: classifyFileChange(prev, next),
    };
  } finally {
    closeSync(fd);
  }
}

/** Async baseline fingerprint seeder used during initial watcher startup. */
export async function seedFileContentSignature(
  filePath: string,
): Promise<FileContentSignature | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (isIgnorableFsCode((error as NodeJS.ErrnoException).code)) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) return undefined;
    const bytes = Number(info.size);
    if (bytes <= 0) {
      return {
        dev: info.dev,
        ino: info.ino,
        size: 0n,
        mtimeNs: info.mtimeNs,
        headBytes: EMPTY_BUFFER,
        contentHash: EMPTY_CONTENT_HASH,
      };
    }
    if (bytes <= SMALL_FILE_FULL_HASH_BYTES) {
      const full = await readAsyncSlice(handle, 0, bytes);
      const { headBytes, contentHash } = computeContentDigest(bytes, full);
      return {
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeNs: info.mtimeNs,
        headBytes,
        contentHash,
      };
    }
    const head = await readAsyncSlice(handle, 0, SAMPLE_HEAD_BYTES);
    const midOffset = Math.max(SAMPLE_HEAD_BYTES, Math.floor((bytes - SAMPLE_MID_BYTES) / 2));
    const mid = await readAsyncSlice(handle, midOffset, SAMPLE_MID_BYTES);
    const tailOffset = Math.max(0, bytes - SAMPLE_TAIL_BYTES);
    const tail = await readAsyncSlice(handle, tailOffset, bytes - tailOffset);
    const { headBytes, contentHash } = computeContentDigest(bytes, head, mid, tail);
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
      headBytes,
      contentHash,
    };
  } finally {
    await handle.close();
  }
}

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type Dirent,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_UNDELIVERED_SCAN = 64;
const MAX_MESSAGE_JSON_BYTES = 2 * 1024 * 1024;
const MESSAGE_CACHE_MAX = 512;
const MESSAGE_CACHE_TTL_MS = 15 * 60_000;

const BENIGN_FS_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);

interface CachedSenderClassification {
  revision: string;
  isUser: boolean;
}

const messageSenderCache = new LRUCache<string, CachedSenderClassification>({
  max: MESSAGE_CACHE_MAX,
  ttl: MESSAGE_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

export interface UndeliveredInboxReadOptions {
  onError?: (stage: string, error: unknown) => void;
}

export function clearUndeliveredInboxCache(): void {
  messageSenderCache.clear();
}

function fsErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function reportUnexpectedFsError(
  error: unknown,
  onError?: (stage: string, error: unknown) => void,
): void {
  const code = fsErrorCode(error);
  if (code && BENIGN_FS_ERROR_CODES.has(code)) return;
  onError?.('undelivered-inbox', error);
}

/**
 * Verify that every path segment beneath `baseDir` is a real directory with no symlinks.
 */
function verifyRealDirSegments(
  baseDir: string,
  segments: readonly string[],
  onError?: (stage: string, error: unknown) => void,
): string | undefined {
  let current = baseDir;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    } catch (error) {
      reportUnexpectedFsError(error, onError);
      return undefined;
    }
  }
  return current;
}

function readBoundedUtf8(fd: number, maxBytes: number): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(8192, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.length, remaining);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) return undefined;
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  if (total === 0) return '';
  return Buffer.concat(chunks, total).toString('utf8');
}

function readRegularMessageJson(
  filePath: string,
  expectedDev: bigint,
  expectedIno: bigint,
  reverifyParents: () => boolean,
  onError?: (stage: string, error: unknown) => void,
): string | undefined {
  const noFollow = constants.O_NOFOLLOW;
  if (process.platform !== 'win32' && typeof noFollow !== 'number') {
    return undefined;
  }
  const flags = typeof noFollow === 'number' ? constants.O_RDONLY | noFollow : constants.O_RDONLY;
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    reportUnexpectedFsError(error, onError);
    return undefined;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) return undefined;
    if (!reverifyParents()) return undefined;
    if (info.dev !== expectedDev || info.ino !== expectedIno) return undefined;
    if (info.size <= 0n || info.size > BigInt(MAX_MESSAGE_JSON_BYTES)) return undefined;
    return readBoundedUtf8(fd, MAX_MESSAGE_JSON_BYTES);
  } catch (error) {
    reportUnexpectedFsError(error, onError);
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch (closeError) {
      reportUnexpectedFsError(closeError, onError);
    }
  }
}

/**
 * Inspect only the native message's `sender` metadata without retaining or logging body text.
 * Returns `undefined` when JSON is incomplete/unparseable so transient writes are not cached.
 */
function parseNativeInboxSenderIsUser(rawJson: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return (parsed as { sender?: unknown }).sender === 'user';
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Strictly read-only probe of Antigravity's native unconsumed inbox:
 * `<profile>/brain/<nativeId>/.system_generated/messages/undelivered/<msgId>` (0-byte sentinel)
 * paired with `<profile>/brain/<nativeId>/.system_generated/messages/<msgId>.json`.
 *
 * Returns `true` only when at least one unconsumed native inbox item has `sender === "user"`,
 * ignoring low-priority system notices, task completion receipts, and inter-agent messages.
 * All directory segments and files are symlink-checked and bounded for cross-platform safety.
 */
export function hasNativeUndeliveredUserMessages(
  profile: string,
  nativeId: string,
  options?: UndeliveredInboxReadOptions,
): boolean {
  if (!SAFE_ID_PATTERN.test(nativeId) || basename(nativeId) !== nativeId) return false;
  const profileRoot = resolve(profile);
  const messagesSegments = ['brain', nativeId, '.system_generated', 'messages'] as const;
  const messagesDir = verifyRealDirSegments(profileRoot, messagesSegments, options?.onError);
  if (!messagesDir) return false;
  const undeliveredDir = verifyRealDirSegments(messagesDir, ['undelivered'], options?.onError);
  if (!undeliveredDir) return false;

  let entries: Dirent[];
  try {
    entries = readdirSync(undeliveredDir, { withFileTypes: true });
  } catch (error) {
    reportUnexpectedFsError(error, options?.onError);
    return false;
  }
  if (!entries.length) return false;

  const reverifyParents = () =>
    verifyRealDirSegments(profileRoot, messagesSegments, options?.onError) === messagesDir;

  let scanned = 0;
  for (const entry of entries) {
    if (scanned >= MAX_UNDELIVERED_SCAN) break;
    if (entry.isSymbolicLink() || entry.isDirectory()) continue;
    if (!SAFE_ID_PATTERN.test(entry.name)) continue;
    if (!entry.isFile()) {
      try {
        const entryInfo = lstatSync(join(undeliveredDir, entry.name));
        if (entryInfo.isSymbolicLink() || !entryInfo.isFile()) continue;
      } catch (error) {
        reportUnexpectedFsError(error, options?.onError);
        continue;
      }
    }
    scanned += 1;

    const msgPath = join(messagesDir, `${entry.name}.json`);
    let pathInfo;
    try {
      pathInfo = lstatSync(msgPath, { bigint: true });
    } catch (error) {
      reportUnexpectedFsError(error, options?.onError);
      continue;
    }
    if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) continue;
    if (pathInfo.size <= 0n || pathInfo.size > BigInt(MAX_MESSAGE_JSON_BYTES)) continue;

    const revision = `${pathInfo.dev}:${pathInfo.ino}:${pathInfo.size}:${pathInfo.mtimeNs}:${pathInfo.ctimeNs}`;
    const cached = messageSenderCache.get(msgPath);
    if (cached && cached.revision === revision) {
      if (cached.isUser) return true;
      continue;
    }

    const rawJson = readRegularMessageJson(
      msgPath,
      pathInfo.dev,
      pathInfo.ino,
      reverifyParents,
      options?.onError,
    );
    if (rawJson === undefined) continue;
    const isUser = parseNativeInboxSenderIsUser(rawJson);
    if (isUser === undefined) continue;
    messageSenderCache.set(msgPath, { revision, isUser });
    if (isUser) return true;
  }
  return false;
}

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const UNIFIED_OAUTH_FILENAME = 'antigravity-oauth-token-unified';
export const APP_STANDALONE_OAUTH_FILENAME = 'jetski-standalone-oauth-token-unified';
const MAX_OAUTH_FILE_BYTES = 64 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ParsedUnifiedTokenFields {
  identity?: string;
  unifiedFalse?: boolean;
}

export interface UnifiedTokenFileMetadata extends ParsedUnifiedTokenFields {
  exists: boolean;
  readable: boolean;
  fileStamp?: string;
}

/**
 * Parse a unified OAuth JSON string in a single pass, retaining only `unified`
 * and normalized `id_token_email`. The raw JSON text enters process memory briefly
 * for parsing and is immediately discarded without accessing, copying, logging,
 * or returning the `token` field.
 */
function parseUnifiedTokenFields(rawJson: string): ParsedUnifiedTokenFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  if (record.unified === false) return { unifiedFalse: true };
  if (record.unified !== true) return {};
  const rawEmail = record.id_token_email;
  if (typeof rawEmail !== 'string') return {};
  const normalized = rawEmail.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 320 || !EMAIL_PATTERN.test(normalized)) {
    return {};
  }
  return { identity: `antigravity:unified:${normalized}` };
}

/**
 * Extract normalized `antigravity:unified:<email>` from an Antigravity unified OAuth JSON payload.
 * Never accesses, copies, logs, or returns the `token` field.
 */
export function parseAgyUnifiedAccountIdentity(rawJson: string): string | undefined {
  return parseUnifiedTokenFields(rawJson).identity;
}

/**
 * Verify that every directory segment beneath `baseDir` exists as a real directory
 * and contains no symbolic links (`lstatSync`).
 */
function verifyRealDirSegments(baseDir: string, segments: readonly string[]): string | undefined {
  let current = baseDir;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    } catch {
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

/**
 * Atomically open and read a local unified OAuth file using a single file descriptor
 * with `O_NOFOLLOW` + `fstatSync` + bounded `readSync`, refusing silent fallback on
 * POSIX platforms without `O_NOFOLLOW` and re-verifying parent directories + inode
 * identity after open. Retries at most once when a regular non-symlink file undergoes
 * an atomic rename between `openSync` and `lstatSync`.
 * Never accesses, copies, logs, or returns the `token` field.
 */
export function readUnifiedTokenFileMetadata(
  filePath: string,
  reverifyParents?: () => boolean,
): UnifiedTokenFileMetadata {
  const noFollow = constants.O_NOFOLLOW;
  if (process.platform !== 'win32' && typeof noFollow !== 'number') {
    return { exists: true, readable: false };
  }
  const flags = typeof noFollow === 'number' ? constants.O_RDONLY | noFollow : constants.O_RDONLY;

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(filePath, flags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { exists: false, readable: true };
      }
      return { exists: true, readable: false };
    }
    let retryAtomicRename = false;
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile()) {
        return { exists: true, readable: false };
      }
      if (reverifyParents && !reverifyParents()) {
        return { exists: true, readable: false };
      }
      const pathInfo = lstatSync(filePath, { bigint: true });
      if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
        return { exists: true, readable: false };
      }
      if (pathInfo.dev !== info.dev || pathInfo.ino !== info.ino) {
        if (attempt === 0) {
          retryAtomicRename = true;
          continue;
        }
        return { exists: true, readable: false };
      }
      const fileStamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
      if (info.size === 0n) {
        return { exists: true, readable: true, fileStamp };
      }
      if (info.size < 0n || info.size > BigInt(MAX_OAUTH_FILE_BYTES)) {
        return { exists: true, readable: true, fileStamp };
      }
      const raw = readBoundedUtf8(fd, MAX_OAUTH_FILE_BYTES);
      if (raw === undefined) {
        return { exists: true, readable: true, fileStamp };
      }
      const fields = parseUnifiedTokenFields(raw);
      return { exists: true, readable: true, fileStamp, ...fields };
    } catch {
      if (!retryAtomicRename) {
        return { exists: true, readable: false };
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore descriptor close errors on teardown.
      }
    }
  }
  return { exists: true, readable: false };
}

export interface AgyQuotaIdentityOptions {
  profile: string;
  kind: 'cli' | 'app';
  env?: Readonly<NodeJS.ProcessEnv>;
}

function resolveCanonicalHome(env?: Readonly<NodeJS.ProcessEnv>):
  | {
      resolvedHome: string;
      canonicalHome: string;
    }
  | undefined {
  const rawHome = env?.HOME?.trim() || homedir();
  if (!rawHome) return undefined;
  const resolvedHome = resolve(rawHome);
  try {
    const canonicalHome = realpathSync(resolvedHome);
    const info = lstatSync(canonicalHome);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    return { resolvedHome, canonicalHome };
  } catch {
    return undefined;
  }
}

function profileMatchesDefault(
  profile: string,
  homes: { resolvedHome: string; canonicalHome: string },
  subDir: 'antigravity-cli' | 'antigravity',
): boolean {
  const resolvedProfile = resolve(profile);
  return (
    resolvedProfile === join(homes.resolvedHome, '.gemini', subDir) ||
    resolvedProfile === join(homes.canonicalHome, '.gemini', subDir)
  );
}

/**
 * Resolve the normalized Antigravity unified account identity for local host-side
 * SHA-256 scoping.
 *
 * `agy usage --json` always resolves the official login under `<HOME>/.gemini/antigravity-cli`.
 * Therefore:
 * 1) Any custom profile path not matching the canonical default home layout fails closed.
 * 2) Every directory component under `<canonicalHome>/.gemini/...` must be a real non-symlink directory.
 * 3) Target token files are read via a single `O_NOFOLLOW` descriptor (`openSync` + `fstatSync`).
 */
export function resolveAgyQuotaIdentity(options: AgyQuotaIdentityOptions): string | undefined {
  const homes = resolveCanonicalHome(options.env);
  if (!homes) return undefined;

  const geminiDir = verifyRealDirSegments(homes.canonicalHome, ['.gemini']);
  if (!geminiDir) return undefined;

  const cliDir = verifyRealDirSegments(homes.canonicalHome, ['.gemini', 'antigravity-cli']);
  if (!cliDir) return undefined;

  const verifyCliParents = () =>
    Boolean(verifyRealDirSegments(homes.canonicalHome, ['.gemini', 'antigravity-cli']));
  const verifyAppParents = () =>
    Boolean(verifyRealDirSegments(homes.canonicalHome, ['.gemini', 'antigravity']));
  const verifyGeminiParent = () => Boolean(verifyRealDirSegments(homes.canonicalHome, ['.gemini']));

  if (options.kind === 'cli') {
    if (!profileMatchesDefault(options.profile, homes, 'antigravity-cli')) return undefined;
    return readUnifiedTokenFileMetadata(join(cliDir, UNIFIED_OAUTH_FILENAME), verifyCliParents)
      .identity;
  }

  if (!profileMatchesDefault(options.profile, homes, 'antigravity')) return undefined;
  const appDir = verifyRealDirSegments(homes.canonicalHome, ['.gemini', 'antigravity']);
  if (!appDir) return undefined;

  const cliToken = readUnifiedTokenFileMetadata(
    join(cliDir, UNIFIED_OAUTH_FILENAME),
    verifyCliParents,
  );
  if (!cliToken.identity) return undefined;

  // If the app profile itself contains a unified token file, it must agree with CLI login.
  const directAppToken = readUnifiedTokenFileMetadata(
    join(appDir, UNIFIED_OAUTH_FILENAME),
    verifyAppParents,
  );
  if (directAppToken.exists) {
    if (directAppToken.unifiedFalse || directAppToken.identity !== cliToken.identity) {
      return undefined;
    }
  }

  // Always verify sibling standalone Desktop App unified token when present (never bypassed).
  const standaloneAppToken = readUnifiedTokenFileMetadata(
    join(geminiDir, APP_STANDALONE_OAUTH_FILENAME),
    verifyGeminiParent,
  );
  if (standaloneAppToken.exists) {
    if (standaloneAppToken.unifiedFalse || standaloneAppToken.identity !== cliToken.identity) {
      return undefined;
    }
  }

  return cliToken.identity;
}

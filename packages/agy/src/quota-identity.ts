import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const UNIFIED_OAUTH_FILENAME = 'antigravity-oauth-token-unified';
export const APP_STANDALONE_OAUTH_FILENAME = 'jetski-standalone-oauth-token-unified';
const MAX_OAUTH_FILE_BYTES = 64 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ParsedUnifiedTokenFields {
  identity?: string;
  unifiedFalse?: boolean;
}

interface ParsedUnifiedTokenFile extends ParsedUnifiedTokenFields {
  exists: boolean;
}

/**
 * Parse a unified OAuth JSON string in a single pass, retaining only `unified`
 * and normalized `id_token_email`. Note: the file text itself temporarily enters
 * process memory during `JSON.parse`, so the parsed object and raw string are
 * immediately discarded after extracting those two fields; `token` is never
 * accessed, copied, logged, or returned across any boundary.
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
 * Read a local unified OAuth token file with fail-closed symlink rejection.
 * Rejects symlinks (`lstatSync`), non-regular files, and oversized payloads.
 */
function readUnifiedTokenFile(filePath: string): ParsedUnifiedTokenFile {
  try {
    const info = lstatSync(filePath);
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size <= 0 ||
      info.size > MAX_OAUTH_FILE_BYTES
    ) {
      return { exists: true };
    }
    const fields = parseUnifiedTokenFields(readFileSync(filePath, 'utf8'));
    return { exists: true, ...fields };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false };
    }
    return { exists: true };
  }
}

export interface AgyQuotaIdentityOptions {
  profile: string;
  kind: 'cli' | 'app';
  env?: Readonly<NodeJS.ProcessEnv>;
}

function resolveEffectiveHome(env?: Readonly<NodeJS.ProcessEnv>): string {
  const fromEnv = env?.HOME?.trim();
  return resolve(fromEnv || homedir());
}

/**
 * Resolve the normalized Antigravity unified account identity for local host-side
 * SHA-256 scoping.
 *
 * `agy usage --json` always resolves the official login under `<HOME>/.gemini/antigravity-cli`
 * (it does not accept custom profile-dir flags or `PIER_AGY_HOME`). Therefore, any custom
 * profile path that cannot be proven to match `<HOME>/.gemini/antigravity-cli` (for CLI) or
 * `<HOME>/.gemini/antigravity` (for App) fails closed (`undefined`).
 */
export function resolveAgyQuotaIdentity(options: AgyQuotaIdentityOptions): string | undefined {
  const profile = resolve(options.profile);
  const effectiveHome = resolveEffectiveHome(options.env);
  const expectedCliProfile = join(effectiveHome, '.gemini', 'antigravity-cli');
  const expectedAppProfile = join(effectiveHome, '.gemini', 'antigravity');

  if (options.kind === 'cli') {
    if (profile !== expectedCliProfile) return undefined;
    return readUnifiedTokenFile(join(expectedCliProfile, UNIFIED_OAUTH_FILENAME)).identity;
  }

  if (profile !== expectedAppProfile) return undefined;

  const cliToken = readUnifiedTokenFile(join(expectedCliProfile, UNIFIED_OAUTH_FILENAME));
  if (!cliToken.identity) return undefined;

  // If the app profile itself contains a unified token file, it must agree with CLI login.
  const directAppToken = readUnifiedTokenFile(join(expectedAppProfile, UNIFIED_OAUTH_FILENAME));
  if (directAppToken.exists) {
    if (directAppToken.unifiedFalse || directAppToken.identity !== cliToken.identity) {
      return undefined;
    }
  }

  // Always verify sibling standalone Desktop App unified token when present (never bypassed).
  const standaloneAppToken = readUnifiedTokenFile(
    join(dirname(expectedAppProfile), APP_STANDALONE_OAUTH_FILENAME),
  );
  if (standaloneAppToken.exists) {
    if (standaloneAppToken.unifiedFalse || standaloneAppToken.identity !== cliToken.identity) {
      return undefined;
    }
  }

  return cliToken.identity;
}

import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const UNIFIED_OAUTH_FILENAME = 'antigravity-oauth-token-unified';
export const APP_STANDALONE_OAUTH_FILENAME = 'jetski-standalone-oauth-token-unified';
const MAX_OAUTH_FILE_BYTES = 64 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ParsedUnifiedTokenFile {
  exists: boolean;
  identity?: string;
  unifiedFalse?: boolean;
}

/**
 * Parse only `unified` and `id_token_email` from an Antigravity unified OAuth JSON payload.
 * Never reads, copies, logs, or returns the `token` field.
 */
export function parseAgyUnifiedAccountIdentity(rawJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.unified !== true) return undefined;
  const rawEmail = record.id_token_email;
  if (typeof rawEmail !== 'string') return undefined;
  const normalized = rawEmail.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 320 || !EMAIL_PATTERN.test(normalized)) {
    return undefined;
  }
  return `antigravity:unified:${normalized}`;
}

function readUnifiedTokenFile(filePath: string): ParsedUnifiedTokenFile {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_OAUTH_FILE_BYTES) {
      return { exists: true };
    }
    const text = readFileSync(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { exists: true };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true };
    }
    const record = parsed as Record<string, unknown>;
    if (record.unified === false) {
      return { exists: true, unifiedFalse: true };
    }
    return {
      exists: true,
      identity: parseAgyUnifiedAccountIdentity(text),
    };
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

/**
 * Resolve the normalized Antigravity unified account identity for local host-side
 * SHA-256 scoping. Fails closed (`undefined`) whenever the file is absent, malformed,
 * non-unified, or when Desktop App and CLI standalone tokens disagree on account.
 */
export function resolveAgyQuotaIdentity(options: AgyQuotaIdentityOptions): string | undefined {
  const profile = resolve(options.profile);
  const localTokenPath = join(profile, UNIFIED_OAUTH_FILENAME);
  if (options.kind === 'cli') {
    return readUnifiedTokenFile(localTokenPath).identity;
  }

  // If the app profile itself carries a unified OAuth file, prefer it directly.
  const directAppToken = readUnifiedTokenFile(localTokenPath);
  if (directAppToken.exists) {
    return directAppToken.identity;
  }

  // `agy usage --json` resolves the shared Antigravity CLI unified login.
  const customCliHome = options.env?.PIER_AGY_HOME?.trim();
  const cliTokenPath = customCliHome
    ? join(resolve(customCliHome), UNIFIED_OAUTH_FILENAME)
    : join(dirname(profile), 'antigravity-cli', UNIFIED_OAUTH_FILENAME);
  const cliToken = readUnifiedTokenFile(cliTokenPath);
  if (!cliToken.identity) return undefined;

  // If a sibling standalone App unified OAuth file exists, verify it belongs to the same account.
  const standaloneAppToken = readUnifiedTokenFile(
    join(dirname(profile), APP_STANDALONE_OAUTH_FILENAME),
  );
  if (standaloneAppToken.exists) {
    if (standaloneAppToken.unifiedFalse || standaloneAppToken.identity !== cliToken.identity) {
      return undefined;
    }
  }

  return cliToken.identity;
}

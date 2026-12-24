import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UNIFIED_OAUTH_FILENAME, readUnifiedTokenFileMetadata } from './quota-identity.ts';

export const UNIFIED_OAUTH_SESSION_FILENAME = 'antigravity-oauth-token-unified-session';

function readSessionMarkerStamp(filePath: string): string {
  try {
    const info = lstatSync(filePath, { bigint: true });
    if (info.isSymbolicLink() || !info.isFile()) return 'invalid';
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return 'unreadable';
  }
}

function resolveProfileDir(
  profile: string,
): { status: 'ok'; dir: string } | { status: 'missing' | 'invalid' } {
  const resolved = resolve(profile);
  try {
    const canonical = realpathSync(resolved);
    const info = lstatSync(canonical);
    if (info.isSymbolicLink() || !info.isDirectory()) return { status: 'invalid' };
    return { status: 'ok', dir: canonical };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'invalid' };
  }
}

/**
 * Compute an opaque SHA-256 fingerprint of the Agy CLI profile's on-disk OAuth state.
 *
 * Used by the ACP transport pool to detect account switches, re-logins, or logouts
 * without touching, logging, caching, or returning any raw credential token or email.
 */
export function readAgyAuthFingerprint(profile: string): string {
  const profileDir = resolveProfileDir(profile);
  if (profileDir.status !== 'ok') {
    return createHash('sha256')
      .update(JSON.stringify(['agy-auth-v1', `profile-${profileDir.status}`]))
      .digest('hex');
  }

  const verifyProfile = () => {
    const current = resolveProfileDir(profile);
    return current.status === 'ok' && current.dir === profileDir.dir;
  };

  const tokenMeta = readUnifiedTokenFileMetadata(
    join(profileDir.dir, UNIFIED_OAUTH_FILENAME),
    verifyProfile,
  );
  const sessionStamp = readSessionMarkerStamp(join(profileDir.dir, UNIFIED_OAUTH_SESSION_FILENAME));
  const unifiedMode = tokenMeta.unifiedFalse
    ? 'unified-false'
    : tokenMeta.identity
      ? 'unified-true'
      : 'other';

  return createHash('sha256')
    .update(
      JSON.stringify([
        'agy-auth-v1',
        tokenMeta.exists ? 'present' : 'missing',
        tokenMeta.readable ? 'ok' : 'unreadable',
        unifiedMode,
        tokenMeta.identity ?? '',
        tokenMeta.fileStamp ?? '',
        sessionStamp,
      ]),
    )
    .digest('hex');
}

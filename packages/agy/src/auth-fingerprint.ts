import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { UNIFIED_OAUTH_FILENAME, readUnifiedTokenFileMetadata } from './quota-identity.ts';

export const UNIFIED_OAUTH_SESSION_FILENAME = 'antigravity-oauth-token-unified-session';

function readSessionMarkerStamp(filePath: string): string {
  try {
    const info = lstatSync(filePath, { bigint: true });
    if (info.isSymbolicLink() || !info.isFile()) return 'invalid';
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return 'unreadable';
  }
}

type ResolvedProfileDir =
  | { status: 'ok'; dir: string; dev: bigint; ino: bigint }
  | { status: 'missing' | 'invalid' };

/**
 * Reject symbolic links on the profile directory itself while still allowing
 * canonicalized ancestor symlinks (e.g. `/home` -> `/data00/home` or `/var` -> `/private/var`),
 * matching the symlink fail-closed boundary in `quota-identity.ts`.
 */
function resolveProfileDir(profile: string): ResolvedProfileDir {
  const resolved = resolve(profile);
  let selfInfo: ReturnType<typeof lstatSync>;
  try {
    selfInfo = lstatSync(resolved, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'invalid' };
  }
  if (selfInfo.isSymbolicLink() || !selfInfo.isDirectory()) {
    return { status: 'invalid' };
  }

  const parent = dirname(resolved);
  let canonical: string;
  if (parent === resolved) {
    canonical = resolved;
  } else {
    try {
      const canonicalParent = realpathSync(parent);
      const parentInfo = lstatSync(canonicalParent);
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        return { status: 'invalid' };
      }
      canonical = join(canonicalParent, basename(resolved));
    } catch {
      return { status: 'invalid' };
    }
  }

  try {
    const canonInfo = lstatSync(canonical, { bigint: true });
    if (
      canonInfo.isSymbolicLink() ||
      !canonInfo.isDirectory() ||
      canonInfo.dev !== selfInfo.dev ||
      canonInfo.ino !== selfInfo.ino
    ) {
      return { status: 'invalid' };
    }
    return { status: 'ok', dir: canonical, dev: selfInfo.dev, ino: selfInfo.ino };
  } catch {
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
    return (
      current.status === 'ok' &&
      current.dir === profileDir.dir &&
      current.dev === profileDir.dev &&
      current.ino === profileDir.ino
    );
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

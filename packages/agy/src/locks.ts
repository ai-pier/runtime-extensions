import { channel } from 'node:diagnostics_channel';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  listPresenceCandidates,
  normalizePresenceIds,
  probeDarwinPresenceLocks,
  PresenceProbeError,
  type DarwinPresenceProbeOptions,
} from './darwin-presence.ts';

const diagnostics = channel('ai-pier.agy.observation');

export interface CheckWritersOptions {
  fresh?: boolean;
  strict?: boolean;
}

export type AgyWritersChecker = (
  profile: string,
  nativeIds: readonly string[],
  options?: CheckWritersOptions,
) => Promise<Set<string>>;

function deviceInodeKey(dev: bigint, ino: bigint) {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return [
    major.toString(16).padStart(2, '0'),
    minor.toString(16).padStart(2, '0'),
    String(ino),
  ].join(':');
}

/**
 * Linux BSD flock probe using `/proc/locks` and batched `stat`.
 * Preserves the direct 32-way concurrency stat path.
 */
export async function probeLinuxPresenceLocks(
  profile: string,
  nativeIds: readonly string[],
): Promise<Set<string>> {
  const ids = normalizePresenceIds(nativeIds);
  const held = new Set<string>();
  if (!ids.length) return held;
  const directory = join(profile, 'presence');

  let raw: string;
  try {
    raw = await readFile('/proc/locks', 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unavailable';
    diagnostics.publish({
      stage: 'presence-lock',
      event: 'error',
      code,
      candidateCount: ids.length,
      heldCount: 0,
      durationMs: 0,
    });
    throw new PresenceProbeError(code, 'Failed to read /proc/locks', { cause: error });
  }
  const locks = new Set(
    raw.split('\n').flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      return fields[1] === 'FLOCK' && fields[3] === 'WRITE' ? [fields[5]] : [];
    }),
  );
  if (!locks.size) return held;

  for (let index = 0; index < ids.length; index += 32) {
    await Promise.all(
      ids.slice(index, index + 32).map(async (id) => {
        try {
          const info = await stat(join(directory, id + '.lock'), { bigint: true });
          if (locks.has(deviceInodeKey(info.dev, info.ino))) held.add(id);
        } catch (error) {
          if (
            !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
              (error as NodeJS.ErrnoException).code ?? '',
            )
          ) {
            throw error;
          }
        }
      }),
    );
  }
  return held;
}

/**
 * Inspect Agy CLI's BSD flock presence locks (<profile>/presence/<id>.lock) directly without TTL cache.
 * Matches how `agy conversations list` distinguishes active vs idle sessions.
 */
export async function heldAgyWriters(
  profile: string,
  nativeIds: readonly string[],
  options?: DarwinPresenceProbeOptions,
): Promise<Set<string>> {
  const ids = normalizePresenceIds(nativeIds);
  if (!ids.length) return new Set();

  if (process.platform === 'darwin') {
    try {
      const { held } = await probeDarwinPresenceLocks(profile, ids, options);
      return held;
    } catch {
      // Structured diagnostics were already published by darwin-presence.
      return new Set();
    }
  }

  if (process.platform !== 'linux') return new Set();
  try {
    return await probeLinuxPresenceLocks(profile, ids);
  } catch (error) {
    diagnostics.publish({
      stage: 'presence-lock',
      event: 'error',
      code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
      candidateCount: ids.length,
      heldCount: 0,
      durationMs: 0,
    });
    return new Set();
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLinuxAllLockKeys(): Promise<Set<string>> {
  if (process.platform !== 'linux') return new Set();
  const raw = await readFile('/proc/locks', 'utf8').catch(() => '');
  return new Set(
    raw.split('\n').flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      return fields.length >= 6 && fields[5] ? [fields[5]] : [];
    }),
  );
}

async function hasAnyLinuxLock(path: string, lockKeys: ReadonlySet<string>): Promise<boolean> {
  if (!lockKeys.size) return false;
  try {
    const info = await stat(path, { bigint: true });
    return lockKeys.has(deviceInodeKey(info.dev, info.ino));
  } catch {
    return false;
  }
}

/**
 * Check whether an Antigravity App language_server daemon is currently alive for `profile`.
 * Combines `<profile>/daemon/ls_*.json` PID liveness with Linux SQLite WAL lock fallback.
 */
export async function isAgyAppDaemonAlive(profile: string): Promise<boolean> {
  const daemonDir = join(profile, 'daemon');
  try {
    const entries = await readdir(daemonDir);
    for (const entry of entries) {
      if (!entry.startsWith('ls_') || !entry.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await readFile(join(daemonDir, entry), 'utf8')) as {
          pid?: unknown;
        };
        if (typeof parsed.pid === 'number' && isPidAlive(parsed.pid)) {
          return true;
        }
      } catch {
        // Ignore unreadable or partial daemon descriptors.
      }
    }
  } catch {
    // daemon/ directory absent or inaccessible.
  }

  if (process.platform === 'linux') {
    const lockKeys = await readLinuxAllLockKeys();
    if (await hasAnyLinuxLock(join(profile, 'conversation_summaries.db-shm'), lockKeys)) {
      return true;
    }
  }
  return false;
}

/**
 * Determine which Antigravity App sessions currently have an active host writer.
 * Unlike `agy` CLI, Antigravity App's language_server does not continuously hold BSD flock on
 * `<profile>/presence/<id>.lock` for every running session; it keeps the profile daemon alive and
 * holds SQLite WAL locks on `<profile>/conversations/<id>.db(-shm)`.
 */
export async function heldAgyAppWriters(
  profile: string,
  nativeIds: readonly string[],
  cliWritersChecker?: (profile: string, ids: readonly string[]) => Promise<Set<string>>,
): Promise<Set<string>> {
  const ids = normalizePresenceIds(nativeIds);
  if (!ids.length) return new Set();
  if (await isAgyAppDaemonAlive(profile)) {
    return new Set(ids);
  }
  const held = cliWritersChecker
    ? new Set(await cliWritersChecker(profile, ids))
    : await heldAgyWriters(profile, ids);
  if (process.platform === 'linux') {
    const lockKeys = await readLinuxAllLockKeys();
    if (lockKeys.size) {
      const convDir = join(profile, 'conversations');
      for (let index = 0; index < ids.length; index += 32) {
        await Promise.all(
          ids.slice(index, index + 32).map(async (id) => {
            if (held.has(id)) return;
            if (
              (await hasAnyLinuxLock(join(convDir, id + '.db-shm'), lockKeys)) ||
              (await hasAnyLinuxLock(join(convDir, id + '.db'), lockKeys))
            ) {
              held.add(id);
            }
          }),
        );
      }
    }
  }
  return held;
}

export { listPresenceCandidates };

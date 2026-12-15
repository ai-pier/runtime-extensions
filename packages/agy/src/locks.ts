import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const diagnostics = channel('ai-pier.agy.observation');

const darwinProbe = String.raw`
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK LOCK_SH LOCK_NB);
use Errno qw(ENOENT EWOULDBLOCK EAGAIN);
my $directory = shift @ARGV;
for my $id (@ARGV) {
  if (!sysopen(my $file, "$directory/$id.lock", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
    next if $! == ENOENT;
    die "Could not inspect an Agy presence lock";
  } else {
    die "Agy presence lock is not a regular file" unless -f $file;
    if (!flock($file, LOCK_SH | LOCK_NB)) {
      die "Could not probe an Agy presence lock" unless $! == EWOULDBLOCK || $! == EAGAIN;
      print "$id\n";
    }
    close $file;
  }
}
`;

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
 * Inspect Agy CLI's BSD flock presence locks (<profile>/presence/<id>.lock).
 * Matches how `agy conversations list` distinguishes active vs idle sessions.
 */
export async function heldAgyWriters(
  profile: string,
  nativeIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(nativeIds.filter((id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id)))];
  const held = new Set<string>();
  if (!ids.length) return held;
  const directory = join(profile, 'presence');

  if (process.platform === 'darwin') {
    for (let index = 0; index < ids.length; index += 256) {
      try {
        const { stdout } = await exec(
          '/usr/bin/perl',
          ['-e', darwinProbe, directory, ...ids.slice(index, index + 256)],
          { encoding: 'utf8', timeout: 2000 },
        );
        for (const id of stdout.split('\n')) if (id) held.add(id);
      } catch (error) {
        diagnostics.publish({
          stage: 'presence-lock',
          code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
        });
      }
    }
    return held;
  }

  if (process.platform !== 'linux') return held;
  const raw = await readFile('/proc/locks', 'utf8').catch(() => '');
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
): Promise<Set<string>> {
  const ids = [...new Set(nativeIds.filter((id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id)))];
  if (!ids.length) return new Set();
  if (await isAgyAppDaemonAlive(profile)) {
    return new Set(ids);
  }
  const held = await heldAgyWriters(profile, ids);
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

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { channel } from 'node:diagnostics_channel';

const exec = promisify(execFile);
const diagnostics = channel('ai-pier.codex.observation');
const darwinProbe = String.raw`
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK LOCK_SH LOCK_NB);
use Errno qw(ENOENT EWOULDBLOCK EAGAIN);
my $directory = shift @ARGV;
for my $id (@ARGV) {
  if (!sysopen(my $file, "$directory/$id.lock", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
    next if $! == ENOENT;
    die "Could not inspect a Codex writer lock";
  } else {
    die "Codex writer lock is not a regular file" unless -f $file;
    if (!flock($file, LOCK_SH | LOCK_NB)) {
      die "Could not probe a Codex writer lock" unless $! == EWOULDBLOCK || $! == EAGAIN;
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

/** Read the native lock, never infer ownership from a file or an open descriptor. */
export async function heldCodexWriters(home: string, nativeIds: readonly string[]) {
  const ids = [...new Set(nativeIds.filter((id) => /^[\w-]+$/.test(id)))];
  const held = new Set<string>();
  if (!ids.length) return held;
  const directory = join(home, 'thread-writer-locks');

  if (process.platform === 'darwin') {
    // lsof on macOS reports the descriptor but not its BSD flock. A nonblocking shared
    // probe distinguishes the native exclusive lock, and closing the handle releases the probe.
    for (let index = 0; index < ids.length; index += 256) {
      try {
        const { stdout } = await exec(
          '/usr/bin/perl',
          ['-e', darwinProbe, directory, ...ids.slice(index, index + 256)],
          {
            encoding: 'utf8',
            timeout: 2000,
          },
        );
        for (const id of stdout.split('\n')) if (id) held.add(id);
      } catch (error) {
        diagnostics.publish({
          stage: 'writer-lock',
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
          const file = await stat(join(directory, id + '.lock'), { bigint: true });
          if (locks.has(deviceInodeKey(file.dev, file.ino))) held.add(id);
        } catch (error) {
          if (
            !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
              (error as NodeJS.ErrnoException).code ?? '',
            )
          )
            throw error;
        }
      }),
    );
  }
  return held;
}

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  listPresenceCandidates,
  normalizePresenceIds,
  probeDarwinPresenceLocks,
  probePresenceLocksWithPerl,
  probePresenceLocksWithPerlDetailed,
  PresenceProbeError,
} from '../src/darwin-presence.ts';

interface LockHolder {
  pid: number;
  unlock: () => Promise<void>;
  kill: () => void;
}

async function holdFlocks(lockPaths: readonly string[]): Promise<LockHolder> {
  const script = [
    'import fcntl, os, sys',
    'fds = []',
    'for p in sys.argv[1:]:',
    '    fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)',
    '    fcntl.flock(fd, fcntl.LOCK_EX)',
    '    fds.append(fd)',
    'print("LOCKED", flush=True)',
    'sys.stdin.readline()',
    'for fd in fds:',
    '    fcntl.flock(fd, fcntl.LOCK_UN)',
    '    os.close(fd)',
    'print("UNLOCKED", flush=True)',
  ].join('\n');

  const child: ChildProcessWithoutNullStreams = spawn('python3', ['-c', script, ...lockPaths], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  await new Promise<void>((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('LOCKED')) {
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!buffer.includes('LOCKED')) {
        reject(new Error(`lock holder exited early with code ${code}`));
      }
    });
  });

  return {
    pid: child.pid!,
    async unlock() {
      if (child.exitCode !== null) return;
      const unlocked = new Promise<void>((resolve) => {
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('UNLOCKED')) resolve();
        });
        child.once('close', () => resolve());
      });
      child.stdin.write('release\n');
      child.stdin.end();
      await unlocked;
    },
    kill() {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
    },
  };
}

function makeIds(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(4, '0')}`);
}

test('empty directory and disjoint request IDs short-circuit with zero subprocesses', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-presence-empty-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  // Missing presence directory -> empty, no probe spawned (verify with invalid perlPath).
  const missingResult = await probeDarwinPresenceLocks(profile, ['sess-0001'], {
    perlPath: '/nonexistent/perl-must-not-run',
  });
  assert.equal(missingResult.probed, false);
  assert.equal(missingResult.candidateCount, 0);
  assert.equal(missingResult.held.size, 0);

  // Empty presence directory -> 0 subprocesses.
  const presenceDir = join(profile, 'presence');
  await mkdir(presenceDir, { recursive: true });
  const emptyResult = await probeDarwinPresenceLocks(profile, ['sess-0001'], {
    perlPath: '/nonexistent/perl-must-not-run',
  });
  assert.equal(emptyResult.probed, false);
  assert.equal(emptyResult.candidateCount, 0);
  assert.equal(emptyResult.held.size, 0);

  // Disjoint request IDs -> 0 subprocesses.
  await writeFile(join(presenceDir, 'other-0001.lock'), '');
  const disjointResult = await probeDarwinPresenceLocks(profile, ['sess-0001', 'sess-0002'], {
    perlPath: '/nonexistent/perl-must-not-run',
  });
  assert.equal(disjointResult.probed, false);
  assert.equal(disjointResult.candidateCount, 1);
  assert.equal(disjointResult.held.size, 0);
});

test('single Perl stdin probe handles 20, 352 (no 256 chunking), and 716 lock files accurately', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-presence-batch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const presenceDir = join(profile, 'presence');
  await mkdir(presenceDir, { recursive: true });

  // 1) 18 stale lock files + 2 active exclusive locks = 20 candidates.
  const stale18 = makeIds('stale20', 18);
  const active2 = ['active-a', 'active-b'];
  for (const id of [...stale18, ...active2]) {
    await writeFile(join(presenceDir, `${id}.lock`), '');
  }
  const holder20 = await holdFlocks(active2.map((id) => join(presenceDir, `${id}.lock`)));
  t.after(() => holder20.kill());

  const res20 = await probeDarwinPresenceLocks(profile, [...stale18, ...active2]);
  assert.equal(res20.probed, true);
  assert.equal(res20.candidateCount, 20);
  assert.deepEqual([...res20.held].sort(), active2);

  await holder20.unlock();
  const res20After = await probeDarwinPresenceLocks(profile, [...stale18, ...active2]);
  assert.equal(res20After.held.size, 0);

  // 2) 350 stale + 2 active = 352 candidates (above old 256 argv slice, single Perl invocation).
  const stale350 = makeIds('stale350', 350);
  const active352 = ['active-350-a', 'active-350-b'];
  await Promise.all(
    [...stale350, ...active352].map((id) => writeFile(join(presenceDir, `${id}.lock`), '')),
  );
  const holder352 = await holdFlocks(active352.map((id) => join(presenceDir, `${id}.lock`)));
  t.after(() => holder352.kill());

  const res352 = await probeDarwinPresenceLocks(profile, [...stale350, ...active352]);
  assert.equal(res352.probed, true);
  assert.equal(res352.candidateCount, 352);
  assert.deepEqual([...res352.held].sort(), active352);
  await holder352.unlock();

  // 3) 716 stale lock files -> single Perl invocation, 0 held.
  const profile716 = await mkdtemp(join(tmpdir(), 'agy-presence-716-'));
  t.after(() => rm(profile716, { recursive: true, force: true }));
  const dir716 = join(profile716, 'presence');
  await mkdir(dir716, { recursive: true });
  const ids716 = makeIds('hist', 716);
  await Promise.all(ids716.map((id) => writeFile(join(dir716, `${id}.lock`), '')));

  const res716 = await probeDarwinPresenceLocks(profile716, ids716);
  assert.equal(res716.probed, true);
  assert.equal(res716.candidateCount, 716);
  assert.equal(res716.held.size, 0);
});

test('validates 96-char ID boundary and rejects invalid IDs', () => {
  const valid96 = 'a'.repeat(96);
  const invalid97 = 'a'.repeat(97);
  const normalized = normalizePresenceIds([
    valid96,
    valid96,
    invalid97,
    '../escape',
    '-leading-dash',
    '_leading_underscore',
    'has space',
    'valid_1-2',
    '',
  ]);
  assert.deepEqual(normalized, [valid96, 'valid_1-2']);
});

test('rejects symlinks, directories, and FIFOs without dropping valid held locks in the same batch', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-presence-mixed-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const presenceDir = join(profile, 'presence');
  await mkdir(presenceDir, { recursive: true });

  const realTarget = join(profile, 'external.txt');
  await writeFile(realTarget, 'secret');
  await writeFile(join(presenceDir, 'good-locked.lock'), '');
  await writeFile(join(presenceDir, 'good-idle.lock'), '');
  await symlink(realTarget, join(presenceDir, 'bad-symlink.lock'));
  await mkdir(join(presenceDir, 'bad-dir.lock'));
  execFileSync('mkfifo', [join(presenceDir, 'bad-fifo.lock')]);

  // 1) Directory pre-filter only accepts regular files.
  const listed = await listPresenceCandidates(profile);
  assert.deepEqual([...listed].sort(), ['good-idle', 'good-locked']);

  // 2) Even if a race replaces a candidate with a symlink/dir/FIFO after listing,
  //    probePresenceLocksWithPerl reports diagnostics and still detects valid locks.
  const events: Array<Record<string, unknown>> = [];
  const obs = channel('ai-pier.agy.observation');
  const onMsg = (msg: unknown) => {
    if (msg && typeof msg === 'object') events.push(msg as Record<string, unknown>);
  };
  obs.subscribe(onMsg);
  t.after(() => obs.unsubscribe(onMsg));

  const holder = await holdFlocks([join(presenceDir, 'good-locked.lock')]);
  t.after(() => holder.kill());

  const held = await probePresenceLocksWithPerl(presenceDir, [
    'bad-symlink',
    'bad-dir',
    'bad-fifo',
    'vanished-race',
    'good-idle',
    'good-locked',
  ]);
  assert.deepEqual([...held], ['good-locked']);
  assert.ok(
    events.some((e) => e.stage === 'presence-lock' && e.event === 'error'),
    'expected structured error diagnostic for non-regular entries',
  );
  await holder.unlock();
});

test('handles ENOENT race, unreadable directory, timeout, non-zero exit, and abort without orphans', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-presence-errors-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const presenceDir = join(profile, 'presence');
  await mkdir(presenceDir, { recursive: true });

  // ENOENT race: candidate listed then unlinked before Perl runs.
  const lockPath = join(presenceDir, 'ephemeral.lock');
  const keptPath = join(presenceDir, 'kept.lock');
  await writeFile(lockPath, '');
  await writeFile(keptPath, '');
  const prelisted = await listPresenceCandidates(profile);
  await unlink(lockPath);
  const holder = await holdFlocks([keptPath]);
  t.after(() => holder.kill());

  const raceRes = await probeDarwinPresenceLocks(profile, ['ephemeral', 'kept'], {
    prelistedCandidates: prelisted,
  });
  assert.deepEqual([...raceRes.held], ['kept']);
  await holder.unlock();

  // Timeout -> rejects with PresenceProbeError(ETIMEDOUT).
  await assert.rejects(
    () =>
      probePresenceLocksWithPerl(presenceDir, ['kept'], {
        timeoutMs: 80,
        script: 'sleep 5;',
      }),
    (error: unknown) => error instanceof PresenceProbeError && error.code === 'ETIMEDOUT',
  );

  // Non-zero exit -> rejects with PresenceProbeError(EXIT_7).
  await assert.rejects(
    () =>
      probePresenceLocksWithPerl(presenceDir, ['kept'], {
        script: 'exit 7;',
      }),
    (error: unknown) => error instanceof PresenceProbeError && error.code === 'EXIT_7',
  );

  // Concurrent abort (close while probe is in flight) -> rejects with ABORTED and kills child.
  const ac = new AbortController();
  const abortPromise = probePresenceLocksWithPerl(presenceDir, ['kept'], {
    signal: ac.signal,
    timeoutMs: 5_000,
    script: 'select(undef, undef, undef, 5);',
  });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(
    () => abortPromise,
    (error: unknown) => error instanceof PresenceProbeError && error.code === 'ABORTED',
  );

  // Unreadable presence directory -> throws instead of returning empty set (skip when running as root).
  if (process.getuid?.() !== 0) {
    const lockedProfile = await mkdtemp(join(tmpdir(), 'agy-presence-eacces-'));
    const lockedDir = join(lockedProfile, 'presence');
    await mkdir(lockedDir, { recursive: true });
    await chmod(lockedDir, 0o000);
    t.after(async () => {
      await chmod(lockedDir, 0o700).catch(() => undefined);
      await rm(lockedProfile, { recursive: true, force: true });
    });
    await assert.rejects(
      () => listPresenceCandidates(lockedProfile),
      (error: unknown) => error instanceof PresenceProbeError && error.code === 'EACCES',
    );
  }

  // Per-file OPEN_ERR / FLOCK_ERR / unknown stderr are surfaced as failedIds / unknownFailure (never silently treated as unlocked).
  const detailedOpenErr = await probePresenceLocksWithPerlDetailed(
    presenceDir,
    ['kept', 'other-id'],
    {
      script: 'print STDERR "OPEN_ERR kept\\n"; print STDERR "FLOCK_ERR other-id\\n";',
    },
  );
  assert.equal(detailedOpenErr.held.size, 0);
  assert.equal(detailedOpenErr.unknownFailure, false);
  assert.deepEqual([...detailedOpenErr.failedIds].sort(), ['kept', 'other-id']);

  const detailedOutOfBatch = await probePresenceLocksWithPerlDetailed(presenceDir, ['kept'], {
    script: 'print STDERR "FLOCK_ERR unexpected-id\\n";',
  });
  assert.equal(detailedOutOfBatch.unknownFailure, true);

  const detailedUnknown = await probePresenceLocksWithPerlDetailed(presenceDir, ['kept'], {
    script: 'print STDERR "unexpected perl warning\\n";',
  });
  assert.equal(detailedUnknown.unknownFailure, true);
});

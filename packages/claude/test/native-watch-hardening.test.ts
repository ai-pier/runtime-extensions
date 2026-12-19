import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import { resumeClaude } from '../src/native.ts';
import {
  createProjectWatcher,
  encodeProjectDirName,
  toWatchFailure,
  type ProjectWatcher,
  type ProjectWatchFactory,
} from '../src/project-watch.ts';

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 300; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function enospc(): NodeJS.ErrnoException {
  return Object.assign(new Error('inotify watch limit reached'), { code: 'ENOSPC' });
}

async function writeTerminatingFixture(
  executable: string,
  pidFile: string,
  termFile: string,
  initSessionId?: string,
): Promise<void> {
  const initLine = initSessionId
    ? `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(initSessionId)} }));\n`
    : '';
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${initLine}
process.on('SIGTERM', () => {
  appendFileSync(${JSON.stringify(termFile)}, 'TERM\\n');
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);
}

async function readFileUntil(path: string, expected: string, label: string): Promise<void> {
  for (let index = 0; index < 300; index += 1) {
    const content = await readFile(path, 'utf8').catch(() => '');
    if (content === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function assertProcessGone(pid: number): Promise<void> {
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }, `pid ${pid} exited`);
}

async function killFixtureIfAlive(pidFile: string): Promise<void> {
  let pid: number;
  try {
    pid = Number(await readFile(pidFile, 'utf8'));
  } catch {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

test('project directory encoding is the single source of truth shared with the CLI layout', () => {
  assert.equal(encodeProjectDirName('/Users/demo/My App'), '-Users-demo-My-App');
  assert.equal(encodeProjectDirName(''), '');
  const longCwd = '/home/demo/' + 'a'.repeat(240);
  const encoded = encodeProjectDirName(longCwd);
  assert.ok(encoded.length <= 200 + 1 + 8);
  assert.match(encoded, /-[0-9a-z]+$/);
  assert.equal(encoded, encodeProjectDirName(longCwd));
});

test('watch failure classification maps resource exhaustion to a typed 503', () => {
  const failure = toWatchFailure(enospc());
  assert.ok(failure instanceof PierError);
  assert.equal((failure as PierError).code, 'runtime_resource_exhausted');
  assert.equal((failure as PierError).status, 503);
  const emfile = Object.assign(new Error('fd limit'), { code: 'EMFILE' });
  assert.equal((toWatchFailure(emfile) as PierError).code, 'runtime_resource_exhausted');
  const other = Object.assign(new Error('boom'), { code: 'EACCES' });
  assert.equal(toWatchFailure(other), other);
  const existing = new PierError('session_not_found', 'gone', 404);
  assert.equal(toWatchFailure(existing), existing);
});

test('create watches only the encoded project directory and confirms through its transcript event', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-claude-single-watch-'));
  const profile = join(root, 'profile');
  const cwd = join(root, 'work');
  const executable = join(root, 'fixture.mjs');
  const pidFile = join(root, 'pid');
  await mkdir(cwd, { recursive: true });
  t.after(async () => {
    await killFixtureIfAlive(pidFile);
    await rm(root, { recursive: true, force: true });
  });

  const nativeId = 'single-watch-session';
  const projectDir = join(profile, 'projects', encodeProjectDirName(await realpath(cwd)));
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => process.exit(0));
const project = ${JSON.stringify(projectDir)};
const sessionId = ${JSON.stringify(nativeId)};
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
createInterface({ input: process.stdin }).on('line', () => {
  const rows = [
    { type: 'user', sessionId, uuid: 'u1', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', sessionId, uuid: 'a1', message: { role: 'assistant', stop_reason: 'end_turn' } },
  ];
  writeFileSync(join(project, sessionId + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\\n') + '\\n');
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );

  const targets: string[] = [];
  const watchFactory: ProjectWatchFactory = (directory, onChange) => {
    targets.push(directory);
    return createProjectWatcher(directory, onChange);
  };
  const session = { nativeId, cwd, title: '', updatedAt: new Date().toISOString() };
  const confirm = async () =>
    existsSync(join(projectDir, nativeId + '.jsonl'))
      ? { id: 'turn-1', status: 'completed' as const }
      : undefined;

  const receipt = await resumeClaude(
    {
      agent: 'claude',
      permissionMode: 'manual',
      executable,
      env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      watchFactory,
    },
    session,
    'hello',
    [],
    undefined,
    true,
    confirm,
  );
  assert.equal(receipt.nativeId, nativeId);
  assert.deepEqual(targets, [projectDir]);
  assert.ok(projectDir.startsWith(join(profile, 'projects') + sep));
  assert.ok(!targets.some((target) => target === profile));

  const pid = Number(await readFile(pidFile, 'utf8'));
  process.kill(pid, 'SIGTERM');
  await assertProcessGone(pid);
});

class FakeProjectWatcher extends EventEmitter {
  closeCount = 0;
  private readonly onChangeCallback: () => void;
  constructor(onChangeCallback: () => void) {
    super();
    this.onChangeCallback = onChangeCallback;
  }
  close(): Promise<void> {
    this.closeCount += 1;
    return Promise.resolve();
  }
  fireChange(): void {
    this.onChangeCallback();
  }
}

function fakeFactory(watchers: FakeProjectWatcher[]): ProjectWatchFactory {
  return ((_directory: string, onChange: () => void) => {
    const watcher = new FakeProjectWatcher(onChange);
    watchers.push(watcher);
    return watcher as unknown as ProjectWatcher;
  }) as ProjectWatchFactory;
}

async function waitForPidFile(pidFile: string): Promise<void> {
  await waitFor(() => existsSync(pidFile), 'child pid file');
}

test('watcher ENOSPC rejects as 503, closes the watcher and terminates the spawned child', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-claude-watch-enospc-'));
  const profile = join(root, 'profile');
  const executable = join(root, 'fixture.mjs');
  const pidFile = join(root, 'pid');
  const termFile = join(root, 'term');
  await writeTerminatingFixture(executable, pidFile, termFile);
  t.after(async () => {
    await killFixtureIfAlive(pidFile);
    await rm(root, { recursive: true, force: true });
  });

  const watchers: FakeProjectWatcher[] = [];
  const createPromise = resumeClaude(
    {
      agent: 'claude',
      permissionMode: 'manual',
      executable,
      env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      watchFactory: fakeFactory(watchers),
    },
    { nativeId: 'enospc-session', cwd: root, title: '', updatedAt: new Date().toISOString() },
    'hello',
    [],
    undefined,
    true,
    async () => undefined,
  );

  await waitFor(() => watchers.length === 1, 'watcher creation');
  await waitForPidFile(pidFile);

  watchers[0]!.emit('error', enospc());
  await assert.rejects(
    createPromise,
    (error: unknown) =>
      error instanceof PierError &&
      error.code === 'runtime_resource_exhausted' &&
      error.status === 503,
  );
  assert.equal(watchers[0]!.closeCount, 1);

  const pid = Number(await readFile(pidFile, 'utf8'));
  await assertProcessGone(pid);
  await readFileUntil(termFile, 'TERM\n', 'SIGTERM marker');
});

test('a fatal confirmation rejection closes the watcher and terminates the spawned child', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-claude-confirm-fatal-'));
  const profile = join(root, 'profile');
  const executable = join(root, 'fixture.mjs');
  const pidFile = join(root, 'pid');
  const termFile = join(root, 'term');
  const nativeId = 'confirm-fatal-session';
  await writeTerminatingFixture(executable, pidFile, termFile, nativeId);
  t.after(async () => {
    await killFixtureIfAlive(pidFile);
    await rm(root, { recursive: true, force: true });
  });

  const watchers: FakeProjectWatcher[] = [];
  const fatal = new PierError('turn_confirm_failed', 'confirmation persistence failed', 500);
  let confirmCalls = 0;
  const createPromise = resumeClaude(
    {
      agent: 'claude',
      permissionMode: 'manual',
      executable,
      env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      watchFactory: fakeFactory(watchers),
    },
    { nativeId, cwd: root, title: '', updatedAt: new Date().toISOString() },
    'hello',
    [],
    undefined,
    true,
    async () => {
      confirmCalls += 1;
      // The init-triggered scan finds nothing yet; the watch-driven scan is fatal.
      if (confirmCalls === 1) return undefined;
      throw fatal;
    },
  );

  await waitFor(() => watchers.length === 1, 'watcher creation');
  await waitForPidFile(pidFile);
  await waitFor(() => confirmCalls >= 1, 'init confirmation scan');

  watchers[0]!.fireChange();
  await assert.rejects(createPromise, fatal);
  assert.equal(watchers[0]!.closeCount, 1);

  const pid = Number(await readFile(pidFile, 'utf8'));
  await assertProcessGone(pid);
  await readFileUntil(termFile, 'TERM\n', 'SIGTERM marker');
});

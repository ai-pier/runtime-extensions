import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executablePresent } from '../src/activity.ts';

test('Windows probe resolves a .cmd shim through capital Path and PATHEXT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-win-cmd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // PATHEXT is uppercase here; the injected probe generates the verbatim name
  // (real Windows resolves it case-insensitively; Linux fixtures must match).
  await writeFile(join(dir, 'claude.CMD'), '@echo off\r\n');

  const present = await executablePresent(
    'claude',
    { Path: dir, PATHEXT: '.CMD;.EXE;.BAT' },
    { platform: 'win32' },
  );
  assert.equal(present, true);
});

test('Windows probe resolves a lowercase .cmd shim through lowercase PATHEXT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-win-cmd-lower-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'claude.cmd'), '@echo off\r\n');

  const present = await executablePresent(
    'claude',
    { Path: dir, PATHEXT: '.cmd;.exe;.bat' },
    { platform: 'win32' },
  );
  assert.equal(present, true);
});

test('Windows probe resolves an .exe via the default PATHEXT fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-win-exe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'claude.EXE'), 'MZ');

  const present = await executablePresent('claude', { Path: dir }, { platform: 'win32' });
  assert.equal(present, true);
});

test('Windows probe reports a missing command even when a same-prefix file exists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-win-miss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'claude-notes.txt'), 'notes');

  const present = await executablePresent(
    'claude',
    { Path: dir, PATHEXT: '.CMD;.EXE' },
    { platform: 'win32' },
  );
  assert.equal(present, false);
});

test('Windows probe accepts an already extended command name directly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-win-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'claude.bat'), '@echo off\r\n');

  const present = await executablePresent(
    'claude.bat',
    { Path: dir, PATHEXT: '.CMD;.EXE;.BAT' },
    { platform: 'win32' },
  );
  assert.equal(present, true);
});

test('POSIX probe requires the execute bit and keeps honoring PATH', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-posix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude');
  const nonExecutable = join(dir, 'claude-noexec');
  await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(nonExecutable, 'not executable\n', { mode: 0o644 });

  assert.equal(await executablePresent('claude', { PATH: dir }, { platform: 'linux' }), true);
  assert.equal(await executablePresent(nonExecutable, { PATH: '' }, { platform: 'linux' }), false);
  assert.equal(
    await executablePresent(join(dir, 'absent'), { PATH: dir }, { platform: 'linux' }),
    false,
  );
});

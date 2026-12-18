import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyExecutablePresent } from '../src/cli-presence.ts';

test('Windows probe resolves a .cmd shim through capital Path and PATHEXT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-win-cmd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The injected probe generates the verbatim PATHEXT name; real Windows is
  // case-insensitive, so the Linux fixture must match the probed casing.
  await writeFile(join(dir, 'agy.CMD'), '@echo off\r\n');

  const present = await agyExecutablePresent(
    'agy',
    { Path: dir, PATHEXT: '.CMD;.EXE;.BAT' },
    { platform: 'win32' },
  );
  assert.equal(present, true);
});

test('Windows probe resolves a lowercase .cmd shim through lowercase PATHEXT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-win-cmd-lower-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'agy.cmd'), '@echo off\r\n');

  const present = await agyExecutablePresent(
    'agy',
    { Path: dir, PATHEXT: '.cmd;.exe' },
    { platform: 'win32' },
  );
  assert.equal(present, true);
});

test('Windows probe resolves an .exe via the default PATHEXT fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-win-exe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'agy.EXE'), 'MZ');

  const present = await agyExecutablePresent('agy', { Path: dir }, { platform: 'win32' });
  assert.equal(present, true);
});

test('Windows probe reports a missing command when no PATHEXT match exists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-win-miss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'agy.txt'), 'notes');

  const present = await agyExecutablePresent(
    'agy',
    { Path: dir, PATHEXT: '.CMD;.EXE' },
    { platform: 'win32' },
  );
  assert.equal(present, false);
});

test('POSIX probe requires the execute bit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-posix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'agy');
  const nonExecutable = join(dir, 'agy-noexec');
  await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(nonExecutable, 'not executable\n', { mode: 0o644 });

  assert.equal(await agyExecutablePresent('agy', { PATH: dir }), true);
  assert.equal(await agyExecutablePresent(nonExecutable, { PATH: '' }), false);
});

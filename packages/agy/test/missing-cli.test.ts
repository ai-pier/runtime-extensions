import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';

test('Agy list with no local history reports cli_not_installed warning via presence probe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-missing-cli-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createAgyAdapter({
    profile,
    executable: join(dir, 'absent-agy'),
    env: { PATH: '' },
  });
  const issues: PierError[] = [];
  const sessions = await adapter.list!((error) => issues.push(error));
  assert.deepEqual(sessions, []);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'cli_not_installed');
  assert.equal(issues[0]?.severity, 'warning');
  await adapter.close?.();
});

test('Agy reconcile list surfaces spawn ENOENT as the canonical warning and degrades to []', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-reconcile-enoent-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createAgyAdapter({
    profile,
    executable: join(dir, 'absent-agy'),
    env: { PATH: '' },
  });
  const issues: PierError[] = [];
  const sessions = await adapter.list!((error) => issues.push(error), 'reconcile');
  assert.deepEqual(sessions, []);
  assert.ok(
    issues.some((error) => error.code === 'cli_not_installed' && error.severity === 'warning'),
  );
  await adapter.close?.();
});

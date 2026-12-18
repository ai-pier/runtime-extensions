import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createPiAdapter } from '../src/index.ts';

test('Pi list degrades to empty catalog with a cli_not_installed warning when the binary is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-missing-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createPiAdapter({
    stateDir: join(dir, 'state'),
    sessionDir: join(dir, 'sessions'),
    executable: join(dir, 'absent-pi'),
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

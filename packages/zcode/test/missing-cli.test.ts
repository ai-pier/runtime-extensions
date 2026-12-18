import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createZCodeAdapter } from '../src/index.ts';

test('ZCode list keeps the empty local catalog and reports cli_not_installed warning when the binary is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-missing-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createZCodeAdapter({
    dbPath: join(dir, 'missing', 'db.sqlite'),
    executable: join(dir, 'bin', 'zcode'),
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

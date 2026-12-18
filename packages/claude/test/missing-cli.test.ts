import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createClaudeAdapter } from '../src/index.ts';

test('Claude list returns local history and reports cli_not_installed warning when the binary is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-missing-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, '.claude');
  const adapter = createClaudeAdapter({
    profile,
    executable: join(dir, 'absent-claude'),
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

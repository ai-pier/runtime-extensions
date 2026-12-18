import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createAcpAdapter } from '../src/adapter.ts';

test('ACP list reports cli_not_installed warning and falls back to locator history when the command is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-missing-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createAcpAdapter({
    id: 'acp-missing-test',
    label: 'Gemini CLI',
    command: join(dir, 'absent-acp'),
    args: ['--acp'],
    stateDir: join(dir, 'state'),
    source: 'acp-missing-test',
    env: { PATH: '' },
  });
  const issues: PierError[] = [];
  const sessions = await adapter.list!((error) => issues.push(error));
  assert.deepEqual(sessions, []);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'cli_not_installed');
  assert.equal(issues[0]?.severity, 'warning');
  assert.match(issues[0]?.message ?? '', /Gemini CLI/);
  await adapter.close?.();
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';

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
  assert.equal(issues[0]?.status, 503);
  assert.equal(issues[0]?.severity, 'warning');
  assert.match(issues[0]!.message, /npm i -g @anthropic-ai\/claude-code/);
  await adapter.close?.();
});

test('compatible factory names a custom agent instead of the hardcoded Claude Code CLI', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-compat-copy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, '.claude');

  const custom = createClaudeCompatibleAdapter({
    agent: 'custom-compat',
    profile,
    executable: join(dir, 'absent-custom'),
    env: { PATH: '' },
    permissionMode: 'manual',
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
  });
  const customIssues: PierError[] = [];
  await custom.list!((error) => customIssues.push(error));
  assert.equal(customIssues.length, 1);
  assert.match(customIssues[0]!.message, /未检测到本机 custom-compat CLI/);
  assert.doesNotMatch(customIssues[0]!.message, /Claude Code/);
  await custom.close?.();

  const claude = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: join(dir, 'absent-claude'),
    env: { PATH: '' },
    permissionMode: 'manual',
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
  });
  const claudeIssues: PierError[] = [];
  await claude.list!((error) => claudeIssues.push(error));
  assert.equal(claudeIssues.length, 1);
  assert.match(claudeIssues[0]!.message, /未检测到本机 Claude Code CLI/);
  assert.match(claudeIssues[0]!.message, /npm i -g @anthropic-ai\/claude-code/);
  await claude.close?.();
});

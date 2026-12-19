import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeClaude } from '../src/native.ts';
import { readerFailureCode } from '../src/profile-reader.ts';

test('profile reader diagnoses fatal dependency codes without publishing error text or credentials', () => {
  const missing = Object.assign(new Error('private-path and private-credential'), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  assert.equal(readerFailureCode(missing), 'ERR_MODULE_NOT_FOUND');
  assert.equal(readerFailureCode(new Error('private-credential')), 'READER_ERROR');
  assert.equal(
    readerFailureCode(Object.assign(new Error('private'), { code: 'path/credential' })),
    'READER_ERROR',
  );
});

test('native authentication rejection before initialization is distinguished from an uncertain delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-auth-diagnostic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude');
  await writeFile(
    executable,
    '#!/usr/bin/env node\nprocess.stderr.write("Not logged in · Please run /login\\n"); process.exit(1);\n',
  );
  await chmod(executable, 0o700);
  const session = {
    nativeId: 'same-native-session',
    cwd: dir,
    title: '',
    updatedAt: new Date().toISOString(),
  };
  await assert.rejects(
    resumeClaude(
      { agent: 'claude', permissionMode: 'manual', executable, env: process.env },
      session,
      'hello',
    ),
    {
      code: 'claude_auth_required',
      status: 422,
    },
  );
  await writeFile(
    executable,
    '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"system",subtype:"init",session_id:"same-native-session"})); process.stderr.write("Not logged in\\n"); process.exit(1);\n',
  );
  await assert.rejects(
    resumeClaude(
      { agent: 'claude', permissionMode: 'manual', executable, env: process.env },
      session,
      'hello',
    ),
    {
      code: 'delivery_unknown',
    },
  );
});

test('fresh create that exits before init is a start failure, not an uncertain delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-start-failed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude');
  await writeFile(executable, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o700 });
  const session = {
    nativeId: 'fresh-session',
    cwd: dir,
    title: '',
    updatedAt: new Date().toISOString(),
  };
  await assert.rejects(
    resumeClaude(
      {
        agent: 'claude',
        permissionMode: 'manual',
        executable,
        env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
      },
      session,
      'hello',
      [],
      undefined,
      true,
      async () => undefined,
    ),
    { code: 'claude_start_failed', status: 503 },
  );
});

test('fresh create with a missing executable reports cli_not_installed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-start-enoent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = {
    nativeId: 'fresh-session',
    cwd: dir,
    title: '',
    updatedAt: new Date().toISOString(),
  };
  await assert.rejects(
    resumeClaude(
      {
        agent: 'claude',
        permissionMode: 'manual',
        executable: join(dir, 'missing-claude'),
        env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
      },
      session,
      'hello',
      [],
      undefined,
      true,
      async () => undefined,
    ),
    { code: 'cli_not_installed', status: 503 },
  );
});

test('fresh create that never emits init hits the init timeout and kills the child', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-start-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'hangs.mjs');
  await writeFile(executable, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', {
    mode: 0o700,
  });
  const session = {
    nativeId: 'fresh-session',
    cwd: dir,
    title: '',
    updatedAt: new Date().toISOString(),
  };
  const startedAt = Date.now();
  await assert.rejects(
    resumeClaude(
      {
        agent: 'claude',
        permissionMode: 'manual',
        executable,
        env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
        initTimeoutMs: 50,
      },
      session,
      'hello',
      [],
      undefined,
      true,
      async () => undefined,
    ),
    { code: 'claude_init_timeout', status: 504 },
  );
  assert.ok(Date.now() - startedAt < 5_000);
});

test('Relay/Claude stdout preserves JSON string separators and ignores replay, task and subagent frames', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-stdout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'cli');
  const nativeId = 'native';
  const delta = 'one\u2028two\u2029three';
  const event = (event: object) => ({ type: 'stream_event', event });
  const text = (text: string) =>
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  const frames = [
    { type: 'command_lifecycle' },
    { type: 'system', subtype: 'init' },
    event({ type: 'message_start', message: { id: 'msg' } }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    { type: 'system', subtype: 'task_started' },
    { type: 'system', subtype: 'task_progress' },
    {
      type: 'system',
      subtype: 'task_notification',
      summary: 'private',
      status: 'failed',
      output_file: '/tmp/private',
    },
    {
      type: 'user',
      isReplay: true,
      uuid: 'request',
      message: { content: '<task-notification>private</task-notification>' },
    },
    { ...text('hidden'), parent_agent_id: 'child' },
    { ...text('hidden'), parent_tool_use_id: 'tool' },
    text(delta),
    {
      type: 'assistant',
      uuid: 'answer',
      message: { id: 'msg', content: [{ type: 'text', text: delta }] },
    },
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    event({ type: 'message_stop' }),
    { type: 'result', subtype: 'success', is_error: false },
  ]
    .map((row) => JSON.stringify({ session_id: nativeId, ...row }))
    .join('\r\n');
  await writeFile(
    executable,
    '#!/usr/bin/env node\nprocess.stdin.resume();process.stdout.write(' +
      JSON.stringify(frames) +
      ');\n',
    { mode: 0o700 },
  );
  const updates: unknown[] = [];
  const receipt = await resumeClaude(
    { agent: 'relay', permissionMode: 'dontAsk', executable, env: process.env },
    { nativeId, title: '', cwd: dir, updatedAt: new Date().toISOString() },
    'hello',
    [],
    undefined,
    false,
    undefined,
    'request',
    (e) => updates.push(e),
  );
  assert.deepEqual(receipt, { nativeId });
  assert.deepEqual(updates, [
    { type: 'start', messageId: 'msg:0' },
    { type: 'delta', messageId: 'msg:0', text: delta },
    { type: 'complete', messageId: 'msg:0', sourceMessageId: 'answer' },
  ]);
});

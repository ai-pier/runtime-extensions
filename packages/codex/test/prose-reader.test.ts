import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';
import { createCodexAdapter } from '../src/index.ts';
import { LegacyHistory } from '../src/legacy.ts';
import type { FullThread } from '../src/protocol.ts';
import { readCodexRolloutProse } from '../src/rollout-prose-reader.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const row = (type: string, payload: unknown, timestamp = '2026-12-26T08:00:00.000Z') =>
  JSON.stringify({ timestamp, type, payload });

test('readCodexRolloutProse extracts user/assistant prose, deduplicates event+response pairs, and skips developer/tool/reasoning records', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-prose-small-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = 'codex-small-1';
  const file = join(dir, `rollout-${id}.jsonl`);
  const lines = [
    row('session_meta', { id }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row('response_item', {
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'developer policy should be ignored' }],
    }),
    row('response_item', {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '<environment_context><cwd>/tmp</cwd></environment_context>' },
      ],
    }),
    row('event_msg', { type: 'user_message', message: '请加速冷回填检索', client_id: 'req-1' }),
    row('response_item', {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '请加速冷回填检索' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
      ],
    }),
    row('response_item', {
      type: 'reasoning',
      summary: ['thinking'],
      encrypted_content: 'secret-blob',
    }),
    row('response_item', {
      type: 'function_call',
      call_id: 'call-1',
      name: 'shell',
      arguments: '{"cmd":"ls"}',
    }),
    row('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'raw output' }),
    row('event_msg', {
      type: 'agent_message',
      delivery: 'async',
      message: 'async question card should be ignored',
    }),
    row('event_msg', {
      type: 'agent_message',
      phase: 'final_answer',
      message: '已完成 Head+Tail 流式读取器。',
    }),
    row('response_item', {
      type: 'message',
      role: 'assistant',
      id: 'msg-a1',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: '已完成 Head+Tail 流式读取器。' }],
    }),
    row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
  ];
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  const prose = await readCodexRolloutProse(file, id, { recentTurns: 200 });
  assert.ok(prose);
  assert.equal(prose.truncated, false);
  assert.deepEqual(
    prose.messages.map((m) => [m.role, m.text]),
    [
      ['user', '请加速冷回填检索'],
      ['assistant', '已完成 Head+Tail 流式读取器。'],
    ],
  );
  assert.equal(prose.messages[0].sourceMessageId, 'req-1');
  assert.equal(prose.messages[1].id, 'turn-1/msg-a1');
});

test('readCodexRolloutProse streams >5MB rollouts with Head(5 users) + Tail, skips huge tool outputs, and preserves multibyte UTF-8', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-prose-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = 'codex-large-1';
  const file = join(dir, `rollout-${id}.jsonl`);
  const lines: string[] = [row('session_meta', { id })];

  for (let i = 1; i <= 7; i++) {
    lines.push(row('event_msg', { type: 'task_started', turn_id: `head-turn-${i}` }));
    lines.push(row('event_msg', { type: 'user_message', message: `最早中文任务-${i}：核心目标` }));
    lines.push(row('event_msg', { type: 'agent_message', message: `最早助手回复-${i}` }));
    lines.push(row('event_msg', { type: 'task_complete', turn_id: `head-turn-${i}` }));
  }

  const hugeOutput = '中文命令输出日志🔥'.repeat(20_000);
  for (let i = 0; i < 12; i++) {
    lines.push(
      row('response_item', {
        type: 'function_call_output',
        call_id: `big-${i}`,
        output: hugeOutput,
      }),
    );
  }

  for (let i = 1; i <= 3; i++) {
    lines.push(row('event_msg', { type: 'task_started', turn_id: `tail-turn-${i}` }));
    lines.push(row('event_msg', { type: 'user_message', message: `尾部中文问题-${i}：核查验收` }));
    lines.push(
      row('response_item', {
        type: 'message',
        role: 'assistant',
        id: `tail-msg-${i}`,
        content: [{ type: 'output_text', text: `尾部中文结论-${i}：验收通过` }],
      }),
    );
    lines.push(row('event_msg', { type: 'task_complete', turn_id: `tail-turn-${i}` }));
  }

  await writeFile(file, lines.join('\n') + '\n', 'utf8');
  const prose = await readCodexRolloutProse(file, id, { recentTurns: 200 });
  assert.ok(prose);
  assert.equal(prose.truncated, true);

  const texts = prose.messages.map((m) => m.text);
  for (let i = 1; i <= 5; i++) {
    assert.ok(texts.includes(`最早中文任务-${i}：核心目标`), `missing head user #${i}`);
  }
  assert.ok(!texts.includes('最早中文任务-6：核心目标'));
  assert.ok(!texts.includes('最早助手回复-1'));
  assert.ok(texts.includes('尾部中文问题-3：核查验收'));
  assert.ok(texts.includes('尾部中文结论-3：验收通过'));
  assert.ok(prose.messages.every((m) => !m.text.includes('\uFFFD')));

  // Wrong session identity must throw codex_identity.
  await assert.rejects(
    readCodexRolloutProse(file, 'other-thread-id', { recentTurns: 200 }),
    (err: unknown) => err instanceof PierError && err.code === 'codex_identity',
  );
});

test('readCodexRolloutProse verifies >64KiB session_meta and fails closed on foreign, corrupt, or missing session_meta', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-prose-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = 'codex-long-meta-1';
  const longBaseInstructions = 'policy '.repeat(11_000); // > 70 KiB first line
  const validFile = join(dir, `rollout-${id}.jsonl`);
  await writeFile(
    validFile,
    [
      row('session_meta', { id, base_instructions: longBaseInstructions }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: '70KB 元数据首行校验通过' }),
      row('event_msg', { type: 'agent_message', message: '已安全读取正文' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const ok = await readCodexRolloutProse(validFile, id, { recentTurns: 200 });
  assert.ok(ok);
  assert.deepEqual(
    ok.messages.map((m) => m.text),
    ['70KB 元数据首行校验通过', '已安全读取正文'],
  );

  // >64KiB foreign session_meta must still fail closed with codex_identity (never leak prose).
  await assert.rejects(
    readCodexRolloutProse(validFile, 'wrong-session-id', { recentTurns: 200 }),
    (err: unknown) => err instanceof PierError && err.code === 'codex_identity',
  );

  // Corrupt JSON on the first line must fail closed instead of bypassing identity verification.
  const corruptFile = join(dir, 'rollout-corrupt.jsonl');
  await writeFile(
    corruptFile,
    [
      '{corrupt first line without closing brace',
      row('event_msg', { type: 'user_message', message: 'leaked secret' }),
    ].join('\n') + '\n',
    'utf8',
  );
  await assert.rejects(
    readCodexRolloutProse(corruptFile, id, { recentTurns: 200 }),
    (err: unknown) => err instanceof PierError && err.code === 'codex_identity',
  );

  // Missing session_meta (only blank lines or non-meta first row) must fail closed.
  const missingMetaFile = join(dir, 'rollout-missing-meta.jsonl');
  await writeFile(
    missingMetaFile,
    ['\n', row('event_msg', { type: 'user_message', message: 'unverified prose' })].join('\n') +
      '\n',
    'utf8',
  );
  await assert.rejects(
    readCodexRolloutProse(missingMetaFile, id, { recentTurns: 200 }),
    (err: unknown) => err instanceof PierError && err.code === 'codex_identity',
  );
});

test('codex adapter proseOnly+bypassCache avoids turns/items RPCs, falls back when rollout missing, and never pollutes LegacyHistory caches', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-adapter-prose-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'), { recursive: true });

  const id = 'thread-fast-1';
  const rolloutPath = join(home, 'sessions', `rollout-${id}.jsonl`);
  await writeFile(
    rolloutPath,
    [
      row('session_meta', { id }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: '直接从磁盘流式读取' }),
      row('event_msg', { type: 'agent_message', message: '零分页 RPC 完成读取' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const fallbackId = 'thread-fallback-1';
  const makeThread = (threadId: string, path?: string): FullThread => ({
    id: threadId,
    cwd: home,
    updatedAt: 1_766_700_000,
    preview: 'preview',
    ...(path ? { path } : {}),
    historyMode: 'paginated',
    status: { type: 'idle' },
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'rpc fallback user' }] },
          { id: 'a1', type: 'agentMessage', text: 'rpc fallback assistant' },
        ],
      },
    ],
  });

  const threads = new Map<string, FullThread>([
    [id, makeThread(id, rolloutPath)],
    [fallbackId, makeThread(fallbackId, join(home, 'sessions', `rollout-${fallbackId}.jsonl`))],
  ]);
  const calls: string[] = [];
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        calls.push(method);
        if (method === 'thread/loaded/list') return { data: [] };
        const threadId = (params as { threadId?: string } | undefined)?.threadId ?? '';
        const found = threads.get(threadId);
        if (!found) throw new PierError('session_not_found', 'not found', 404);
        return paginatedFixture(method, params, found) ?? { thread: found };
      },
    },
  });
  t.after(() => adapter.close?.());

  const proseOpts: InternalDetailReadOptions = {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  };

  // 1. Existing rollout: ZERO calls to thread/turns/list or thread/items/list.
  const fast = await adapter.read(id, proseOpts);
  assert.equal(fast.session.nativeId, id);
  assert.deepEqual(
    fast.messages.map((m) => m.text),
    ['直接从磁盘流式读取', '零分页 RPC 完成读取'],
  );
  assert.equal(calls.includes('thread/turns/list'), false);
  assert.equal(calls.includes('thread/items/list'), false);

  // 2. Missing rollout file: smoothly falls back to readTurns without dropping the session.
  calls.length = 0;
  const fallback = await adapter.read(fallbackId, proseOpts);
  assert.equal(fallback.session.nativeId, fallbackId);
  assert.deepEqual(
    fallback.messages.map((m) => m.text),
    ['rpc fallback user', 'rpc fallback assistant'],
  );
  assert.equal(calls.includes('thread/turns/list'), true);

  // 3. Normal read without proseOnly preserves full RPC behavior.
  calls.length = 0;
  const normal = await adapter.read(id);
  assert.equal(calls.includes('thread/turns/list'), true);
  assert.equal(normal.turns?.length, 1);

  // 4. LegacyHistory bypassCache skips writing to cache / planCache / permissionCache.
  const legacy = new LegacyHistory(home);
  const legacyThread = { ...makeThread(id, rolloutPath), historyMode: 'legacy' as const };
  await legacy.project(legacyThread, true);
  await legacy.readPermissionMode(legacyThread, true);
  assert.deepEqual(legacy.cacheStats(), { legacy: 0, plan: 0, permission: 0 });
});

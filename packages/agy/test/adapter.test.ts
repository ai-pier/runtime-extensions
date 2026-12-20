import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type NativeChange, type NativeStreamUpdate, type SessionMcpProvider } from '@ai-pier/core';
import { visibleAnswer } from '@ai-pier/core/timeline';
import extension from '../src/extension.ts';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels, seedSummaryDb } from './cli-fixture.ts';
import './question-cases.ts';
import './transport-cases.ts';
import './permission-cases.ts';
import './approval-bridge-cases.ts';
import './fork-cases.ts';
import './stream-cases.ts';
import './plan-cases.ts';
import './turn-cases.ts';
import './steer-cases.ts';

test('RuntimeExtension exports protocol v1 metadata and rejects unknown options', () => {
  assert.equal(extension.protocolVersion, 1);
  assert.equal(extension.id, 'agy');
  assert.equal(extension.label, 'Agy CLI');
  const mcp: SessionMcpProvider = {
    servers: () => ({}),
    remember: () => {},
    access: () => undefined,
  };
  assert.throws(
    () =>
      extension.create({
        env: {},
        options: { unknownOption: 'x' },
        sessionMcp: () => mcp,
      }),
    /Invalid runtime option/,
  );
});

test('create, stream, MCP injection, permission approval, and stale approval rejection work end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-full-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((r) => {
    resolvePrompt = r;
  });

  const { rpc, calls, responses, emit } = mockRpc((method, params) => {
    if (method === 'session/new') {
      return {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          ],
        },
        modes: { currentModeId: 'default', availableModes: [] },
        configOptions: [
          {
            id: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      };
    }
    if (method === 'session/set_mode') return {};
    if (method === 'session/set_config_option') return {};
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-1',
              content: { type: 'text', text: 'Working on it' },
            },
          },
        });
      });
      return promptDone;
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const remembered = new Map<string, 'read' | 'read-write'>();
  const mcp: SessionMcpProvider = {
    servers: (access) => ({
      pier: { command: '/usr/bin/env', args: ['node', 'mcp.js'], env: { ACCESS: access } },
    }),
    remember: (id, access) => remembered.set(id, access),
    access: (id) => remembered.get(id),
  };

  const adapter = createAgyAdapter({
    profile,
    rpc,
    mcp,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => observed.push(change));
  t.after(stopObserve);

  const streams: NativeStreamUpdate[] = [];
  const reqId = randomUUID();
  const receipt = await adapter.create!(
    work,
    'Run check',
    [{ mediaType: 'image/png', data: 'AAAA' }],
    { model: 'gemini-4-neon', effort: 'low', permissionMode: 'accept-edits' },
    {
      pierMcp: 'read-write',
      requestId: reqId,
      onStream: (_id, update) => streams.push(update),
    },
  );
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.clientMessageId, reqId);
  assert.equal(receipt.turnId, undefined);
  assert.equal(adapter.pierMcpAccess!(sid), 'read-write');

  // Verify stdio MCP server, mode, effort, and image block were sent to ACP.
  const newCall = calls.find((c) => c.method === 'session/new');
  assert.deepEqual(newCall?.params.mcpServers, [
    {
      name: 'pier',
      command: '/usr/bin/env',
      args: ['node', 'mcp.js'],
      env: [{ name: 'ACCESS', value: 'read-write' }],
    },
  ]);
  assert.ok(
    calls.some((c) => c.method === 'session/set_mode' && c.params.modeId === 'accept-edits'),
  );
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'low',
    ),
  );
  const promptCall = calls.find((c) => c.method === 'session/prompt');
  assert.deepEqual(promptCall?.params.prompt, [
    { type: 'text', text: 'Run check' },
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
  ]);

  // Verify live stream arrived
  assert.deepEqual(streams, [
    { type: 'start', messageId: 'step-1' },
    { type: 'delta', messageId: 'step-1', text: 'Working on it' },
  ]);

  // Simulate ACP permission request mid-turn
  emit({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: {
        toolCallId: 'call-99',
        name: 'run_command',
        kind: 'execute',
        title: 'npm test',
        rawInput: { CommandLine: 'npm test' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });

  const waitingDetail = await adapter.read(sid);
  assert.equal(waitingDetail.session.activity?.state, 'waiting-approval');
  assert.equal(waitingDetail.canReview, true);
  assert.equal(waitingDetail.access.mode, 'read-only');
  assert.ok(waitingDetail.interruptibleTurnId);

  const approvals = await adapter.inspectApprovals!(sid);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].title, 'Agy CLI 请求执行命令');
  assert.match(approvals[0].description, /npm test/);
  assert.deepEqual(approvals[0].choices, ['accept', 'decline']);

  await adapter.decideApproval!(sid, approvals[0].key, 'accept');
  assert.deepEqual(responses, [
    { id: 'perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
  ]);
  await assert.rejects(() => adapter.decideApproval!(sid, approvals[0].key, 'accept'), {
    code: 'approval_stale',
    status: 409,
  });

  // Finish turn
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(30);
  assert.deepEqual(streams.at(-1), {
    type: 'complete',
    messageId: 'step-1',
    sourceMessageId: `${waitingDetail.interruptibleTurnId}:s0`,
  });
  assert.ok(observed.some((c) => c.transition?.type === 'turn.completed'));
});

for (const status of ['completed', 'failed', 'interrupted'] as const) {
  test(`Agy turn.${status} resolves only newly persisted inputs`, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'agy-terminal-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const sid = randomUUID();
    seedSummaryDb(profile, [
      { id: sid, cwd: profile, title: 'Existing', updatedAt: '2026-12-14T05:00:00Z' },
    ]);
    const logs = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    let transcript = '';
    const append = async (...rows: Record<string, unknown>[]) => {
      transcript += rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
      await writeFile(join(logs, 'transcript_full.jsonl'), transcript);
    };
    await append(
      { step_index: 0, type: 'USER_INPUT', content: 'old' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old answer' },
    );
    const answer = 'Final reply\n\nWith a second paragraph.';
    const { rpc } = mockRpc(async (method) => {
      if (method === 'session/resume') return { sessionId: sid };
      assert.equal(method, 'session/prompt');
      if (status === 'interrupted') return { stopReason: 'cancelled' };
      await append(
        { step_index: 7, type: 'USER_INPUT', content: 'next' },
        {
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          content: 'progress',
          tool_calls: [{ name: 'ls' }],
        },
        {
          step_index: 9,
          type: 'PLANNER_RESPONSE',
          status: status === 'failed' ? 'ERROR' : 'DONE',
          thinking: 'reasoning',
          content: answer,
        },
      );
      if (status === 'failed') throw new Error('prompt failed');
      return { stopReason: 'end_turn' };
    });
    const adapter = createAgyAdapter({
      profile,
      rpc,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());
    const events: NativeChange[] = [];
    const streams: NativeStreamUpdate[] = [];
    t.after(await adapter.observe!((change) => events.push(change)));
    const requestId = randomUUID();
    const sent = adapter.send(sid, 'next', [], undefined, {
      requestId,
      onStream: (update) => streams.push(update),
    });
    const receipt = status === 'failed' ? await assert.rejects(sent, /prompt failed/) : await sent;
    const transitions = events.filter((change) => change.transition);
    assert.equal(transitions.length, 2);
    const [started, event] = transitions;
    const turnId = status === 'interrupted' ? started.transition!.turnId : 'turn-7';
    assert.deepEqual(event.transition, { type: `turn.${status}`, turnId });
    assert.equal(event.changedTurn, turnId);
    if (receipt) assert.equal(receipt.turnId, status === 'interrupted' ? undefined : turnId);
    if (status === 'failed') assert.deepEqual(streams, [{ type: 'turnFailed', turnId }]);
    if (status === 'interrupted') return;
    const { detail } = await adapter.readObserved!(sid, {
      changedTurns: [turnId],
      rewritten: false,
    });
    await append({ step_index: 10, type: 'USER_INPUT', content: 'later' });
    const { history } = await adapter.read(sid, { recentTurns: 1 });
    const page = await adapter.readHistory!(sid, { turns: 1, before: history!.before! });
    for (const view of [detail, page]) {
      assert.equal(view.turns?.find((turn) => turn.id === turnId)?.status, status);
      const messages = view.messages.filter((message) => message.turnId === turnId);
      assert.equal(messages[0].sourceMessageId, requestId);
      const final = visibleAnswer(messages).findLast((message) => message.phase === 'final_answer');
      assert.ok(final);
      assert.equal(final.role, 'assistant');
      assert.ok(!final.presentation && !final.provisional && final.phase !== 'commentary');
      assert.equal(final.text, answer);
    }
  });
}

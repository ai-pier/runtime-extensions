import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type LiveMessage, type NativeChange } from '@ai-pier/core';
import { canonicalMessage } from '@ai-pier/core/live';
import { selectExchanges } from '@ai-pier/core/timeline';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels } from './cli-fixture.ts';

test('agy CLI scopes streamed assistant alignment per turn (with steer), retires cancelled turns, and keeps reused explicit messageIds distinct', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-stream-guards-'));
  const profile = join(dir, 'profile');
  const work = join(dir, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let promptCalls = 0;
  let resolveTurn!: (value: unknown) => void;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      promptCalls += 1;
      if (promptCalls === 2) return { stopReason: 'end_turn' };
      return new Promise((r) => {
        resolveTurn = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const reqId = randomUUID();
  const liveRows = new Map<string, LiveMessage>();
  const streamErrors: unknown[] = [];
  const receipt = await adapter.create!(work, '第一轮', [], undefined, {
    requestId: reqId,
    onStream: (_id, update) => {
      try {
        if (update.type === 'start') {
          assert.equal(liveRows.has(update.messageId), false);
          liveRows.set(update.messageId, {
            id: `live:${reqId}:${update.messageId}`,
            turnId: reqId,
            anchor: 'submission',
            text: update.text ?? '',
            at: new Date().toISOString(),
          });
        } else if (update.type === 'delta') {
          const row = liveRows.get(update.messageId);
          assert.ok(row && !row.sourceMessageId);
          row.text += update.text;
        } else if (update.type === 'complete') {
          const row = liveRows.get(update.messageId);
          assert.ok(row && !row.sourceMessageId);
          row.sourceMessageId = update.sourceMessageId;
        }
      } catch (error) {
        streamErrors.push(error);
      }
    },
  });

  // 1. Explicit messageId 'm-1' closed -> switched to 'm-2' -> reused 'm-1' in two chunks without splitting!
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '第一段' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-2',
        content: { type: 'text', text: '第二段' },
      },
    },
  });
  // Steer the active turn and reuse explicit messageId 'm-1' in two chunks!
  const steerable = (await adapter.read(sid)).steerableTurnId!;
  assert.ok(steerable);
  await adapter.send(sid, '补充引导', [], undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: steerable },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '引导后' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '被中断' },
      },
    },
  });
  // Unflushed ghost segment that must NOT steal a subsequent external turn's identical reply.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-ghost',
        content: { type: 'text', text: '外部回复' },
      },
    },
  });

  // Cancel the turn; Agy CLI persists CANCELED PLANNER_RESPONSE for '引导后被中断', plus an external Turn 3 exists on disk.
  resolveTurn({ stopReason: 'cancelled' });
  await delay(30);

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:50:00Z',
        content: '<USER_REQUEST>\n第一轮\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:50:01Z',
        content: '第一段',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:50:02Z',
        content: '第二段',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:50:03Z',
        content: '<USER_REQUEST>\n补充引导\n</USER_REQUEST>',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: '2026-12-17T22:50:04Z',
        content: '引导后被中断',
      },
      {
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:51:00Z',
        content: '<USER_REQUEST>\n外部终端提问\n</USER_REQUEST>',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:51:01Z',
        content: '外部回复',
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );

  // Reused 'm-1' chunks must stay merged in one stream (4 total streams: m-1, m-2, m-1-*, m-ghost).
  assert.equal(liveRows.size, 4);
  const steeredStream = [...liveRows.values()].find((r) => r.text === '引导后被中断');
  assert.ok(steeredStream?.sourceMessageId, 'cancelled turn must close open stream');
  const ghostStream = liveRows.get('m-ghost')!;
  assert.ok(ghostStream.sourceMessageId);

  const detail = await adapter.read(sid);
  assert.equal(
    canonicalMessage(detail.messages, steeredStream),
    true,
    'post-steer CANCELED reply must reconcile cleanly',
  );
  assert.equal(
    canonicalMessage(detail.messages, ghostStream),
    false,
    'unflushed segment from Turn 1 must NOT match external Turn 3 reply',
  );
  assert.deepEqual(streamErrors, []);
  const externalReply = detail.messages.find((m) => m.text === '外部回复');
  assert.equal(externalReply?.sourceMessageId, 'step-6');
});

test('Agy early streaming receipt omits synthetic turnId so clientMessageId correlates with persisted turn', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-stream-correlate-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const { rpc } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'live-1',
              content: { type: 'text', text: 'Streaming...' },
            },
          },
        });
      });
      return promptDone;
    }
    return {};
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  const receipt = await adapter.create!(profile, 'Run delegated task', [], undefined, {
    requestId,
  });
  assert.deepEqual(receipt, { nativeId: sid, clientMessageId: requestId });
  const runningDetail = await adapter.read(sid);
  assert.ok(runningDetail.interruptibleTurnId);
  assert.ok(runningDetail.steerableTurnId);

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:00:00Z',
        content: 'Run delegated task',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:00:01Z',
        content: 'Checking...',
        tool_calls: [{ name: 'ls' }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:00:02Z',
        content: 'Delegated task done',
      }),
    ].join('\n') + '\n',
  );
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(30);

  const completed = transitions.find((c) => c.transition?.type === 'turn.completed');
  assert.equal(completed?.transition?.turnId, 'turn-0');
  const detail = await adapter.read(sid);
  const sourceMsg = detail.messages.find(
    (m) => m.role === 'user' && m.sourceMessageId === receipt.clientMessageId && !m.provisional,
  );
  assert.equal(sourceMsg?.turnId, 'turn-0');
  assert.equal(detail.turns?.find((turn) => turn.id === sourceMsg!.turnId)?.status, 'completed');
});

test('Agy ACP disconnect overrides running disk turn status across read, readObserved, and readHistory', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-disconnect-running-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  const { rpc, emit } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'live-1',
              content: { type: 'text', text: 'Working...' },
            },
          },
        });
      });
      return new Promise(() => {});
    }
    return {};
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  await adapter.create!(profile, 'Disconnect mid-run', [], undefined, { requestId });

  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:05:00Z',
        content: 'Disconnect mid-run',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:05:01Z',
        content: 'Working...',
      }),
    ].join('\n') + '\n',
  );

  emit(null);
  await delay(30);

  const failedEvent = transitions.find((c) => c.transition?.type === 'turn.failed');
  assert.equal(failedEvent?.transition?.turnId, 'turn-0');

  const detail = await adapter.read(sid);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');

  const observed = await adapter.readObserved!(sid, {
    changedTurns: ['turn-0'],
    rewritten: false,
  });
  assert.equal(observed.detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');

  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:05:00Z',
        content: 'Disconnect mid-run',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:05:01Z',
        content: 'Working...',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:06:00Z',
        content: 'Later turn',
      }),
    ].join('\n') + '\n',
  );
  const recent = await adapter.read(sid, { recentTurns: 1 });
  assert.ok(recent.history?.before);
  const page = await adapter.readHistory!(sid, { turns: 1, before: recent.history!.before! });
  assert.equal(page.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');
});

test('Agy steered turn emits completion for the final steered turn while preserving original request correlation', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-terminal-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  let resolveInitial!: (value: unknown) => void;
  const initialDone = new Promise((resolve) => {
    resolveInitial = resolve;
  });
  let promptCalls = 0;
  const { rpc } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      promptCalls++;
      if (promptCalls === 1) {
        queueMicrotask(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'orig-1',
                content: { type: 'text', text: 'original' },
              },
            },
          });
        });
        return initialDone;
      }
      return { stopReason: 'end_turn' };
    }
    return {};
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  const receipt = await adapter.create!(profile, 'Initial prompt', [], undefined, { requestId });
  assert.deepEqual(receipt, { nativeId: sid, clientMessageId: requestId });

  const running = await adapter.read(sid);
  assert.ok(running.steerableTurnId);
  await adapter.send(sid, 'Please revise', [], undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: running.steerableTurnId },
  });

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:10:00Z',
        content: 'Initial prompt',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:10:01Z',
        content: 'original',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:10:02Z',
        content: 'Please revise',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:10:03Z',
        content: 'revised',
      }),
    ].join('\n') + '\n',
  );

  resolveInitial({ stopReason: 'end_turn' });
  await delay(30);

  const completed = transitions.find((c) => c.transition?.type === 'turn.completed');
  assert.equal(completed?.transition?.turnId, 'turn-2');
  assert.equal(completed?.changedTurn, 'turn-2');

  const detail = await adapter.read(sid);
  const finalExchange = selectExchanges(
    detail.messages.filter((m) => m.turnId === completed!.transition!.turnId && !m.provisional),
  ).at(-1);
  assert.equal(finalExchange?.answer.map((m) => m.text).join(''), 'revised');
  // Original request remains correlated to turn-0 for matters-next consumed() tracking.
  const origUser = detail.messages.find(
    (m) => m.role === 'user' && m.sourceMessageId === requestId && !m.provisional,
  );
  assert.equal(origUser?.turnId, 'turn-0');
  assert.equal(detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'completed');
});

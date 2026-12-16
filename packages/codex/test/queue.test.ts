import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import type { FullThread } from '../src/protocol.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const queue = { requestId: 'msg', delivery: { mode: 'queue' as const, turnId: 'active' } };
const steer = { requestId: 'msg', delivery: { mode: 'steer' as const, turnId: 'active' } };

function fixture() {
  const thread: FullThread = {
    id: 'one',
    cwd: '/tmp',
    preview: 'test',
    updatedAt: 1700000000,
    status: { type: 'active' },
    historyMode: 'paginated',
    turns: [{ id: 'active', status: 'inProgress', items: [] }],
  };
  const writes: { method: string; params: Record<string, unknown> }[] = [];
  const queued = {
    id: 'q1',
    clientUserMessageId: 'msg',
    input: [
      { type: 'text', text: 'later' },
      { type: 'image', url: 'data:image/png;base64,hidden' },
    ],
  };
  const loaded = ['one'];
  const rpc: CodexRpc = {
    experimentalApi: true,
    async request(method, params) {
      if (method === 'thread/read') return { thread };
      if (method === 'thread/loaded/list') return { data: loaded };
      if (method === 'thread/queue/list') {
        assert.equal(params.threadId, 'one');
        return { data: [queued], nextCursor: null };
      }
      const page = paginatedFixture(method, params, thread);
      if (page) return page;
      writes.push({ method, params });
      if (method === 'thread/queue/add') return { queuedSubmission: queued };
      if (method === 'turn/steer') return { turnId: 'active' };
      throw new Error('unexpected RPC ' + method);
    },
  };
  return { adapter: createCodexAdapter({ rpc }), rpc, queued, writes, thread, loaded };
}

test('running Codex threads offer steering and a native queue separate from transcript history', async () => {
  const { adapter, writes } = fixture();
  const detail = await adapter.read('one');
  assert.equal(adapter.supportsTurnDelivery, true);
  assert.equal(detail.steerableTurnId, 'active');
  assert.equal(detail.queueableTurnId, 'active');
  assert.deepEqual(detail.queuedMessages, [{ id: 'q1', text: 'later', clientMessageId: 'msg' }]);
  assert.deepEqual(detail.messages, []);
  assert.doesNotMatch(JSON.stringify(detail), /hidden/);
  assert.deepEqual(await adapter.send('one', 'later', [], undefined, queue), {
    nativeId: 'one',
    queuedId: 'q1',
    clientMessageId: 'msg',
  });
  await adapter.send('one', 'now', [], undefined, steer);
  assert.deepEqual(writes, [
    {
      method: 'thread/queue/add',
      params: {
        threadId: 'one',
        clientUserMessageId: 'msg',
        input: [{ type: 'text', text: 'later', text_elements: [] }],
      },
    },
    {
      method: 'turn/steer',
      params: {
        threadId: 'one',
        clientUserMessageId: 'msg',
        expectedTurnId: 'active',
        input: [{ type: 'text', text: 'now', text_elements: [] }],
      },
    },
  ]);
});

test('explicit delivery never switches to another turn, owner, or delivery mode', async () => {
  const { adapter, rpc, writes, loaded, thread } = fixture();
  delete rpc.experimentalApi;
  assert.equal((await adapter.read('one')).queueableTurnId, undefined);
  await assert.rejects(adapter.send('one', 'later', [], undefined, queue), {
    code: 'queue_unavailable',
  });
  for (const context of [queue, steer]) {
    await assert.rejects(adapter.send('one', 'now', [], { model: 'other' }, context), {
      code: 'reply_settings_unavailable',
    });
    thread.turns[0].id = 'new';
    await assert.rejects(adapter.send('one', 'now', [], undefined, context), {
      code: 'turn_changed',
    });
    thread.turns[0].id = 'active';
    loaded.length = 0;
    await assert.rejects(adapter.send('one', 'now', [], undefined, context), {
      code: 'turn_changed',
    });
    loaded.push('one');
    thread.status.type = 'idle';
    await assert.rejects(adapter.send('one', 'now', [], undefined, context), {
      code: 'turn_changed',
    });
    thread.status.type = 'active';
  }
  assert.deepEqual(writes, []);
});

test('an older server without queue RPCs still exposes normal steering', async () => {
  const { adapter, rpc } = fixture();
  const request = rpc.request;
  rpc.request = async (method, params) => {
    if (method.startsWith('thread/queue/'))
      throw new PierError('queue_unavailable', 'unknown method', 409);
    return request(method, params);
  };
  const detail = await adapter.read('one');
  assert.equal(detail.queueableTurnId, undefined);
  assert.equal(detail.queuedMessages, undefined);
  assert.equal(detail.steerableTurnId, 'active');
  await assert.rejects(adapter.send('one', 'later', [], undefined, queue), {
    code: 'queue_unavailable',
  });
});

test('waiting for input permits explicit delivery without treating it as an answer or approval', async () => {
  const { adapter, thread, writes } = fixture();
  thread.status.activeFlags = ['waitingOnUserInput'];
  const detail = await adapter.read('one');
  assert.equal(detail.access.mode, 'read-only');
  assert.equal(detail.steerableTurnId, 'active');
  assert.equal(detail.queueableTurnId, 'active');
  await assert.rejects(adapter.send('one', 'ordinary'), { code: 'session_read_only' });
  await adapter.send('one', 'now', [], undefined, steer);
  await adapter.send('one', 'later', [], undefined, queue);
  thread.status.activeFlags.push('waitingOnApproval');
  assert.equal((await adapter.read('one')).steerableTurnId, undefined);
  await assert.rejects(adapter.send('one', 'unsafe', [], undefined, queue), {
    code: 'turn_changed',
  });
  assert.deepEqual(
    writes.map((w) => w.method),
    ['turn/steer', 'thread/queue/add'],
  );
});

test('unconfirmed Codex queue receipts never trigger a second send', async () => {
  const { adapter, queued, writes } = fixture();
  queued.clientUserMessageId = 'other';
  await assert.rejects(adapter.send('one', 'later', [], undefined, queue), {
    code: 'delivery_unknown',
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'thread/queue/add');
});

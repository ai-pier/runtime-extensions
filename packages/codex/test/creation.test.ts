import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';

const thread = {
  id: 'child',
  cwd: process.cwd(),
  preview: '',
  updatedAt: 1_700_000_000,
  status: { type: 'active' },
};
const content = [{ type: 'text', text: 'first input', text_elements: [] }];
const item = { id: 'input', type: 'userMessage', content };
const turn = { id: 'turn', status: 'inProgress', items: [item] };
const completed = {
  method: 'item/completed',
  params: { threadId: thread.id, turnId: turn.id, item },
};
const ended = {
  method: 'turn/completed',
  params: { threadId: thread.id, turn: { id: turn.id, status: 'completed' } },
};
const admission = { turn: { id: turn.id } };
const receipt = { nativeId: thread.id, turnId: turn.id };
const unconfirmed = { code: 'delivery_unknown', status: 502 };

function create(frames: unknown[], result: unknown = admission, history?: unknown) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const observers = new Set<(frame: unknown) => void>();
  const rpc: CodexRpc = {
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread };
      if (method === 'turn/start') {
        for (const frame of frames) for (const observer of observers) observer(frame);
        if (result instanceof Error) throw result;
        return result;
      }
      assert.equal(method, 'thread/read');
      if (history === undefined) throw new Error('history not published');
      return { thread: history };
    },
  };
  const adapter = createCodexAdapter({ rpc });
  const creating = adapter.create!(thread.cwd, content[0].text);
  return {
    creating,
    check(read: boolean) {
      assert.deepEqual(
        calls.map((c) => c.method),
        ['thread/start', 'turn/start', ...(read ? ['thread/read'] : [])],
      );
      assert.equal(calls[1].params.threadId, thread.id);
      assert.deepEqual(calls[1].params.input, content);
      if (read) assert.deepEqual(calls[2].params, { threadId: thread.id, includeTurns: true });
      assert.equal(observers.size, 0);
    },
  };
}

test('an exact completed input survives a later terminal notice or disconnect before turn/start resumes', async () => {
  for (const frames of [[completed], [completed, ended, null]]) {
    const { creating, check } = create(frames);
    assert.deepEqual(await creating, receipt);
    check(false);
  }
});

test('a completed input cannot replace an absent, rejected or mismatched admission', async () => {
  for (const result of [
    new Error('rejected'),
    {},
    { turn: { id: '' } },
    { turn, threadId: 'other' },
    { turn: { ...turn, threadId: 'other' } },
  ]) {
    const { creating, check } = create([completed], result);
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('unrelated events and post-disconnect frames do not confirm the first input', async () => {
  for (const frame of [
    { method: 'turn/started', params: { threadId: thread.id, turn } },
    { ...completed, params: { ...completed.params, threadId: 'other' } },
    { ...completed, params: { ...completed.params, turnId: 'other' } },
    { ...completed, method: 'item/started' },
  ]) {
    const { creating, check } = create([frame, null, completed]);
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('contradictory or malformed first input cannot be replaced by another event or readable history', async () => {
  for (const invalid of [
    { ...item, id: '' },
    { ...item, content: null },
    { ...item, content: [...content, ...content] },
    { ...item, content: [{ type: 'text', text: 'first input ' }] },
  ]) {
    const conflict = { ...completed, params: { ...completed.params, item: invalid } };
    const { creating, check } = create([conflict, completed, ended], admission, {
      ...thread,
      turns: [turn],
    });
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('turn-end and sparse item notices require the matching first native user item on a single read', async () => {
  const sparse = {
    ...completed,
    params: { ...completed.params, item: { id: item.id, type: item.type } },
  };
  const confirmed = create([ended], admission, { ...thread, turns: [turn] });
  assert.deepEqual(await confirmed.creating, receipt);
  confirmed.check(true);
  for (const history of [
    undefined,
    { ...thread, turns: [] },
    { ...thread, id: 'other', turns: [turn] },
    { ...thread, turns: [{ ...turn, id: 'other' }] },
    { ...thread, turns: [{ ...turn, items: [{ ...item, id: 'other' }] }] },
    {
      ...thread,
      turns: [
        { ...turn, items: [{ ...item, content: [{ type: 'text', text: 'different' }] }, item] },
      ],
    },
  ]) {
    const { creating, check } = create([sparse], admission, history);
    await assert.rejects(creating, unconfirmed);
    check(true);
  }
});

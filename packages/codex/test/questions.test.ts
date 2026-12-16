import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import type { FullThread } from '../src/protocol.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const ask = {
  id: 'call-1',
  type: 'agentMessage',
  delivery: 'async',
  text: 'Where?\n- Home\n- Away\n\nWhy?',
  questions: [{ title: 'Where?', options: ['Home', 'Away'] }, { title: 'Why?' }],
};

function fixture(home?: string, stdio = false) {
  const thread: FullThread = {
    id: 'one',
    cwd: '/tmp',
    updatedAt: 1700000000,
    preview: 'mock',
    historyMode: 'paginated',
    status: { type: 'active' },
    turns: [{ id: 't', status: 'inProgress', items: [ask] }],
  };
  const listeners = new Set<(frame: unknown) => void>();
  const emit = (frame: unknown) => listeners.forEach((fn) => fn(frame));
  const replies: unknown[] = [];
  const steers: Record<string, unknown>[] = [];
  const replay: unknown[] = [];
  const rpc: CodexRpc = {
    observe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async respond(id, result) {
      replies.push({ id, result });
    },
    async request(method, params) {
      if (method === 'thread/read') return { thread };
      if (method === 'thread/loaded/list') return { data: ['one'] };
      if (method === 'thread/resume') {
        assert.equal(stdio, false, 'stdio must not replay into its own notification stream');
        assert.equal(thread.status.type, 'active');
        assert.ok(thread.status.activeFlags?.includes('waitingOnUserInput'));
        replay.forEach(emit);
        return { thread };
      }
      if (method === 'turn/steer') {
        steers.push(params);
        return { turnId: 't' };
      }
      const page = paginatedFixture(method, params, thread);
      assert.ok(page, 'unexpected RPC ' + method);
      return page;
    },
  };
  if (!stdio) rpc.openObserver = async () => rpc;
  const adapter = createCodexAdapter({ home, rpc });
  return { adapter, thread, emit, replies, steers, replay };
}

test('async questions steer only the current turn and reconcile native replies by question ID', async () => {
  const { adapter, thread, steers } = fixture();
  thread.turns[0].items.push({ id: 'plain', type: 'agentMessage', text: 'Still working.' });
  const detail = await adapter.read('one');
  assert.equal(detail.pendingQuestions?.length, 2);
  const [first, next] = detail.pendingQuestions!;
  assert.equal(first.skip, 'local');
  assert.equal(first.blocking, false);
  assert.equal(first.questions[0].title, 'Where?');
  assert.equal(first.questions[0].options?.[1].value, 'Away');
  assert.equal(next.questions[0].allowCustom, true);
  assert.ok(detail.messages.some((m) => m.text === 'Still working.'));
  assert.ok(detail.messages.some((m) => !m.presentation && m.text === 'Where?\n\nWhy?'));
  assert.ok(!detail.messages.some((m) => m.text === ask.text));
  const response = {
    key: first.key,
    action: 'submit' as const,
    answers: { [first.questions[0].id]: ['Away'] },
  };
  await adapter.answerQuestion!('one', response, 'receipt');
  // Steered input is queued until the model finishes its current response.
  assert.deepEqual((await adapter.read('one')).pendingQuestions, [next]);
  await assert.rejects(adapter.answerQuestion!('one', response, 'other-device'), {
    code: 'question_stale',
  });
  const text =
    '<send_user_message_question_reply>\n' +
    JSON.stringify([
      {
        answer: 'Away',
        question: 'Where?',
        questionItemId: '["request_user_input_async","call-1",0]',
      },
    ]) +
    '\n</send_user_message_question_reply>';
  assert.deepEqual(steers, [
    {
      threadId: 'one',
      expectedTurnId: 't',
      clientUserMessageId: 'receipt',
      input: [{ type: 'text', text, text_elements: [] }],
    },
  ]);
  thread.turns[0].items.push({
    id: 'answered',
    type: 'userMessage',
    content: [{ type: 'text', text }],
  });
  const fresh = fixture();
  fresh.thread.turns = thread.turns;
  assert.deepEqual((await fresh.adapter.read('one')).pendingQuestions, [next]);
  const refreshed = await adapter.read('one');
  assert.deepEqual(refreshed.pendingQuestions, [next]);
  assert.equal(refreshed.messages.find((m) => m.role === 'user')?.text, 'Away');
  await assert.rejects(adapter.answerQuestion!('one', response, 'again'), {
    code: 'question_stale',
  });
  thread.status = { type: 'idle' };
  thread.turns[0].status = 'completed';
  assert.ok(!(await adapter.read('one')).pendingQuestions?.length);
  await assert.rejects(
    adapter.answerQuestion!(
      'one',
      {
        key: next.key,
        action: 'submit',
        answers: { [next.questions[0].id]: ['Because.'] },
      },
      'late',
    ),
    { code: 'question_stale' },
  );
  assert.equal(steers.length, 1);
});

test('legacy question history uses the original tool call, never the generated chat item ID', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-questions-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const { adapter, thread, steers } = fixture(home);
  thread.path = join(home, 'sessions', 'rollout-today-one.jsonl');
  thread.historyMode = 'legacy';
  thread.turns[0].items = [
    {
      ...ask,
      id: 'item-7',
      questions: [ask.questions[0], { title: 'Why?', options: null }],
    },
  ];
  const records = [
    { type: 'session_meta', payload: { id: 'one' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: ask.id,
        name: 'request_user_input_async',
        arguments: JSON.stringify({ questions: ask.questions }),
      },
    },
    { type: 'event_msg', payload: { type: 'agent_message', message: ask.text } },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: ask.id, output: '{"accepted":true}' },
    },
  ];
  await writeFile(thread.path, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const detail = await adapter.read('one');
  assert.equal(detail.pendingQuestions?.length, 2);
  assert.ok(!detail.messages.some((m) => m.text === 'request_user_input_async'));
  const [first] = detail.pendingQuestions!;
  await adapter.answerQuestion!(
    'one',
    {
      key: first.key,
      action: 'submit',
      answers: { [first.questions[0].id]: ['At a park'] },
    },
    'receipt',
  );
  assert.match(JSON.stringify(steers), /call-1/);
  assert.doesNotMatch(JSON.stringify(steers), /item-7/);
});

test('Codex RPC questions respond to the live request only, ignoring secrets and resolved requests', async () => {
  const { adapter, thread, replies, replay, emit, steers } = fixture();
  thread.status.activeFlags = ['waitingOnUserInput'];
  thread.turns[0].items = [];
  const question = {
    id: 'choice',
    header: 'Location',
    question: 'Where?',
    isOther: false,
    isSecret: false,
    options: [{ label: 'Home', description: 'Stay here.' }],
  };
  const frame = {
    id: 14,
    method: 'item/tool/requestUserInput',
    params: { threadId: 'one', turnId: 't', itemId: 'i', isBlocking: true, questions: [question] },
  };
  replay.push(
    { ...frame, id: 12, params: { ...frame.params, questions: [{ ...question, isSecret: true }] } },
    { ...frame, id: 13, params: { ...frame.params, turnId: 'other' } },
    frame,
  );
  const detail = await adapter.read('one');
  assert.equal(detail.access.mode, 'read-only');
  assert.equal(detail.pendingQuestions?.length, 1);
  const [card] = detail.pendingQuestions!;
  assert.equal(card.blocking, true);
  assert.equal(card.questions[0].options?.[0].description, 'Stay here.');
  const response = { key: card.key, action: 'submit' as const, answers: { choice: ['Home'] } };
  await adapter.answerQuestion!('one', response, 'receipt');
  assert.deepEqual(replies, [{ id: 14, result: { answers: { choice: { answers: ['Home'] } } } }]);
  const resolved = { method: 'serverRequest/resolved', params: { threadId: 'one', requestId: 14 } };
  emit(resolved);
  replay.unshift(resolved);
  await assert.rejects(adapter.answerQuestion!('one', response, 'again'), {
    code: 'question_stale',
  });
  assert.equal(replies.length, 1);
  assert.deepEqual(steers, []);
  replay.push({
    ...frame,
    id: 'optional',
    params: { ...frame.params, isBlocking: false, itemId: 'next' },
  });
  const [optional] = (await adapter.read('one')).pendingQuestions!;
  assert.equal(optional.blocking, false);
  assert.equal(optional.skip, 'decline');
  await adapter.answerQuestion!('one', { key: optional.key, action: 'skip' }, 'skip');
  assert.deepEqual(replies.at(-1), { id: 'optional', result: { answers: {} } });
});

test('stdio owners consume only outstanding input frames without rejoining their own turn', async () => {
  const { adapter, thread, emit, replies } = fixture(undefined, true);
  const stop = await adapter.observe!(() => {});
  thread.status.activeFlags = ['waitingOnUserInput'];
  const frame = {
    id: 9,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'one',
      turnId: 't',
      itemId: 'i',
      isBlocking: true,
      questions: [{ id: 'reason', question: 'Why?', isSecret: false, isOther: true }],
    },
  };
  emit(frame);
  const [card] = (await adapter.read('one')).pendingQuestions!;
  const response = { key: card.key, action: 'submit' as const, answers: { reason: ['Because.'] } };
  await adapter.answerQuestion!('one', response, 'receipt');
  assert.deepEqual(replies, [
    { id: 9, result: { answers: { reason: { answers: ['Because.'] } } } },
  ]);
  assert.ok(!(await adapter.read('one')).pendingQuestions?.length);
  for (const event of [
    { method: 'serverRequest/resolved', params: { threadId: 'one', requestId: 9 } },
    { method: 'turn/completed', params: { threadId: 'one', turn: { id: 't' } } },
    null,
  ]) {
    emit(frame);
    emit(event);
    assert.ok(!(await adapter.read('one')).pendingQuestions?.length);
    await assert.rejects(adapter.answerQuestion!('one', response, 'late'), {
      code: 'question_stale',
    });
  }
  stop();
});

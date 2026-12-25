import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { history } from '../src/messages.ts';
import { applyLegacyToolOutput, legacyToolCall } from '../src/legacy-tools.ts';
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
  const reply = refreshed.messages.find((m) => m.role === 'user');
  assert.equal(reply?.text, 'Away');
  assert.deepEqual(reply?.presentation, {
    kind: 'questions',
    status: 'answered',
    items: [{ question: 'Where?', answers: ['Away'] }],
  });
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

test('mixed user input keeps plain text separate from structured asynchronous replies', () => {
  const { thread } = fixture();
  const replies = [
    { questionItemId: 'a', question: 'Where?', answer: 'Home' },
    { questionItemId: 'b', question: 'When?', answer: 'Now' },
  ];
  thread.turns[0].items = [
    {
      id: 'mixed',
      type: 'userMessage',
      content: [
        { type: 'input_text', text: 'Continue' },
        {
          type: 'text',
          text:
            '<send_user_message_question_reply>' +
            JSON.stringify(replies) +
            '</send_user_message_question_reply>',
        },
      ],
    },
  ];
  const messages = history(thread, 'on-demand');
  assert.deepEqual(
    messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Continue'],
      ['user', 'Home\nNow'],
    ],
  );
  assert.notEqual(messages[0].id, messages[1].id);
  assert.equal(messages[0].presentation, undefined);
  assert.deepEqual(messages[1].presentation, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Where?', answers: ['Home'] },
      { question: 'When?', answers: ['Now'] },
    ],
  });
});

test('async replies recover full titles and identify write-ins by the original question ID', () => {
  const { thread } = fixture();
  const title = '界'.repeat(180) + '\nWhere?';
  const reply = {
    questionItemId: '["request_user_input_async","original",1]',
    question: title.slice(0, 170),
    answer: 'Garden',
  };
  thread.turns[0].items = [
    {
      ...ask,
      sourceMessageId: 'original',
      questions: [{ title: 'Why?' }, { title, options: ['Home', 'Away'] }],
    },
    {
      id: 'reply',
      type: 'userMessage',
      content: [
        {
          type: 'inputText',
          text:
            '<send_user_message_question_reply>' +
            JSON.stringify([reply]) +
            '</send_user_message_question_reply>',
        },
      ],
    },
  ];
  assert.deepEqual(history(thread).at(-1)?.presentation, {
    kind: 'questions',
    status: 'answered',
    items: [{ question: title, answers: ['Garden'], writeIn: true }],
  });
});

test('paginated inputText requires completion and uses duration only without an end time', () => {
  const { thread } = fixture();
  const project = (answers: unknown, status: string, completedAtMs?: number) => {
    thread.turns[0].items = [
      {
        id: 'input',
        type: 'dynamicToolCall',
        tool: 'request_user_input',
        arguments: { questions: [{ id: 'a', question: 'Where?' }] },
        contentItems: [{ type: 'inputText', text: JSON.stringify({ answers }) }],
        status,
        startedAtMs: 1000,
        durationMs: 450,
        completedAtMs,
      },
    ];
    return history(thread, 'on-demand')[0];
  };
  const answers = { a: { answers: ['Home'] } };
  const answered = project(answers, 'completed');
  assert.deepEqual(answered.presentation, {
    kind: 'questions',
    status: 'answered',
    items: [{ question: 'Where?', answers: ['Home'] }],
  });
  assert.equal(answered.completedAt, new Date(1450).toISOString());
  const skipped = project({}, 'completed', 1800);
  assert.deepEqual(skipped.presentation, {
    kind: 'questions',
    status: 'skipped',
    items: [{ question: 'Where?', answers: [], skipped: true }],
  });
  assert.equal(skipped.completedAt, new Date(1800).toISOString());
  assert.equal(project(answers, 'unknown').presentation?.kind, 'tool');
  assert.equal(project({}, 'unknown').presentation?.kind, 'tool');
});

test('blocking user input matches IDs in RPC and rollout results and preserves tool diagnostics', () => {
  const { thread } = fixture();
  const questions = [
    { id: 'a', question: 'Where?', options: [{ label: 'Home' }] },
    { id: 'b', question: 'When?', options: [{ label: 'Now' }] },
    { id: 'c', question: 'Why?' },
  ];
  const custom = 'x'.repeat(1500);
  const answers = { b: [custom], a: { answers: ['Home'] } };
  const result = JSON.stringify({ answers });
  const expected = {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Where?', answers: ['Home'] },
      { question: 'When?', answers: [custom], writeIn: true },
      { question: 'Why?', answers: [], skipped: true },
    ],
  };
  const project = (contentItems: unknown, status = 'completed', success?: boolean) => {
    thread.turns[0].items = [
      {
        id: 'ask',
        type: 'dynamicToolCall',
        tool: 'request_user_input',
        arguments: { questions },
        contentItems,
        status,
        success,
      },
    ];
    return history(thread, 'on-demand')[0].presentation;
  };
  for (const output of [result, { answers }, [{ type: 'text', text: result }]]) {
    assert.deepEqual(project(output), expected);
  }
  assert.deepEqual(project({ answers: {} }), {
    kind: 'questions',
    status: 'skipped',
    items: questions.map(({ question }) => ({ question, answers: [], skipped: true })),
  });
  for (const status of ['running', 'inProgress', 'failed', 'interrupted', 'unknown']) {
    assert.equal(project(result, status)?.kind, 'tool');
  }
  assert.equal(project(result, 'completed', false)?.kind, 'tool');
  for (const invalid of ['{', {}, { answers: { wrong: [] } }, { answers: { a: [1] } }]) {
    assert.equal(project(invalid)?.kind, 'tool');
  }
  const item = legacyToolCall(
    {
      type: 'function_call',
      call_id: 'call',
      name: 'request_user_input',
      arguments: JSON.stringify({ questions }),
    },
    undefined,
  );
  assert.ok(item);
  applyLegacyToolOutput(item, { output: [{ type: 'input_text', text: result }] }, undefined);
  thread.turns[0].items = [item];
  thread.historyMode = 'legacy';
  assert.deepEqual(history(thread, 'on-demand')[0].presentation, expected);
});

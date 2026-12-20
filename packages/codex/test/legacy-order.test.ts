import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCodexAdapter } from '../src/index.ts';
import { LegacyHistory } from '../src/legacy.ts';
import { history } from '../src/messages.ts';
import type { FullThread } from '../src/protocol.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const start = '2026-01-02T03:04:05.000Z';
const finish = '2026-01-02T03:04:07.000Z';
const questions = [{ title: 'Choose a mode', options: ['First', 'Second'] }];
const question = {
  id: 'rpc-question',
  type: 'agentMessage',
  delivery: 'async',
  questions,
  text: 'Choose a mode\n- First\n- Second',
  phase: 'final_answer',
};
const row = (type: string, payload: unknown, timestamp = start) =>
  JSON.stringify({ timestamp, type, payload });
const user = (id: string, text = 'Start') => ({
  id,
  type: 'userMessage',
  content: [{ type: 'text', text }],
});
const agent = (id: string, text = 'Same reply') => ({ id, type: 'agentMessage', text });
const toolCall = (id: string, input = 'console.log("sample");') =>
  row('response_item', {
    type: 'custom_tool_call',
    id: 'response-' + id,
    call_id: id,
    name: 'exec',
    status: 'completed',
    input,
  });
const output = (id: string, body = 'sample output') =>
  row(
    'response_item',
    {
      type: 'custom_tool_call_output',
      call_id: id,
      output: [
        { type: 'input_text', text: 'Script completed\nWall time 2 seconds\nOutput: \n' },
        { type: 'input_text', text: body },
      ],
    },
    finish,
  );
const reply = (id: string, phase?: string, text = 'Same reply') => [
  row('event_msg', { type: 'agent_message', message: text, phase }),
  row('response_item', {
    type: 'message',
    role: 'assistant',
    id,
    phase,
    content: [{ type: 'output_text', text }],
  }),
];

async function fixture(
  t: TestContext,
  records: string[],
  items: FullThread['turns'][number]['items'],
) {
  const home = await mkdtemp(join(tmpdir(), 'pier-order-fixture-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const path = join(home, 'sessions', 'rollout-sample.jsonl');
  await writeFile(
    path,
    [
      row('session_meta', { id: 'sample' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn' }),
      ...records,
      row('event_msg', { type: 'task_complete', turn_id: 'turn' }, finish),
    ].join('\n') + '\n',
  );
  const thread: FullThread = {
    id: 'sample',
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    path,
    historyMode: 'legacy',
    status: { type: 'notLoaded' },
    turns: [{ id: 'turn', status: 'completed', items }],
  };
  const adapter = () => {
    const instance = createCodexAdapter({
      home,
      rpc: {
        async request(method, params) {
          return paginatedFixture(method, params, thread) ?? { thread };
        },
      },
    });
    t.after(() => instance.close?.());
    return instance;
  };
  return { home, path, thread, adapter };
}

test('RPC-only questions occupy their native call slot without shifting subsequent tools or repeated replies', async (t) => {
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      ...reply('native-first', 'commentary'),
      toolCall('before-question'),
      output('before-question'),
      row('response_item', {
        type: 'function_call',
        name: 'request_user_input_async',
        call_id: 'question-call',
        arguments: JSON.stringify({ questions }),
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'question-call',
        output: 'accepted',
      }),
      toolCall('after-question'),
      output('after-question'),
      ...reply('native-second', 'commentary'),
      row('event_msg', { type: 'user_message', message: 'Steer' }),
      toolCall('after-steer'),
      output('after-steer'),
      ...reply('native-final', 'final_answer'),
    ],
    [
      user('rpc-user'),
      agent('rpc-first'),
      question,
      agent('rpc-second'),
      user('rpc-steer', 'Steer'),
      agent('rpc-final'),
    ],
  );
  const expected = [
    'turn/rpc-user',
    'turn/rpc-first',
    'turn/before-question',
    'turn/rpc-question',
    'turn/rpc-question/question/0',
    'turn/after-question',
    'turn/rpc-second',
    'turn/rpc-steer',
    'turn/after-steer',
    'turn/rpc-final',
  ];
  for (const instance of [f.adapter(), f.adapter()]) {
    const full = await instance.read('sample');
    const recent = await instance.read('sample', { recentTurns: 1 });
    assert.deepEqual(
      full.messages.map(({ id }) => id),
      expected,
    );
    assert.deepEqual(
      recent.messages.map(({ id }) => id),
      expected,
    );
    assert.deepEqual(
      full.messages
        .filter((m) => m.role === 'assistant' && !m.presentation)
        .map(({ sourceMessageId, phase }) => [sourceMessageId, phase]),
      [
        ['native-first', 'commentary'],
        ['question-call', 'final_answer'],
        ['native-second', 'commentary'],
        ['native-final', 'final_answer'],
      ],
    );
    assert.equal(full.messages.filter((m) => m.presentation?.kind === 'tool').length, 3);
  }
});

test('native async question events do not double-count the RPC card', async (t) => {
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      row('response_item', {
        type: 'function_call',
        name: 'request_user_input_async',
        call_id: 'question-call',
        arguments: JSON.stringify({ questions }),
      }),
      row('event_msg', {
        type: 'agent_message',
        message: question.text,
        delivery: 'async',
        questions,
        phase: 'final_answer',
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'question-call',
        output: 'accepted',
      }),
      toolCall('after-question'),
      output('after-question'),
      ...reply('native-reply', 'commentary'),
    ],
    [user('rpc-user'), question, agent('rpc-reply')],
  );
  const detail = await f.adapter().read('sample');
  assert.deepEqual(
    detail.messages.map(({ id }) => id),
    [
      'turn/rpc-user',
      'turn/rpc-question',
      'turn/rpc-question/question/0',
      'turn/after-question',
      'turn/rpc-reply',
    ],
  );
  assert.equal(detail.messages.at(-1)?.sourceMessageId, 'native-reply');
  assert.equal(detail.messages.at(-1)?.phase, 'commentary');
});

test('native call IDs anchor same-gap tools; distinct exec-* commands never merge by script text', async (t) => {
  const input = 'console.log("identical");';
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      toolCall('call-first', input),
      output('call-first'),
      toolCall('call-anchor', input),
      output('call-anchor'),
      toolCall('call-last', input),
      output('call-last'),
      ...reply('native-final', 'final_answer'),
    ],
    [
      user('rpc-user'),
      { id: 'exec-unrelated', type: 'commandExecution', status: 'completed', command: input },
      { id: 'call-anchor', type: 'dynamicToolCall', tool: 'exec', arguments: input },
      agent('rpc-final'),
    ],
  );
  const projected = await new LegacyHistory(f.home).project(f.thread);
  assert.deepEqual(
    projected.turns[0].items.map(({ id }) => id),
    ['rpc-user', 'exec-unrelated', 'call-first', 'call-anchor', 'call-last', 'rpc-final'],
  );
  assert.equal(projected.turns[0].items.filter(({ id }) => id === 'call-anchor').length, 1);
  const anchor = projected.turns[0].items.find(({ id }) => id === 'call-anchor');
  assert.ok(anchor);
  assert.equal(anchor.status, 'completed');
  assert.equal(anchor.startedAtMs, Date.parse(start));
  assert.equal(anchor.completedAtMs, Date.parse(finish));
  assert.ok(Array.isArray(anchor.contentItems));
  assert.equal(anchor.contentItems[1].text, 'sample output');
  assert.equal(projected.turns[0].items.find(({ id }) => id === 'exec-unrelated')?.command, input);
});

test('cross-source tools use exact recorded timestamps without merging equal commands or reordering RPC items', async (t) => {
  const input = 'console.log("same");';
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      toolCall('call-earlier', input),
      output('call-earlier'),
      row(
        'response_item',
        {
          type: 'custom_tool_call',
          call_id: 'call-later',
          name: 'exec',
          input,
        },
        '2026-01-02T03:04:09.000Z',
      ),
      ...reply('native-final', 'final_answer'),
    ],
    [
      user('rpc-user'),
      {
        id: 'exec-command',
        type: 'commandExecution',
        command: input,
        startedAtMs: Date.parse(finish),
      },
      { id: 'rpc-image', type: 'imageView', path: '/tmp/sample.png' },
      agent('rpc-final'),
    ],
  );
  const projected = await new LegacyHistory(f.home).project(f.thread);
  assert.deepEqual(
    projected.turns[0].items.map(({ id }) => id),
    ['rpc-user', 'call-earlier', 'exec-command', 'rpc-image', 'call-later', 'rpc-final'],
  );
});

test('missing native message projection never pairs repeated text to a different position', async (t) => {
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      ...reply('native-first', 'commentary'),
      ...reply('native-second', 'final_answer'),
    ],
    [user('rpc-user'), agent('rpc-only')],
  );
  const projected = await new LegacyHistory(f.home).project(f.thread);
  assert.equal(projected.turns[0].items[1].sourceMessageId, undefined);
  assert.equal(projected.turns[0].items[1].phase, undefined);
});

test('exact native assistant identity recovers phase even when the RPC ordered projection is partial', async (t) => {
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      ...reply('native-first', 'commentary'),
      ...reply('native-second', 'final_answer'),
    ],
    [user('rpc-user'), { ...agent('rpc-partial'), sourceMessageId: 'native-first' }],
  );
  const projected = await new LegacyHistory(f.home).project(f.thread);
  assert.equal(projected.turns[0].items[1].sourceMessageId, 'native-first');
  assert.equal(projected.turns[0].items[1].phase, 'commentary');
});

test('unpaired results, foreign-turn results, and incomplete lines cannot complete the wrong call', async (t) => {
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      toolCall('pending'),
      output('other-id'),
    ],
    [user('rpc-user')],
  );
  const projected = await new LegacyHistory(f.home).project(f.thread);
  const item = projected.turns[0].items.find(({ id }) => id === 'pending');
  assert.ok(item);
  assert.equal(item.status, undefined);
  assert.equal(item.contentItems, undefined);
  assert.equal(item.completedAtMs, undefined);
  await writeFile(
    f.path,
    [
      row('session_meta', { id: 'sample' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn' }),
      toolCall('pending'),
      row('event_msg', { type: 'task_complete', turn_id: 'turn' }),
      row('event_msg', { type: 'task_started', turn_id: 'other' }),
      output('pending'),
    ].join('\n') +
      '\n' +
      output('pending'),
  );
  const fresh = await new LegacyHistory(f.home).project(f.thread);
  assert.equal(fresh.turns[0].items.find(({ id }) => id === 'pending')?.status, undefined);
});

test('custom exec retains plan/image/body facts across fresh adapter expansion', async (t) => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==';
  const input = 'console.log("long script");\n'.repeat(70);
  const body = 'large generic output\n'.repeat(90);
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', message: 'Start' }),
      row('response_item', {
        type: 'function_call',
        name: 'update_plan',
        call_id: 'plan-call',
        arguments: JSON.stringify({ plan: [{ step: 'Inspect', status: 'in_progress' }] }),
      }),
      row('event_msg', { type: 'plan_update', plan: [{ step: 'Inspect', status: 'in_progress' }] }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'plan-call',
        output: 'Plan updated',
      }),
      toolCall('media-call', input),
      row(
        'response_item',
        {
          type: 'custom_tool_call_output',
          call_id: 'media-call',
          output: [
            { type: 'input_text', text: 'Script completed\nWall time 2 seconds\nOutput: \n' },
            { type: 'input_text', text: body },
            { type: 'input_image', image_url: 'data:image/png;base64,' + png },
          ],
        },
        finish,
      ),
      ...reply('native-comment', 'commentary'),
    ],
    [user('rpc-user'), agent('rpc-comment')],
  );
  const detail = await f.adapter().read('sample', { toolBodies: 'on-demand' });
  assert.equal(detail.messages.filter((m) => m.presentation?.kind === 'plan').length, 1);
  const command = detail.messages.find((m) => m.id === 'turn/media-call')?.presentation;
  assert.ok(command?.kind === 'tool' && command.bodyRef);
  assert.equal(command.status, 'completed');
  assert.equal(command.command?.text, input.slice(0, 160) + '…');
  assert.equal(command.output, undefined);
  const attachment = detail.messages.find(
    (m) => m.presentation?.kind === 'attachment',
  )?.presentation;
  assert.ok(attachment?.kind === 'attachment' && attachment.imageKey);
  const fresh = f.adapter();
  const expanded = await fresh.readToolBody!('sample', command.bodyRef);
  assert.equal(expanded.body.command?.text, input);
  assert.equal(expanded.body.input, input);
  assert.ok(Array.isArray(expanded.body.output));
  assert.equal(expanded.body.output[1].text, body);
  assert.deepEqual(
    Buffer.from(await fresh.readImage!('sample', attachment.imageKey)),
    Buffer.from(png, 'base64'),
  );
  assert.doesNotMatch(JSON.stringify(detail.messages), new RegExp(png.slice(0, 24)));
  assert.equal(detail.messages.at(-1)?.phase, 'commentary');
});

test('a modern commentary-only segment does not fabricate phases for missing final or commentary facts', () => {
  const messages = history({
    id: 'sample',
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    historyMode: 'legacy',
    status: { type: 'notLoaded' },
    turns: [
      {
        id: 'turn',
        status: 'completed',
        items: [
          user('user'),
          { ...agent('commentary', 'Working'), phase: 'commentary' },
          agent('unknown-before-tool', 'Missing commentary'),
          { id: 'tool', type: 'dynamicToolCall', tool: 'lookup' },
          agent('unknown-closing', 'Missing final'),
          user('steer', 'Steer'),
          { ...agent('explicit-final', 'Done'), phase: 'final_answer' },
        ],
      },
    ],
  });
  assert.deepEqual(
    messages.filter((m) => m.role === 'assistant').map(({ phase }) => phase),
    ['commentary', undefined, undefined, 'final_answer'],
  );
});

test('legacy steers use exact client IDs and event times after replay and a cold read', async (t) => {
  const later = '2026-01-02T03:04:06.000Z';
  const image = { type: 'image', url: 'data:image/png;base64,QUJD' };
  const input = (id: string, clientId: string, count: number) => ({
    ...user(id),
    clientId,
    content: [...user(id).content, ...Array.from({ length: count }, () => image)],
  });
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'first', message: 'Start' }),
      row(
        'event_msg',
        { type: 'user_message', client_id: 'second', message: 'Start', images: ['one', 'two'] },
        later,
      ),
      row(
        'event_msg',
        { type: 'agent_message', message: 'Same reply', phase: 'commentary' },
        finish,
      ),
      row(
        'response_item',
        {
          type: 'message',
          id: 'msg_reply',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Same reply' }],
        },
        finish,
      ),
    ],
    [input('item-1', 'first', 0), input('item-2', 'second', 2), agent('item-3')],
  );
  f.thread.turns[0].startedAt = Date.parse(start) / 1000;
  for (const adapter of [f.adapter(), f.adapter()]) {
    const detail = await adapter.read('sample', { recentTurns: 1 });
    assert.deepEqual(
      detail.messages.map((m) => [m.sourceMessageId, m.at]),
      [
        ['first', start],
        ['second', later],
        ['second', later],
        ['second', later],
        ['msg_reply', finish],
      ],
    );
  }
  const partial = {
    ...f.thread,
    turns: [{ ...f.thread.turns[0], items: [input('item-1', 'second', 2), agent('item-2')] }],
  };
  const messages = history(await new LegacyHistory(f.home).project(partial));
  assert.equal(messages[0].at, later);
  assert.equal(messages.at(-1)?.sourceMessageId, 'item-2');
  assert.equal(messages.at(-1)?.at, undefined);
});

test('a pending RPC output cannot move the next input’s recorded tools into the previous exchange', async (t) => {
  const first = { ...user('u1'), clientId: 'first' };
  const second = { ...user('u2'), clientId: 'second' };
  const pending = { ...agent('msg_pending', ''), startedAtMs: Date.parse(start) };
  const f = await fixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'first', message: 'Start' }),
      row('event_msg', { type: 'user_message', client_id: 'second', message: 'Start' }),
      toolCall('later'),
      output('later'),
    ],
    [first, pending],
  );
  const read = async () =>
    (await new LegacyHistory(f.home).project(f.thread)).turns[0].items.map((i) => i.id);
  assert.deepEqual(await read(), ['u1', 'msg_pending']);
  f.thread.turns[0].items.push(second);
  assert.deepEqual(await read(), ['u1', 'msg_pending', 'u2', 'later']);
  f.thread.turns[0].items = [first, second];
  assert.deepEqual(await read(), ['u1', 'u2', 'later']);
});

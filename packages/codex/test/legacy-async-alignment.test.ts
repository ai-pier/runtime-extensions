import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LiveMessage } from '@ai-pier/core';
import { projectLiveTranscript } from '@ai-pier/core/live';
import { createCodexAdapter } from '../src/index.ts';
import { LegacyHistory } from '../src/legacy.ts';
import { readLegacyHistory } from '../src/legacy-reader.ts';
import type { FullThread } from '../src/protocol.ts';
import { readCodexRolloutProse } from '../src/rollout-prose-reader.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const t0 = '2026-01-02T03:04:05.000Z';
const t1 = '2026-01-02T03:04:06.000Z';
const t2 = '2026-01-02T03:04:07.000Z';
const t3 = '2026-01-02T03:04:08.000Z';
const t4 = '2026-01-02T03:04:09.000Z';
const t5 = '2026-01-02T03:04:10.000Z';
const t6 = '2026-01-02T03:04:11.000Z';
const t7 = '2026-01-02T03:04:12.000Z';

const row = (type: string, payload: unknown, timestamp = t0) =>
  JSON.stringify({ timestamp, type, payload });

const userItem = (id: string, text: string, clientId?: string) => ({
  id,
  type: 'userMessage',
  ...(clientId ? { clientId } : {}),
  content: [{ type: 'text', text }],
});

const agentItem = (
  id: string,
  text: string,
  extra?: Partial<{
    delivery: string;
    phase: 'commentary' | 'final_answer';
    sourceMessageId: string;
    startedAtMs: number;
    questions: { title: string; options?: string[] }[];
  }>,
) => ({
  id,
  type: 'agentMessage',
  text,
  ...extra,
});

const assistantPair = (
  id: string,
  text: string,
  phase: 'commentary' | 'final_answer',
  timestamp: string,
) => [
  row('event_msg', { type: 'agent_message', message: text, phase }, timestamp),
  row(
    'response_item',
    {
      type: 'message',
      role: 'assistant',
      id,
      phase,
      content: [{ type: 'output_text', text }],
    },
    timestamp,
  ),
];

const sendAsyncNotice = (callId: string, text: string, timestamp: string) => [
  row(
    'response_item',
    {
      type: 'function_call',
      name: 'send_message_to_user_async',
      call_id: callId,
      arguments: JSON.stringify({ message: text }),
    },
    timestamp,
  ),
  row(
    'event_msg',
    {
      type: 'agent_message',
      delivery: 'async',
      phase: 'final_answer',
      message: text,
    },
    timestamp,
  ),
  row(
    'response_item',
    {
      type: 'function_call_output',
      call_id: callId,
      output: '{"delivered":true}',
    },
    timestamp,
  ),
];

const execTool = (callId: string, input: string, timestamp: string) => [
  row(
    'response_item',
    {
      type: 'custom_tool_call',
      call_id: callId,
      name: 'exec',
      input,
    },
    timestamp,
  ),
  row(
    'response_item',
    {
      type: 'custom_tool_call_output',
      call_id: callId,
      output: [
        { type: 'input_text', text: 'Script completed\nWall time 1 seconds\nOutput: \n' },
        { type: 'input_text', text: 'ok' },
      ],
    },
    timestamp,
  ),
];

async function createLegacyFixture(
  t: TestContext,
  records: string[],
  items: FullThread['turns'][number]['items'],
  options?: { status?: string; historyMode?: 'legacy' | 'paginated'; closed?: boolean },
) {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-async-align-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const path = join(home, 'sessions', 'rollout-async-sample.jsonl');
  const lines = [
    row('session_meta', { id: 'sample' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    ...records,
    ...(options?.closed
      ? [row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }, t7)]
      : []),
  ];
  await writeFile(path, lines.join('\n') + '\n', 'utf8');
  const turnStatus = options?.status ?? 'inProgress';
  const thread: FullThread = {
    id: 'sample',
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    path,
    historyMode: options?.historyMode ?? 'legacy',
    status: { type: turnStatus === 'inProgress' ? 'active' : 'idle' },
    turns: [{ id: 'turn-1', status: turnStatus, items }],
  };
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/loaded/list') {
          return { data: turnStatus === 'inProgress' ? ['sample'] : [] };
        }
        return paginatedFixture(method, params, thread) ?? { thread };
      },
    },
  });
  t.after(() => adapter.close?.());
  return { home, path, thread, adapter };
}

test('active legacy turn with send_message_to_user_async and multiple steers recovers all msg_* IDs, supersedes live_items without duplicates, and preserves prose', async (t) => {
  const asyncText = 'Milestone reached: patches applied cleanly.';
  const f = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Start task' }, t0),
      ...assistantPair('msg_c1', 'Inspecting repository files.', 'commentary', t1),
      ...sendAsyncNotice('call_notify_1', asyncText, t2),
      ...execTool('call_exec_1', 'echo verify', t2),
      ...assistantPair('msg_c2', 'Verification script finished.', 'commentary', t3),
      row('event_msg', { type: 'user_message', client_id: 'req-2', message: 'Check tests' }, t4),
      ...assistantPair('msg_c3', 'Running unit tests now.', 'commentary', t5),
      row('event_msg', { type: 'user_message', client_id: 'req-3', message: 'Summarize' }, t6),
      ...assistantPair('msg_f1', 'All checks passed.', 'final_answer', t7),
    ],
    [
      userItem('item-1', 'Start task', 'req-1'),
      agentItem('item-2', 'Inspecting repository files.'),
      agentItem('item-3', asyncText, { delivery: 'async', phase: 'final_answer' }),
      agentItem('item-4', 'Verification script finished.'),
      userItem('item-5', 'Check tests', 'req-2'),
      agentItem('item-6', 'Running unit tests now.'),
      userItem('item-7', 'Summarize', 'req-3'),
      agentItem('item-8', 'All checks passed.'),
    ],
  );

  const detail = await f.adapter.read('sample');
  const assistantMessages = detail.messages.filter((m) => m.role === 'assistant');
  assert.deepEqual(
    assistantMessages.map((m) => [m.text, m.sourceMessageId, m.at, m.phase]),
    [
      ['Inspecting repository files.', 'msg_c1', t1, 'commentary'],
      [asyncText, 'item-3', t2, 'final_answer'],
      ['Verification script finished.', 'msg_c2', t3, 'commentary'],
      ['Running unit tests now.', 'msg_c3', t5, 'commentary'],
      ['All checks passed.', 'msg_f1', t7, 'final_answer'],
    ],
  );

  // Tool emitted after send_message_to_user_async stays anchored between async notice and msg_c2.
  const execIndex = detail.messages.findIndex((m) => m.id === 'turn-1/call_exec_1');
  const asyncIndex = detail.messages.findIndex(
    (m) => m.text === asyncText && m.role === 'assistant',
  );
  const c2Index = detail.messages.findIndex((m) => m.sourceMessageId === 'msg_c2');
  assert.ok(asyncIndex >= 0 && execIndex > asyncIndex && c2Index > execIndex);

  // Live stream rows with native msg_* IDs must be 100% superseded (zero provisional duplicates).
  const livePreviews: LiveMessage[] = [
    {
      id: 'live-1',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_c1',
      text: 'Inspecting repository files.',
      at: t1,
      phase: 'commentary',
    },
    {
      id: 'live-2',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_c2',
      text: 'Verification script finished.',
      at: t3,
      phase: 'commentary',
    },
    {
      id: 'live-3',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-2',
      sourceMessageId: 'msg_c3',
      text: 'Running unit tests now.',
      at: t5,
      phase: 'commentary',
    },
    {
      id: 'live-4',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-3',
      sourceMessageId: 'msg_f1',
      text: 'All checks passed.',
      at: t7,
      phase: 'final_answer',
    },
  ];
  const projected = projectLiveTranscript(detail, livePreviews);
  assert.equal(projected.messages.filter((m) => m.provisional).length, 0);
  assert.equal(projected.pendingOutputs, undefined);
  assert.equal(projected.messages.length, detail.messages.length);

  // readCodexRolloutProse preserves send_message_to_user_async alongside ordinary prose.
  const prose = await readCodexRolloutProse(f.path, 'sample', { recentTurns: 10 });
  assert.ok(prose);
  assert.deepEqual(
    prose.messages.map((m) => [m.role, m.text, m.phase]),
    [
      ['user', 'Start task', undefined],
      ['assistant', 'Inspecting repository files.', 'commentary'],
      ['assistant', asyncText, 'final_answer'],
      ['assistant', 'Verification script finished.', 'commentary'],
      ['user', 'Check tests', undefined],
      ['assistant', 'Running unit tests now.', 'commentary'],
      ['user', 'Summarize', undefined],
      ['assistant', 'All checks passed.', 'final_answer'],
    ],
  );
});

test('send_message_to_user_async never binds to a subsequent unrelated assistant response_item or merges with identical prose', async (t) => {
  const sameText = 'Repeated update text';
  const f = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Go' }, t0),
      row(
        'event_msg',
        { type: 'agent_message', delivery: 'async', phase: 'final_answer', message: sameText },
        t1,
      ),
      // Deliberately omit function_call_output so an unrelated response_item follows directly.
      row(
        'response_item',
        {
          type: 'message',
          role: 'assistant',
          id: 'msg_unrelated',
          phase: 'commentary',
          content: [{ type: 'output_text', text: sameText }],
        },
        t2,
      ),
      ...assistantPair('msg_real', sameText, 'commentary', t3),
    ],
    [
      userItem('item-1', 'Go', 'req-1'),
      agentItem('item-2', sameText, { delivery: 'async', phase: 'final_answer' }),
      agentItem('item-3', sameText),
    ],
    { status: 'completed', closed: true },
  );

  const turns = await readLegacyHistory(f.path, 'sample', 1_000_000);
  const facts = turns.get('turn-1');
  assert.ok(facts);
  assert.equal(facts.chat.length, 3);
  assert.equal(facts.chat[1].type, 'agentMessage');
  assert.equal(facts.chat[1].type === 'agentMessage' ? facts.chat[1].id : 'wrong', undefined);
  assert.equal(facts.chat[2].type === 'agentMessage' ? facts.chat[2].id : 'wrong', 'msg_real');

  const prose = await readCodexRolloutProse(f.path, 'sample', { recentTurns: 10 });
  assert.ok(prose);
  // The async notification stays distinct and does not swallow the following response_item or normal pair.
  assert.equal(
    prose.messages.filter((m) => m.role === 'assistant' && m.text === sameText).length,
    3,
  );
});

test('request_user_input_async preserves question cards and legacyQuestionIds alongside send_message_to_user_async', async (t) => {
  const prompts = [{ title: 'Pick strategy', options: ['Fast', 'Thorough'] }];
  const questionText = 'Pick strategy\n- Fast\n- Thorough';
  const asyncNotice = 'Background step finished.';
  const f = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Plan work' }, t0),
      ...assistantPair('msg_before', 'Analyzing options.', 'commentary', t1),
      row(
        'response_item',
        {
          type: 'function_call',
          name: 'request_user_input_async',
          call_id: 'call_question_1',
          arguments: JSON.stringify({ questions: prompts }),
        },
        t2,
      ),
      row(
        'event_msg',
        {
          type: 'agent_message',
          delivery: 'async',
          questions: prompts,
          phase: 'final_answer',
          message: questionText,
        },
        t2,
      ),
      row(
        'response_item',
        { type: 'function_call_output', call_id: 'call_question_1', output: 'accepted' },
        t2,
      ),
      ...sendAsyncNotice('call_notify_1', asyncNotice, t3),
      ...assistantPair('msg_after', 'Continuing with safe defaults.', 'commentary', t4),
    ],
    [
      userItem('item-1', 'Plan work', 'req-1'),
      agentItem('item-2', 'Analyzing options.'),
      agentItem('item-3', questionText, {
        delivery: 'async',
        questions: prompts,
        phase: 'final_answer',
      }),
      agentItem('item-4', asyncNotice, { delivery: 'async', phase: 'final_answer' }),
      agentItem('item-5', 'Continuing with safe defaults.'),
    ],
  );

  const detail = await f.adapter.read('sample');
  assert.equal(detail.pendingQuestions?.length, 1);
  assert.equal(
    detail.pendingQuestions?.[0].questions[0].id,
    '["request_user_input_async","call_question_1",0]',
  );
  assert.equal(
    detail.messages.some(
      (m) => m.presentation?.kind === 'tool' && m.text === 'request_user_input_async',
    ),
    false,
  );
  const plainAssistants = detail.messages.filter((m) => m.role === 'assistant' && !m.presentation);
  assert.deepEqual(
    plainAssistants.map((m) => [m.text, m.sourceMessageId, m.phase]),
    [
      ['Analyzing options.', 'msg_before', 'commentary'],
      ['Pick strategy', 'call_question_1', 'final_answer'],
      [asyncNotice, 'item-4', 'final_answer'],
      ['Continuing with safe defaults.', 'msg_after', 'commentary'],
    ],
  );
});

test('active turn with trailing empty placeholder, multi-steer placeholders, and in-flight tail preserves committed msg_* IDs without duplicating live previews', async (t) => {
  // 4a: Single segment with trailing empty agentMessage placeholder + live previews (2 persisted + 1 genuinely in-flight).
  const f1 = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Investigate' }, t0),
      ...assistantPair('msg_1', 'First commentary.', 'commentary', t1),
      ...execTool('call_between', 'echo mid', t1),
      ...assistantPair('msg_2', 'Second commentary.', 'commentary', t2),
    ],
    [
      userItem('item-1', 'Investigate', 'req-1'),
      agentItem('item-2', 'First commentary.'),
      agentItem('item-3', 'Second commentary.'),
      agentItem('msg_3', ''),
    ],
  );
  const detail1 = await f1.adapter.read('sample');
  assert.deepEqual(
    detail1.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => [m.text, m.sourceMessageId, m.at, m.phase]),
    [
      ['First commentary.', 'msg_1', t1, 'commentary'],
      ['Second commentary.', 'msg_2', t2, 'commentary'],
    ],
  );
  // Tool between msg_1 and msg_2 must still be placed between them during the active turn.
  const idxMsg1 = detail1.messages.findIndex((m) => m.sourceMessageId === 'msg_1');
  const idxTool = detail1.messages.findIndex((m) => m.id === 'turn-1/call_between');
  const idxMsg2 = detail1.messages.findIndex((m) => m.sourceMessageId === 'msg_2');
  assert.ok(idxMsg1 >= 0 && idxTool > idxMsg1 && idxMsg2 > idxTool);

  const live1 = projectLiveTranscript(detail1, [
    {
      id: 'live-msg-1',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_1',
      text: 'First commentary.',
      at: t1,
      phase: 'commentary',
    },
    {
      id: 'live-msg-2',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_2',
      text: 'Second commentary.',
      at: t2,
      phase: 'commentary',
    },
    {
      id: 'live-msg-3',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_3',
      text: 'Streaming third message...',
      at: t3,
      phase: 'commentary',
    },
  ]);
  const provisional1 = live1.messages.filter((m) => m.provisional);
  assert.deepEqual(
    provisional1.map((m) => m.text),
    ['Streaming third message...'],
  );

  // 4b: Multiple steers where earlier segment has an abandoned empty placeholder,
  // current tail segment has an uncommitted non-empty draft, and a brand-new steer just arrived in RPC.
  const f2 = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Step 1' }, t0),
      ...assistantPair('msg_s1', 'Done step 1.', 'commentary', t1),
      row('event_msg', { type: 'user_message', client_id: 'req-2', message: 'Step 2' }, t2),
      ...assistantPair('msg_s2', 'Done step 2.', 'commentary', t3),
    ],
    [
      userItem('item-1', 'Step 1', 'req-1'),
      agentItem('item-2', 'Done step 1.'),
      agentItem('item-abandoned', ''),
      userItem('item-3', 'Step 2', 'req-2'),
      agentItem('item-4', 'Done step 2.'),
      agentItem('item-5', 'Unflushed RPC reply'),
      userItem('item-6', 'Step 3', 'req-3'),
      agentItem('item-7', ''),
    ],
  );
  const detail2 = await f2.adapter.read('sample');
  assert.deepEqual(
    detail2.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => [m.text, m.sourceMessageId, m.at, m.phase]),
    [
      ['Done step 1.', 'msg_s1', t1, 'commentary'],
      ['Done step 2.', 'msg_s2', t3, 'commentary'],
      ['Unflushed RPC reply', 'item-5', undefined, undefined],
    ],
  );

  // 4c: Rollout flushed msg_r2 right before RPC updated the trailing empty placeholder:
  // committed msg_r1 still aligns whether the empty placeholder uses a synthetic or native ID.
  const f3Synthetic = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Race check' }, t0),
      ...assistantPair('msg_r1', 'Committed first.', 'commentary', t1),
      ...assistantPair('msg_r2', 'Flushed second.', 'commentary', t2),
    ],
    [
      userItem('item-1', 'Race check', 'req-1'),
      agentItem('item-2', 'Committed first.'),
      agentItem('item-3', ''),
    ],
  );
  const projected3Synthetic = await new LegacyHistory(f3Synthetic.home).project(f3Synthetic.thread);
  assert.equal(projected3Synthetic.turns[0].items[1].sourceMessageId, 'msg_r1');
  assert.equal(projected3Synthetic.turns[0].items[2].sourceMessageId, undefined);

  const f3Native = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Race check' }, t0),
      ...assistantPair('msg_r1', 'Committed first.', 'commentary', t1),
      ...assistantPair('msg_r2', 'Flushed second.', 'commentary', t2),
    ],
    [
      userItem('item-1', 'Race check', 'req-1'),
      agentItem('item-2', 'Committed first.'),
      agentItem('msg_r2', ''),
    ],
  );
  const detail3Native = await f3Native.adapter.read('sample');
  assert.deepEqual(
    detail3Native.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => [m.text, m.sourceMessageId]),
    [['Committed first.', 'msg_r1']],
  );
  const live3Native = projectLiveTranscript(detail3Native, [
    {
      id: 'live-r1',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_r1',
      text: 'Committed first.',
      at: t1,
      phase: 'commentary',
    },
    {
      id: 'live-r2',
      turnId: 'turn-1',
      anchor: 'turn',
      inputId: 'req-1',
      sourceMessageId: 'msg_r2',
      text: 'Flushed second.',
      at: t2,
      phase: 'commentary',
    },
  ]);
  assert.deepEqual(
    live3Native.messages.filter((m) => m.provisional).map((m) => m.text),
    ['Flushed second.'],
  );
});

test('paginated plan projection aligns chatOffset symmetrically across send_message_to_user_async and request_user_input_async', async (t) => {
  const prompts = [{ title: 'Proceed?', options: ['Yes', 'No'] }];
  const f = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Build plan' }, t0),
      row(
        'event_msg',
        {
          type: 'agent_message',
          delivery: 'async',
          questions: prompts,
          message: 'Proceed?\n- Yes\n- No',
        },
        t1,
      ),
      ...sendAsyncNotice('call_notify_1', 'Starting implementation', t2),
      row(
        'response_item',
        {
          type: 'function_call',
          call_id: 'plan-1',
          name: 'update_plan',
          arguments: JSON.stringify({
            plan: [{ step: 'Verify alignment', status: 'in_progress' }],
          }),
        },
        t3,
      ),
      row(
        'response_item',
        { type: 'function_call_output', call_id: 'plan-1', output: 'Plan updated' },
        t3,
      ),
      row('event_msg', { type: 'agent_message', message: 'All done.' }, t4),
    ],
    [
      userItem('u1', 'Build plan', 'req-1'),
      agentItem('q1', 'Proceed?\n- Yes\n- No', { delivery: 'async', questions: prompts }),
      agentItem('a-async', 'Starting implementation', {
        delivery: 'async',
        phase: 'final_answer',
      }),
      agentItem('a-final', 'All done.'),
    ],
    { historyMode: 'paginated', status: 'completed', closed: true },
  );

  const projected = await new LegacyHistory(f.home).project(f.thread);
  assert.deepEqual(
    projected.turns[0].items.map((item) => item.id),
    ['u1', 'q1', 'a-async', 'plan-1', 'a-final'],
  );
});

test('misaligned or conflicting active-turn snapshots never misbind sourceMessageId', async (t) => {
  // 6a: Text mismatch (rollout missed an earlier reply) must not bind msg_2 to First.
  const fText = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Go' }, t0),
      ...assistantPair('msg_2', 'Second message', 'commentary', t2),
    ],
    [
      userItem('item-1', 'Go', 'req-1'),
      agentItem('item-2', 'First message'),
      agentItem('item-3', 'Second message'),
    ],
  );
  const pText = await new LegacyHistory(fText.home).project(fText.thread);
  assert.equal(pText.turns[0].items[1].sourceMessageId, undefined);
  assert.equal(pText.turns[0].items[2].sourceMessageId, undefined);

  // 6b: Conflicting explicit phase on identical text must not bind.
  const fPhase = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Go' }, t0),
      ...assistantPair('msg_2', 'Same text', 'commentary', t2),
    ],
    [
      userItem('item-1', 'Go', 'req-1'),
      agentItem('item-2', 'Same text', { phase: 'final_answer' }),
      agentItem('item-3', 'Same text', { phase: 'commentary' }),
    ],
  );
  const pPhase = await new LegacyHistory(fPhase.home).project(fPhase.thread);
  assert.equal(pPhase.turns[0].items[1].sourceMessageId, undefined);

  // 6c: Rollout has more assistant messages than RPC in the same segment -> never guess.
  const fMoreRollout = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Go' }, t0),
      ...assistantPair('msg_1', 'Same text', 'commentary', t1),
      ...assistantPair('msg_2', 'Same text', 'final_answer', t2),
    ],
    [userItem('item-1', 'Go', 'req-1'), agentItem('item-2', 'Same text')],
  );
  const pMoreRollout = await new LegacyHistory(fMoreRollout.home).project(fMoreRollout.thread);
  assert.equal(pMoreRollout.turns[0].items[1].sourceMessageId, undefined);
  assert.equal(pMoreRollout.turns[0].items[1].phase, undefined);

  // 6d: Native ID explicitly claimed by a later RPC item cannot be stolen by an earlier item.
  const fClaimed = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'Go' }, t0),
      ...assistantPair('msg_1', 'Same text', 'commentary', t1),
    ],
    [
      userItem('item-1', 'Go', 'req-1'),
      agentItem('item-2', 'Same text'),
      agentItem('msg_1', 'Same text'),
    ],
  );
  const pClaimed = await new LegacyHistory(fClaimed.home).project(fClaimed.thread);
  assert.equal(pClaimed.turns[0].items[1].sourceMessageId, undefined);
  assert.equal(pClaimed.turns[0].items[2].sourceMessageId, 'msg_1');

  // 6e: Closed earlier segment with unexpected non-empty extra item does not bind its assistants,
  // while a later segment anchored by a unique clientId still aligns cleanly.
  const fClosedDiverge = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'One' }, t0),
      ...assistantPair('msg_1', 'Alpha', 'commentary', t1),
      row('event_msg', { type: 'user_message', client_id: 'req-2', message: 'Two' }, t2),
      ...assistantPair('msg_2', 'Gamma', 'commentary', t3),
    ],
    [
      userItem('item-1', 'One', 'req-1'),
      agentItem('item-2', 'Alpha'),
      agentItem('item-3', 'Unexpected extra non-empty'),
      userItem('item-4', 'Two', 'req-2'),
      agentItem('item-5', 'Gamma'),
    ],
  );
  const pClosedDiverge = await new LegacyHistory(fClosedDiverge.home).project(
    fClosedDiverge.thread,
  );
  assert.equal(pClosedDiverge.turns[0].items[1].sourceMessageId, undefined);
  assert.equal(pClosedDiverge.turns[0].items[2].sourceMessageId, undefined);
  assert.equal(pClosedDiverge.turns[0].items[4].sourceMessageId, 'msg_2');

  // 6f: Missing earlier rollout segment in RPC must not align later segment.
  const fMissingHead = await createLegacyFixture(
    t,
    [
      row('event_msg', { type: 'user_message', client_id: 'req-1', message: 'One' }, t0),
      row('event_msg', { type: 'user_message', client_id: 'req-2', message: 'Two' }, t1),
      ...assistantPair('msg_tail', 'Reply', 'commentary', t2),
    ],
    [userItem('item-1', 'Two', 'req-2'), agentItem('item-2', 'Reply')],
  );
  const pMissingHead = await new LegacyHistory(fMissingHead.home).project(fMissingHead.thread);
  assert.equal(pMissingHead.turns[0].items[1].sourceMessageId, undefined);
});

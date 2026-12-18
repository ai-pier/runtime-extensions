import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type NativeChange } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

test('Agy live ACP update_steps and plan updates notify observers, survive overlay before/after disk flush, and deduplicate once persisted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-plan-'));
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

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') return promptDone;
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => observed.push(change));
  t.after(stopObserve);

  const receipt = await adapter.create!(work, 'Plan live task');
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.turnId, undefined);
  const initialDetail = await adapter.read(sid);
  const controlTurnId = initialDetail.interruptibleTurnId!;
  assert.ok(controlTurnId);
  observed.length = 0;

  // 1. Live update_steps before transcript_full.jsonl exists.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'live-steps-1',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Inspect', status: 'in_progress' },
            { title: 'Ship', status: 'pending' },
          ],
        },
      },
    },
  });
  assert.ok(observed.some((c) => c.scope === 'messages' && c.changedTurn === controlTurnId));

  const focus = (id: string, text: string) =>
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'update_focus',
          status: 'in_progress',
          rawInput: { focus: text },
        },
      },
    });
  observed.length = 0;
  focus('f1', 'Inspecting');
  assert.ok(observed.some((c) => c.scope === 'messages' && c.changedTurn === controlTurnId));
  const liveOnly = await adapter.read(sid, { recentTurns: 1 });
  assert.equal(liveOnly.session.activity?.focus?.text, 'Inspecting');
  assert.ok(liveOnly.session.activity?.focus?.since);
  assert.equal(liveOnly.latestPlan?.steps[0].text, 'Inspect');
  assert.equal(
    liveOnly.messages.some((m) => m.role === 'tool'),
    false,
  );
  const liveOnlyPlans = liveOnly.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(liveOnlyPlans.length, 1);
  assert.equal(liveOnlyPlans[0].text, '');
  assert.deepEqual(liveOnlyPlans[0].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'in_progress' },
      { text: 'Ship', status: 'pending' },
    ],
  });

  // 2. Disk flushes USER_INPUT first (turn is now flushed), BEFORE update_steps hits disk.
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const userRow = JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-16T03:00:00Z',
    content: '<USER_REQUEST>\nPlan live task\n</USER_REQUEST>',
  });
  await writeFile(join(logsDir, 'transcript_full.jsonl'), userRow + '\n');

  // Native ACP plan update also notifies observers and surfaces over flushed USER_INPUT.
  observed.length = 0;
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect', status: 'done' },
          { content: 'Ship', status: 'in_progress' },
        ],
      },
    },
  });
  assert.ok(observed.some((c) => c.scope === 'messages' && c.changedTurn === controlTurnId));

  const afterUser = await adapter.read(sid);
  assert.deepEqual(afterUser.session.activity?.focus, liveOnly.session.activity?.focus);
  focus('f2', 'Shipping');
  const flushedMidTurn = await adapter.read(sid);
  assert.equal(flushedMidTurn.session.activity?.focus?.text, 'Shipping');
  assert.equal(flushedMidTurn.latestPlan?.steps[1].status, 'in_progress');
  const midTurnPlans = flushedMidTurn.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(midTurnPlans.length, 2);
  assert.deepEqual(midTurnPlans[1].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'completed' },
      { text: 'Ship', status: 'in_progress' },
    ],
  });

  // 3. Once transcript_full.jsonl flushes both step snapshots, overlay deduplicates with zero duplicate cards.
  const persistedRows = [
    userRow,
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-16T03:00:01Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Inspect', status: 'in_progress' },
              { title: 'Ship', status: 'pending' },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-16T03:00:02Z',
      content: 'OK',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-16T03:00:03Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Inspect', status: 'done' },
              { title: 'Ship', status: 'in_progress' },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-16T03:00:04Z',
      content: 'OK',
    }),
  ];
  await writeFile(join(logsDir, 'transcript_full.jsonl'), persistedRows.join('\n') + '\n');

  const dedupedMidTurn = await adapter.read(sid);
  assert.equal(dedupedMidTurn.session.activity?.focus?.text, 'Shipping');
  assert.equal(dedupedMidTurn.messages.filter((m) => m.presentation?.kind === 'plan').length, 2);

  // The file can overtake ACP. Repeating an earlier label must not resurrect its old clock.
  for (const [index, text] of ['Inspecting', 'Shipping', 'Inspecting'].entries()) {
    persistedRows.push(
      JSON.stringify({
        step_index: 5 + index,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: `2026-12-16T03:00:0${5 + index}Z`,
        tool_calls: [{ name: 'update_focus', args: { focus: text } }],
      }),
    );
    await writeFile(join(logsDir, 'transcript_full.jsonl'), persistedRows.join('\n') + '\n');
    const detail = await adapter.read(sid);
    if (!index) assert.equal(detail.session.activity?.focus?.text, 'Shipping');
    else
      assert.deepEqual(detail.session.activity?.focus, {
        text,
        since: `2026-12-16T03:00:0${5 + index}.000Z`,
      });
  }

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
  const completedDetail = await adapter.read(sid);
  assert.equal(completedDetail.session.activity?.focus, undefined);
  assert.equal(completedDetail.messages.filter((m) => m.presentation?.kind === 'plan').length, 2);
});

test('Agy live overlay never appends an older unmatched ACP plan after a newer persisted disk plan', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-plan-order-'));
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

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') return promptDone;
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await adapter.create!(work, 'Verify ordering');

  // ACP sends an early native `plan` (pending), then an `update_steps` tool call (completed).
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'Task A', status: 'pending' }],
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-done',
        name: 'update_steps',
        status: 'completed',
        rawInput: { steps: [{ title: 'Task A', status: 'done' }] },
      },
    },
  });

  // Disk persists USER_INPUT + only the later update_steps (ACP `plan` is never in transcript_full.jsonl).
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T03:10:00Z',
        content: '<USER_REQUEST>\nVerify ordering\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T03:10:01Z',
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: 'Task A', status: 'done' }] } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T03:10:02Z',
        content: 'OK',
      }),
    ].join('\n') + '\n',
  );

  // Latest plan MUST stay completed; the earlier unmatched pending ACP plan must NOT be appended after it.
  const midRead = await adapter.read(sid);
  const plans = midRead.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].presentation, {
    kind: 'plan',
    steps: [{ text: 'Task A', status: 'completed' }],
  });

  // If a newer live plan arrives after the matched disk snapshot, only that newer delta is appended.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-next',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Task A', status: 'done' },
            { title: 'Task B', status: 'in_progress' },
          ],
        },
      },
    },
  });
  const nextRead = await adapter.read(sid);
  const nextPlans = nextRead.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(nextPlans.length, 2);
  assert.deepEqual(nextPlans.at(-1)?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Task A', status: 'completed' },
      { text: 'Task B', status: 'in_progress' },
    ],
  });

  // The file can contain a newer snapshot identical to the first one.
  // Replaying the intervening live plan here would incorrectly reopen Task B.
  const persistedPlan = (step_index: number, steps: { title: string; status: string }[]) =>
    JSON.stringify({
      step_index,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'update_steps', args: { steps } }],
    }) + '\n';
  const complete = { title: 'Task A', status: 'done' };
  await appendFile(
    join(logsDir, 'transcript_full.jsonl'),
    persistedPlan(3, [complete, { title: 'Task B', status: 'in_progress' }]) +
      persistedPlan(4, [complete]),
  );
  const caughtUp = await adapter.read(sid, { recentTurns: 1 });
  assert.deepEqual(caughtUp.latestPlan?.steps, [{ text: 'Task A', status: 'completed' }]);
  assert.equal(caughtUp.messages.filter((m) => m.presentation?.kind === 'plan').length, 3);

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('a persisted steer starts a new focus clock without replaying the previous turn’s checklist', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-progress-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const logs = join(profile, 'brain', sessionId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const file = join(logs, 'transcript_full.jsonl');
  let finish!: (value: unknown) => void;
  const prompt = new Promise((resolve) => {
    finish = resolve;
  });
  let started = false;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') return { sessionId };
    if (method === 'session/prompt' && !started) {
      started = true;
      return prompt;
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    if (method === 'session/close') return {};
    throw Error(method);
  });
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close!());
  const call = (name: string, rawInput: Record<string, unknown>) =>
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          name,
          toolCallId: name,
          status: 'completed',
          rawInput,
        },
      },
    });
  const row = (step_index: number, fields: Record<string, unknown>) =>
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index,
      status: 'DONE',
      created_at: `2026-12-18T00:00:0${step_index}Z`,
      ...fields,
    }) + '\n';
  const pending = { steps: [{ title: 'Review', status: 'pending' }] };
  const first = { focus: 'Reading' };
  // Only the steer has a request ID. It must still bind to the second native input.
  await adapter.create!(profile, 'Start');
  call('update_steps', pending);
  call('update_focus', first);
  await writeFile(
    file,
    row(0, { type: 'USER_INPUT', content: 'Start' }) +
      row(1, {
        tool_calls: [
          { name: 'update_steps', args: pending },
          { name: 'update_focus', args: first },
        ],
      }),
  );
  const running = await adapter.read(sessionId);
  assert.equal(running.session.activity?.focus?.text, 'Reading');
  assert.ok(running.steerableTurnId);
  const requestId = randomUUID();
  const receipt = await adapter.send(sessionId, 'Revise', [], undefined, {
    requestId,
    delivery: { mode: 'steer', turnId: running.steerableTurnId },
  });
  await appendFile(file, row(2, { type: 'USER_INPUT', content: 'Revise' }));
  assert.equal(receipt.clientMessageId, requestId);
  const next = await adapter.read(sessionId, { recentTurns: 1 });
  assert.equal(next.messages[0].sourceMessageId, requestId);
  assert.equal(next.session.activity?.focus, undefined);
  assert.deepEqual(next.latestPlan, running.latestPlan);
  assert.deepEqual(
    next.messages.map((m) => m.role),
    ['user'],
  );
  call('update_focus', { focus: 'Revising' });
  assert.equal((await adapter.read(sessionId)).session.activity?.focus?.text, 'Revising');
  await appendFile(
    file,
    row(3, {
      tool_calls: [
        { name: 'update_focus', args: { focus: 'Revising' } },
        { name: 'update_steps', args: { steps: [{ title: 'Review', status: 'done' }] } },
      ],
    }),
  );
  const changed = await adapter.read(sessionId);
  assert.deepEqual(changed.session.activity?.focus, {
    text: 'Revising',
    since: '2026-12-18T00:00:03.000Z',
  });
  assert.equal(changed.latestPlan?.steps[0].status, 'completed');
  assert.equal(changed.messages.filter((m) => m.presentation?.kind === 'plan').length, 2);
  finish({ stopReason: 'end_turn' });
  await t.waitFor(async () =>
    assert.equal((await adapter.read(sessionId)).session.activity?.state, 'idle'),
  );
});

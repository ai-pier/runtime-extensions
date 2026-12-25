import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAcpAdapter } from '../src/index.ts';
import { buildSnapshotFromAcpUpdates, projectSnapshot } from '../src/core.ts';

test('ACP keeps the latest plan across windows and cold load, with focus only during its own run', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'acp-progress-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const mount = () =>
    createAcpAdapter({
      id: 'acp-progress',
      label: 'Test',
      command: process.execPath,
      args: [fileURLToPath(new URL('./agent.mjs', import.meta.url))],
      stateDir: join(profile, 'state'),
      source: profile,
      env: { XDG_DATA_HOME: join(profile, 'data'), MOCK_CAPS: '{"loadSession":true}' },
    });
  const adapter = mount();
  t.after(() => adapter.close!());
  const { nativeId, turnId } = await adapter.create!(profile, 'progress-hold');
  assert.ok(turnId);
  await t.waitFor(async () =>
    assert.equal((await adapter.read(nativeId)).session.activity?.focus?.text, 'Building assets'),
  );
  const detail = await adapter.read(nativeId, { recentTurns: 1 });
  const { latestPlan } = detail;
  assert.ok(latestPlan);
  assert.equal(latestPlan.turnId, turnId);
  assert.equal(latestPlan.steps[0].text, 'Build');
  assert.ok(detail.session.activity?.focus?.since);
  assert.deepEqual(
    detail.messages.map((m) => m.nativeType),
    ['userMessage', 'plan'],
  );
  const observed = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(observed.detail.session.activity, detail.session.activity);
  assert.deepEqual(observed.detail.latestPlan, latestPlan);
  await adapter.interrupt!(nativeId, turnId);
  await t.waitFor(async () =>
    assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
  );
  assert.equal((await adapter.read(nativeId)).session.activity?.focus, undefined);
  await adapter.send(nativeId, 'continue');
  await t.waitFor(async () =>
    assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
  );
  await adapter.close!();
  const cold = mount();
  t.after(() => cold.close!());
  const head = await cold.read(nativeId, { recentTurns: 1 });
  assert.ok(head.history?.before);
  assert.ok(head.messages.every((m) => m.presentation?.kind !== 'plan'));
  assert.deepEqual(head.latestPlan, latestPlan);
  assert.equal(head.session.activity?.focus, undefined);
  const page = await cold.readHistory!(nativeId, { turns: 1, before: head.history.before });
  assert.deepEqual(page.latestPlan, latestPlan);
  assert.ok(page.messages.every((m) => m.role !== 'tool'));
});

test('ACP observation carries a superseding steps tool outside the delta without reusing an earlier focus', () => {
  const input = {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'Continue' },
  };
  const snapshot = buildSnapshotFromAcpUpdates('session', [
    input,
    { sessionUpdate: 'plan', entries: [{ content: 'Prepare', status: 'pending' }] },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'one',
      name: 'update_steps',
      rawInput: { steps: [{ title: 'Prepare', status: 'done' }] },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'two',
      name: 'update_focus',
      rawInput: { focus: 'Earlier' },
    },
    input,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'two',
      title: 'update_focus',
      status: 'failed',
      rawInput: { focus: 'Failed' },
    },
  ]);
  const { page, activity } = projectSnapshot(
    'session',
    snapshot,
    { state: 'running' },
    {
      observe: {
        checkpoint: snapshot.ranges.map(({ id, revision }) => ({ id, revision })),
        changedTurns: [],
        rewritten: false,
      },
    },
  );
  assert.deepEqual(page.latestPlan?.steps, [{ text: 'Prepare', status: 'completed' }]);
  assert.equal(activity.focus, undefined);
  assert.deepEqual(
    page.messages.map((m) => m.nativeType),
    ['userMessage', 'toolCall'],
  );
});

test('ACP updates replace a running question in place and keep the answers inline', () => {
  const start = [
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Choose' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'ask',
      name: 'ask_question',
      status: 'in_progress',
      rawInput: {
        questions: [
          { question: 'Features?', options: ['One, two', 'Three'], is_multi_select: true },
          { question: 'Notes?' },
        ],
      },
    },
  ];
  const output = {
    output: 'Duration: 1s\nA1: One, two, custom, text\nA2: line 1\nline 2 (write-in)',
  };
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'ask', rawOutput: output };
  const pending = buildSnapshotFromAcpUpdates('s', [...start, update]);
  assert.equal(pending.messages[1].presentation?.kind, 'tool');
  assert.equal(pending.toolBodies.size, 1);
  const finished = [...start, update, { ...update, status: 'completed' }];
  const snapshot = buildSnapshotFromAcpUpdates('s', finished);
  const { page } = projectSnapshot('s', snapshot, { state: 'idle' }, { toolBodies: 'on-demand' });
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[0].phase, 'commentary');
  assert.equal(page.messages[1].id, pending.messages[1].id);
  assert.equal(snapshot.toolBodies.size, 0);
  assert.deepEqual(page.messages[1].presentation, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Features?', answers: ['One, two', 'custom, text'], writeIn: true },
      { question: 'Notes?', answers: ['line 1\nline 2'], writeIn: true },
    ],
  });
  const failed = buildSnapshotFromAcpUpdates('s', [...finished, { ...update, status: 'failed' }]);
  assert.equal(failed.messages[1].presentation?.kind, 'tool');
  assert.equal(failed.toolBodies.size, 1);
});

test('only explicit skips or numbered answers complete an ACP question card', () => {
  const project = (rawOutput: string, status = 'completed') =>
    buildSnapshotFromAcpUpdates('s', [
      {
        sessionUpdate: 'tool_call',
        title: 'ask_question',
        status,
        rawOutput,
        args: { questions: [{ question: 'One?' }, { question: 'Two?' }] },
      },
    ]).messages[0].presentation;
  for (const output of [
    'User declined',
    'User skipped',
    'No answers provided.',
    'A1:\nA2: (skipped)',
  ]) {
    assert.deepEqual(project('Created At: 1\nDuration: 2\n' + output), {
      kind: 'questions',
      status: 'skipped',
      items: ['One?', 'Two?'].map((question) => ({ question, answers: [], skipped: true })),
    });
  }
  for (const output of ['', 'not understood', 'A3: invalid', 'A1: x\nA1: y']) {
    assert.equal(project(output)?.kind, 'tool');
  }
  for (const status of ['failed', 'cancelled', 'pending', 'unknown']) {
    assert.equal(project('A1: Yes', status)?.kind, 'tool');
  }
});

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

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignActiveTurnRanges,
  applyToolBodyMode,
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
} from '../src/store.ts';

test('buildSnapshotFromRows normalizes update_steps to plan, omits toolBodies, and preserves failed/empty calls as tool', () => {
  const snapshot = buildSnapshotFromRows(
    'sess-plan-rows',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T02:00:00Z',
        content: '<USER_REQUEST>\nShip steps support\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:00:01Z',
        content: 'Starting plan.',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Read files', status: 'done' },
                { text: 'Edit adapter', status: 'inProgress' },
                { content: 'Run checks', status: 'todo' },
                { step: 'Skip optional', status: 'skipped' },
                { title: 'Broken probe', status: 'failed' },
                { title: 'Aborted check', status: 'canceled' },
                { title: '   ', status: 'pending' },
              ],
            },
          },
          {
            name: 'default_api.update_steps',
            args: {
              steps: [{ title: 'Invalid call', status: 'pending' }],
            },
          },
          {
            name: 'update_steps',
            args: { steps: [] },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T02:00:02Z',
        content: 'OK',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-16T02:00:03Z',
        content: 'Encountered error: schema mismatch',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T02:00:04Z',
        content: 'OK',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:00:05Z',
        content: 'Finished.',
      },
    ],
    'rev-plan',
    512,
  );

  const planMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-0');
  assert.ok(planMsg);
  assert.equal(planMsg.role, 'assistant');
  assert.equal(planMsg.nativeType, 'plan');
  assert.equal(planMsg.text, '');
  assert.equal(planMsg.at, '2026-12-16T02:00:01.000Z');
  assert.equal(planMsg.completedAt, '2026-12-16T02:00:02.000Z');
  assert.deepEqual(planMsg.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read files', status: 'completed' },
      { text: 'Edit adapter', status: 'in_progress' },
      { text: 'Run checks', status: 'pending' },
      { text: 'Skip optional', status: 'skipped' },
      { text: 'Broken probe', status: 'failed' },
      { text: 'Aborted check', status: 'cancelled' },
    ],
  });
  assert.equal(snapshot.toolBodies.has('turn-0/step-1-tool-0'), false);

  // Failed update_steps must remain a failed tool with toolBody for debugging.
  const failedMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-1');
  assert.ok(failedMsg);
  assert.equal(failedMsg.role, 'tool');
  assert.equal(failedMsg.presentation?.kind, 'tool');
  if (failedMsg.presentation?.kind === 'tool') {
    assert.equal(failedMsg.presentation.status, 'failed');
  }
  assert.equal(snapshot.toolBodies.has('turn-0/step-1-tool-1'), true);

  // Empty steps list must not emit an empty plan.
  const emptyMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-2');
  assert.equal(emptyMsg?.presentation?.kind, 'tool');

  // on-demand tool body mode keeps plan intact.
  const compact = applyToolBodyMode(snapshot.messages, snapshot.toolBodies, 'on-demand');
  assert.deepEqual(
    compact.find((m) => m.id === 'turn-0/step-1-tool-0')?.presentation,
    planMsg.presentation,
  );
});

test('buildSnapshotFromAcpUpdates normalizes update_steps in place, cleans toolBodies, handles failure revert, and fixes ACP plan text', () => {
  const snap = buildSnapshotFromAcpUpdates('sess-acp-plan', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Plan work' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Updating checklist.' },
    },
    // First frame arrives without rawInput -> temporarily occupies toolBodies.
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-1',
      title: 'update_steps',
      status: 'pending',
    },
    // Second frame supplies rawInput -> upgrades in place to plan and deletes placeholder toolBody.
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-1',
      status: 'completed',
      rawInput: {
        steps: [
          { title: 'Inspect', status: 'done' },
          { title: 'Verify', status: 'in_progress' },
        ],
      },
      rawOutput: 'OK',
    },
    // Optimistic plan that later fails on tool_call_update -> reverts in place to failed tool.
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-fail',
      name: 'default_api.update_steps',
      status: 'in_progress',
      rawInput: {
        steps: [{ title: 'Should revert', status: 'pending' }],
      },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-fail',
      status: 'failed',
      rawOutput: 'Validation failed',
    },
    // Native ACP plan event must have empty text and normalized statuses.
    {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Step A', status: 'done' },
        { content: 'Step B', status: 'inProgress' },
        { content: 'Step C', status: 'canceled' },
      ],
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'All done.' },
    },
  ]);

  const upgraded = snap.messages.find((m) => m.id === 'turn-0/steps-1');
  assert.ok(upgraded);
  assert.equal(upgraded.role, 'assistant');
  assert.equal(upgraded.nativeType, 'plan');
  assert.equal(upgraded.text, '');
  assert.deepEqual(upgraded.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'completed' },
      { text: 'Verify', status: 'in_progress' },
    ],
  });
  assert.equal(snap.toolBodies.has('turn-0/steps-1'), false);

  const reverted = snap.messages.find((m) => m.id === 'turn-0/steps-fail');
  assert.ok(reverted);
  assert.equal(reverted.role, 'tool');
  assert.equal(reverted.presentation?.kind, 'tool');
  if (reverted.presentation?.kind === 'tool') {
    assert.equal(reverted.presentation.status, 'failed');
    assert.equal(reverted.presentation.output, 'Validation failed');
  }
  assert.equal(snap.toolBodies.has('turn-0/steps-fail'), true);

  const acpPlan = snap.messages.find((m) => m.id === 'turn-0/plan-6');
  assert.ok(acpPlan);
  assert.equal(acpPlan.role, 'assistant');
  assert.equal(acpPlan.nativeType, 'plan');
  assert.equal(acpPlan.text, '');
  assert.deepEqual(acpPlan.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Step A', status: 'completed' },
      { text: 'Step B', status: 'in_progress' },
      { text: 'Step C', status: 'cancelled' },
    ],
  });

  // Pre-plan commentary stays commentary; post-plan reply stays final_answer.
  const assistantPhases = snap.messages
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => [m.text, m.phase]);
  assert.deepEqual(assistantPhases, [
    ['Updating checklist.', 'commentary'],
    ['All done.', 'final_answer'],
  ]);

  // Cancelled/interrupted update_steps tool call stays a tool (distinct from a cancelled step inside a valid plan).
  const cancelledAcp = buildSnapshotFromAcpUpdates('sess-acp-cancel', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Cancel call' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-cancel',
      name: 'update_steps',
      status: 'in_progress',
      rawInput: { steps: [{ title: 'Never applied', status: 'pending' }] },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-cancel',
      status: 'cancelled',
    },
  ]);
  const cancelledAcpMsg = cancelledAcp.messages.find((m) => m.id === 'turn-0/steps-cancel');
  assert.equal(cancelledAcpMsg?.presentation?.kind, 'tool');
  if (cancelledAcpMsg?.presentation?.kind === 'tool') {
    assert.equal(cancelledAcpMsg.presentation.status, 'interrupted');
  }
  assert.equal(cancelledAcp.toolBodies.has('turn-0/steps-cancel'), true);

  const cancelledRows = buildSnapshotFromRows(
    'sess-rows-cancel',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T02:10:00Z',
        content: '<USER_REQUEST>\nCancel call\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:10:01Z',
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: 'Aborted call', status: 'pending' }] } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'CANCELLED',
        created_at: '2026-12-16T02:10:02Z',
        content: 'Cancelled',
      },
    ],
    'rev-cancel',
    128,
  );
  const cancelledRowMsg = cancelledRows.messages.find((m) => m.id === 'turn-0/step-1-tool-0');
  assert.equal(cancelledRowMsg?.presentation?.kind, 'tool');
  if (cancelledRowMsg?.presentation?.kind === 'tool') {
    assert.equal(cancelledRowMsg.presentation.status, 'interrupted');
  }
});

test('focus is turn-local, preserves tool pairing and failures, and never becomes a tool body', () => {
  const rows = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Check</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-16T01:02:03.123456Z',
      tool_calls: [
        { name: 'default_api.update_focus', args: { focus: '  Checking the build…  ' } },
        { name: 'run_command', args: { CommandLine: 'build' } },
        { name: 'update_focus', args: { focus: 'Rejected' } },
        { name: 'update_focus', args: { focus: '  ' } },
        { name: 'unrelated_update_focus', args: { focus: 'Ignored' } },
      ],
    },
    ...['OK', 'build output', 'Encountered error: denied', 'empty', 'other'].map((content, i) => ({
      step_index: i + 2,
      type: 'GENERIC',
      content,
      status: 'DONE',
    })),
  ];
  const snapshot = buildSnapshotFromRows('session', rows, 'rev', 200);
  assert.deepEqual(snapshot.focus, {
    turnId: 'turn-0',
    position: 1,
    text: 'Checking the build…',
    since: '2026-12-16T01:02:03.123Z',
  });
  assert.equal(snapshot.messages.length, 5);
  assert.equal(snapshot.toolBodies.size, 4);
  assert.equal(snapshot.toolBodies.get('turn-0/step-1-tool-1')?.body.output, 'build output');
  const failed = snapshot.messages[2].presentation;
  assert.ok(failed?.kind === 'tool' && failed.status === 'failed');
  const next = buildSnapshotFromRows(
    'session',
    [...rows, { step_index: 7, type: 'USER_INPUT', content: 'Next' }],
    'new-rev',
    240,
  );
  assert.equal(next.focus, undefined);
});

test('ACP focus updates retain call order and time, retract failed calls and preserve commentary', () => {
  const updates = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Test' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking now.' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'one',
      title: 'api:update_focus',
      receivedAt: '2026-12-16T01:02:03Z',
      status: 'in_progress',
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'one', rawInput: { focus: 'First' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'two',
      name: 'update_focus',
      args: { focus: 'Second' },
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'one', status: 'completed' },
  ];
  const live = buildSnapshotFromAcpUpdates('session', updates);
  assert.equal(live.focus?.text, 'Second');
  assert.equal(live.messages.length, 2);
  assert.equal(live.messages[1].phase, 'commentary');
  assert.equal(live.toolBodies.size, 0);
  const failed = buildSnapshotFromAcpUpdates('session', [
    ...updates,
    { sessionUpdate: 'tool_call_update', toolCallId: 'two', status: 'failed' },
  ]);
  assert.deepEqual(failed.focus, {
    turnId: 'turn-0',
    position: 1,
    text: 'First',
    since: '2026-12-16T01:02:03Z',
  });
  assert.equal(failed.messages.at(-1)?.presentation?.kind, 'tool');
  assert.equal(failed.toolBodies.has('turn-0/two'), true);
});

test('buildSnapshotFromRows settles background GENERIC RUNNING rows, merges mixed tool statuses deterministically, and aligns running activity immutably', () => {
  const settled = buildSnapshotFromRows(
    'sess-bg',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:38:22Z',
        content: '<USER_REQUEST>\nRun background work\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:38:23Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T14:38:24Z',
        content: 'Tool is running as a background task',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'COMPLETED',
        created_at: '2026-12-17T14:39:00Z',
        content: 'Done.',
      },
      // Turn 2 ends on a running background tool, then a new USER_INPUT supersedes it.
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:40:00Z',
        content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:40:01Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T14:40:02Z',
        content: 'Building in background',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:41:00Z',
        content: '<USER_REQUEST>\nThird turn\n</USER_REQUEST>',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'SUCCESS',
        created_at: '2026-12-17T14:41:05Z',
        content: 'All set.',
      },
    ],
    'rev-bg',
    512,
  );
  assert.deepEqual(
    settled.ranges.map((r) => [r.id, r.status]),
    [
      ['turn-0', 'completed'],
      ['turn-4', 'completed'],
      ['turn-7', 'completed'],
    ],
  );

  // alignActiveTurnRanges returns a new running range with distinct revision without mutating cached snapshot.
  const aligned = alignActiveTurnRanges(settled, { state: 'running' });
  assert.equal(aligned.ranges.at(-1)?.status, 'running');
  assert.notEqual(aligned.ranges.at(-1)?.revision, settled.ranges.at(-1)?.revision);
  assert.equal(settled.ranges.at(-1)?.status, 'completed');
  assert.equal(alignActiveTurnRanges(settled, { state: 'idle' }), settled);

  // Mixed RUNNING + CANCELLED in the same PLANNER_RESPONSE batch must resolve identically to interrupted
  // regardless of tool order, and stay interrupted even after a subsequent USER_INPUT.
  for (const pair of [
    ['RUNNING', 'CANCELLED'],
    ['CANCELLED', 'RUNNING'],
  ] as const) {
    const mixed = buildSnapshotFromRows(
      'sess-mixed-' + pair.join('-'),
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-17T15:00:00Z',
          content: '<USER_REQUEST>\nMixed batch\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T15:00:01Z',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'cmd-a' } },
            { name: 'run_command', args: { CommandLine: 'cmd-b' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: pair[0],
          created_at: '2026-12-17T15:00:02Z',
          content: 'out-a',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: pair[1],
          created_at: '2026-12-17T15:00:03Z',
          content: 'out-b',
        },
        {
          step_index: 4,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-17T15:01:00Z',
          content: '<USER_REQUEST>\nNext turn\n</USER_REQUEST>',
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T15:01:05Z',
          content: 'Recovered.',
        },
      ],
      'rev-mixed',
      256,
    );
    assert.deepEqual(
      mixed.ranges.map((r) => [r.id, r.status]),
      [
        ['turn-0', 'interrupted'],
        ['turn-4', 'completed'],
      ],
      `order ${pair.join(' -> ')} must yield identical interrupted status`,
    );
  }
});

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ActivityReader } from '../src/activity.ts';
import type { FullThread, Thread } from '../src/protocol.ts';
import {
  childThreadWaitItems,
  collabCallsFromItems,
  collabCallsFromRolloutRows,
  mergeThreadWaits,
  scanCollabWaits,
} from '../src/waits.ts';

const childA = '11111111-1111-4111-8111-111111111111';
const childB = '22222222-2222-4222-8222-222222222222';

test('parses camelCase collabAgentToolCall items with receiver ids and agent states', () => {
  const calls = collabCallsFromItems([
    {
      type: 'collabAgentToolCall',
      id: 'call-1',
      tool: 'spawnAgent',
      status: 'completed',
      startedAt: '2026-12-18T01:00:00.000Z',
      receiverThreadIds: [childA],
      arguments: { taskName: 'codex_adapter' },
      agentsStates: [{ threadId: childA, status: 'running' }],
    },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.tool, 'spawnAgent');
  assert.deepEqual(calls[0]?.receiverThreadIds, [childA]);
  assert.equal(calls[0]?.label, 'codex_adapter');
  assert.equal(calls[0]?.at, '2026-12-18T01:00:00.000Z');
});

test('parses snake_case collab frames from rollout rows', () => {
  const calls = collabCallsFromRolloutRows([
    {
      type: 'response_item',
      payload: {
        type: 'collab_agent_tool_call',
        tool: 'wait_agent',
        status: 'inProgress',
        receiver_thread_ids: [childB],
        agents_states: { [childB]: { status: 'running' } },
      },
    },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.tool, 'wait_agent');
  assert.deepEqual(calls[0]?.receiverThreadIds, [childB]);
});

test('reads collab-only raw function_call frames without treating shell wait as collab', () => {
  const calls = collabCallsFromRolloutRows([
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'spawn_agent',
        status: 'completed',
        arguments: JSON.stringify({ task_name: 'web_ui', thread_id: childA }),
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'wait',
        status: 'in_progress',
        arguments: JSON.stringify({ cell_id: 'g121:187', yield_time_ms: 1000 }),
      },
    },
  ]);
  assert.equal(calls.length, 2);
  const spawn = scanCollabWaits(calls);
  assert.equal(spawn.length, 1);
  assert.equal(spawn[0]?.id, childA);
  assert.equal(spawn[0]?.label, 'web_ui');
});

test('emits active spawned threads while a blocking wait receipt is open', () => {
  const waits = scanCollabWaits(
    collabCallsFromItems([
      {
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: [childA],
        arguments: { taskName: 'reviewer' },
        startedAt: '2026-12-18T01:00:00.000Z',
      },
      {
        type: 'collabAgentToolCall',
        tool: 'wait',
        status: 'inProgress',
        receiverThreadIds: [childA],
      },
    ]),
  );
  assert.deepEqual(waits, [
    {
      kind: 'thread',
      id: childA,
      label: 'reviewer',
      since: '2026-12-18T01:00:00.000Z',
    },
  ]);
});

test('drops a thread whose wait completed and agent state is inactive', () => {
  const waits = scanCollabWaits(
    collabCallsFromItems([
      { type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: [childA] },
      {
        type: 'collabAgentToolCall',
        tool: 'wait',
        status: 'completed',
        receiverThreadIds: [childA],
        agentsStates: { [childA]: { status: 'completed' } },
      },
    ]),
  );
  assert.deepEqual(waits, []);
});

test('closeAgent removes the thread even if a stale active state remains', () => {
  const waits = scanCollabWaits(
    collabCallsFromItems([
      {
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: [childA],
        agentsStates: { [childA]: { status: 'running' } },
      },
      { type: 'collabAgentToolCall', tool: 'closeAgent', receiverThreadIds: [childA] },
    ]),
  );
  assert.deepEqual(waits, []);
});

test('keeps an active agent visible when no wait receipt was observed yet', () => {
  const waits = scanCollabWaits(
    collabCallsFromItems([
      {
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: [childA],
        agentsStates: [{ threadId: childA, status: 'initializing' }],
      },
    ]),
  );
  assert.equal(waits.length, 1);
  assert.equal(waits[0]?.kind, 'thread');
});

test('child catalog projection only counts active or freshly open notLoaded threads', () => {
  const items = childThreadWaitItems([
    { id: childA, name: 'research', parentThreadId: 'parent', status: { type: 'active' } },
    { id: childB, name: 'done', parentThreadId: 'parent', status: { type: 'idle' } },
    {
      id: '33333333-3333-4333-8333-333333333333',
      parentThreadId: 'parent',
      status: { type: 'notLoaded' },
      fresh: true,
      since: '2026-12-18T02:00:00.000Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      parentThreadId: 'parent',
      status: { type: 'notLoaded' },
      fresh: false,
    },
  ]);
  assert.deepEqual(
    items.map((item) => item.id),
    [childA, '33333333-3333-4333-8333-333333333333'],
  );
  assert.equal(items[0]?.label, 'research');
});

test('mergeThreadWaits dedupes the same actor from collab items and catalog', () => {
  const merged = mergeThreadWaits(
    [{ kind: 'thread', id: childA, label: 'reviewer', since: '2026-12-18T01:00:00.000Z' }],
    [{ kind: 'thread', id: childA, label: 'reviewer', count: 1 }],
    [{ kind: 'thread', id: childB }],
  );
  assert.equal(merged.length, 2);
  const first = merged.find((item) => item.id === childA);
  assert.ok(first);
  assert.equal(first.label, 'reviewer');
  assert.equal(first.since, '2026-12-18T01:00:00.000Z');
});

test('parses PascalCase CollabAgentToolCall rollout rows and Rust enum agents_states', () => {
  const childC = '33333333-3333-4333-8333-333333333333';
  const childD = '44444444-4444-4444-8444-444444444444';
  const calls = collabCallsFromRolloutRows([
    {
      timestamp: '2026-12-23T03:23:03.450Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CollabAgentToolCall',
          tool: 'spawn_agent',
          status: 'completed',
          receiver_thread_ids: [childA, childB, childC, childD],
          agents_states: {
            [childA]: 'pending_init',
            [childB]: 'running',
            [childC]: { completed: 'NO_FINDINGS' },
            [childD]: 'interrupted',
          },
        },
      },
    },
    {
      timestamp: '2026-12-23T03:24:00.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'collaboration__close_agent',
        arguments: JSON.stringify({ thread_id: childA }),
      },
    },
  ]);
  const waits = scanCollabWaits(calls);
  assert.deepEqual(waits, [
    {
      kind: 'thread',
      id: childB,
      since: '2026-12-23T03:23:03.450Z',
    },
  ]);
});

test('ActivityReader does not resurrect stale collab waits on completed large rollouts across list, lookup, and read', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-waits-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions', '2026', '12', '23');
  await mkdir(sessionsDir, { recursive: true });
  const threadId = '01a2a0eb-427e-7d02-806e-4ef7cc9c4984';
  const rolloutPath = join(sessionsDir, `rollout-2026-12-23T11-21-42-${threadId}.jsonl`);
  // Exceed TAIL_BYTES (96 KiB) after the collab call so list() tail scan never sees it,
  // matching the real TraeX/Codex history flapping scenario.
  const padding = 'x'.repeat(120 * 1024);
  const rows = [
    JSON.stringify({
      timestamp: '2026-12-23T03:21:46.134Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1' },
    }),
    JSON.stringify({
      timestamp: '2026-12-23T03:23:03.450Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'turn-1',
        item: {
          type: 'CollabAgentToolCall',
          tool: 'send_input',
          status: 'completed',
          receiver_thread_ids: [childA],
          agents_states: { [childA]: 'running' },
        },
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-23T03:25:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: padding }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-23T03:30:59.680Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1' },
    }),
  ];
  await writeFile(rolloutPath, rows.join('\n') + '\n', 'utf8');

  const header: Thread = {
    id: threadId,
    path: rolloutPath,
    cwd: '/project',
    updatedAt: 1_797_996_659,
    preview: 'review MR',
    status: { type: 'notLoaded' },
  };
  const full: FullThread = {
    ...header,
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        itemsView: 'full',
        items: [
          {
            id: 'call-1',
            type: 'collabAgentToolCall',
            tool: 'sendInput',
            status: 'completed',
            receiverThreadIds: [childA],
            agentsStates: { [childA]: { status: 'running' } },
          },
        ],
      },
    ],
  };

  const reader = new ActivityReader(home);
  const [listed] = await reader.sessions([header]);
  const lookedUp = await reader.session(header);
  const observed = await reader.observe(full);

  assert.deepEqual(listed.activity, { state: 'idle', since: '2026-12-23T03:30:59.680Z' });
  assert.deepEqual(lookedUp.activity, listed.activity);
  assert.deepEqual(observed.activity, listed.activity);

  // Even when loaded as idle (or failed), completed turns never resurrect historical waits.
  const idleObserved = await reader.observe({ ...full, status: { type: 'idle' } });
  assert.deepEqual(idleObserved.activity, listed.activity);
  const failedObserved = await reader.observe({ ...full, status: { type: 'systemError' } });
  assert.deepEqual(failedObserved.activity, { state: 'failed' });
});

test('ActivityReader scopes collab waits to the active turn and keeps catalog waits consistent across list, lookup, and read', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-waits-active-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions', '2026', '12', '31');
  await mkdir(sessionsDir, { recursive: true });
  const parentId = '01a2ca00-0000-7000-8000-000000000001';
  const rolloutPath = join(sessionsDir, `rollout-2026-12-31T04-00-00-${parentId}.jsonl`);
  // Turn 1 left an unclosed collab call and completed; Turn 2 is now open with no collab calls.
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        timestamp: '2026-12-31T04:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-31T04:00:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'CollabAgentToolCall',
            tool: 'spawn_agent',
            status: 'completed',
            receiver_thread_ids: [childA],
            agents_states: { [childA]: 'running' },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-31T04:00:30.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1' },
      }),
      JSON.stringify({
        timestamp: '2026-12-31T04:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const parentHeader: Thread = {
    id: parentId,
    path: rolloutPath,
    cwd: '/project',
    updatedAt: 1_798_689_660,
    preview: 'follow-up',
    status: { type: 'active' },
  };
  const parentFull: FullThread = {
    ...parentHeader,
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        itemsView: 'full',
        items: [
          {
            id: 'call-1',
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            status: 'completed',
            receiverThreadIds: [childA],
            agentsStates: { [childA]: { status: 'running' } },
          },
        ],
      },
      {
        id: 'turn-2',
        status: 'inProgress',
        itemsView: 'full',
        items: [],
      },
    ],
  };

  const reader = new ActivityReader(home);
  const [listedActive] = await reader.sessions([parentHeader]);
  const observedActive = await reader.observe(parentFull);
  assert.deepEqual(listedActive.activity, { state: 'running' });
  assert.deepEqual(observedActive.activity, { state: 'running' });

  // When turn-2 itself spawns childB, observe() reports it, and closing childB in turn-2 clears it
  // even if the rollout tail has not caught up with the close yet.
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        timestamp: '2026-12-31T04:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2' },
      }),
      JSON.stringify({
        timestamp: '2026-12-31T04:01:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-2',
          item: {
            type: 'CollabAgentToolCall',
            tool: 'spawn_agent',
            status: 'completed',
            receiver_thread_ids: [childB],
            agents_states: { [childB]: 'running' },
          },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const withLiveChild = await reader.observe({
    ...parentFull,
    turns: [
      parentFull.turns[0],
      {
        id: 'turn-2',
        status: 'inProgress',
        itemsView: 'full',
        items: [
          {
            id: 'call-2',
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            status: 'completed',
            receiverThreadIds: [childB],
            agentsStates: { [childB]: { status: 'running' } },
          },
        ],
      },
    ],
  });
  assert.equal(withLiveChild.activity.waiting?.length, 1);
  assert.equal(withLiveChild.activity.waiting?.[0]?.id, childB);

  const afterCloseInMemory = await reader.observe({
    ...parentFull,
    turns: [
      parentFull.turns[0],
      {
        id: 'turn-2',
        status: 'inProgress',
        itemsView: 'full',
        items: [
          {
            id: 'call-2',
            type: 'collabAgentToolCall',
            tool: 'spawnAgent',
            status: 'completed',
            receiverThreadIds: [childB],
            agentsStates: { [childB]: { status: 'running' } },
          },
          {
            id: 'call-3',
            type: 'collabAgentToolCall',
            tool: 'closeAgent',
            status: 'completed',
            receiverThreadIds: [childB],
          },
        ],
      },
    ],
  });
  assert.equal(afterCloseInMemory.activity.waiting, undefined);

  // Live catalog children remain consistent across sessions(), session(), and observe(),
  // and clear once the next catalog pass sees the child become idle.
  const idleParent: Thread = { ...parentHeader, path: null, status: { type: 'idle' } };
  const liveChild: Thread = {
    id: childB,
    cwd: '/project',
    updatedAt: 1_798_689_670,
    name: 'worker',
    preview: 'working',
    parentThreadId: parentId,
    status: { type: 'active' },
  };
  const listedWithChild = await reader.sessions([idleParent, liveChild]);
  const parentListed = listedWithChild.find((s) => s.nativeId === parentId)!;
  const parentLookedUp = await reader.session(idleParent);
  const parentObserved = await reader.observe({ ...idleParent, turns: [] } as FullThread);
  assert.deepEqual(parentListed.activity.waiting, [
    { kind: 'thread', count: 1, id: childB, label: 'worker' },
  ]);
  assert.deepEqual(parentLookedUp.activity.waiting, parentListed.activity.waiting);
  assert.deepEqual(parentObserved.activity.waiting, parentListed.activity.waiting);

  const listedAfterChildDone = await reader.sessions([
    idleParent,
    { ...liveChild, status: { type: 'idle' } },
  ]);
  assert.equal(
    listedAfterChildDone.find((s) => s.nativeId === parentId)?.activity.waiting,
    undefined,
  );
  assert.equal(
    (await reader.observe({ ...idleParent, turns: [] } as FullThread)).activity.waiting,
    undefined,
  );
});

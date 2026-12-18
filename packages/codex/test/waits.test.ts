import assert from 'node:assert/strict';
import { test } from 'node:test';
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

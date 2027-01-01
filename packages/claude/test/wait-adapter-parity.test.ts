import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Registration } from '../src/activity.ts';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

const at = '2026-12-18T10:00:00.000Z';
const atMs = Date.parse(at);
const later = '2026-12-18T10:01:00.000Z';

async function setupLiveIdleAdapterSession(t: test.TestContext, prefix: string, pid: number) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const profile = join(root, 'profile');
  const work = join(root, 'work');
  const sessionsDir = join(profile, 'sessions');
  const nativeId = randomUUID();
  const project = join(profile, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(() => {
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfigDir;
  });

  const registration: Registration = { sessionId: nativeId, pid, startedAt: atMs };
  await writeFile(
    join(sessionsDir, `${pid}.json`),
    JSON.stringify({ ...registration, status: 'idle' }),
  );

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: 'claude',
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: async () => ({
      sessions: new Map([[nativeId, [registration]]]),
      reportsStatus: true,
    }),
  });
  t.after(() => adapter.close?.());
  return { work, nativeId, file: join(project, `${nativeId}.jsonl`), adapter };
}

test('Claude adapter projects live idle parent plus background waits in list, lookup and detail', async (t) => {
  const { work, nativeId, file, adapter } = await setupLiveIdleAdapterSession(
    t,
    'pier-claude-wait-',
    30001,
  );
  const rows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Review the patch in the background' },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_adapter_agent',
            name: 'Agent',
            input: { description: 'Review the patch', run_in_background: true },
          },
        ],
      },
    },
  ];
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const listed = await adapter.list();
  const row = listed.find((session) => session.nativeId === nativeId);
  assert.ok(row);
  assert.equal(row?.activity?.state, 'idle');
  assert.deepEqual(row?.activity?.waiting, [
    { kind: 'subagent', count: 1, id: 'toolu_adapter_agent', label: 'Review the patch', since: at },
  ]);

  const lookup = await adapter.lookup(nativeId);
  assert.equal(lookup.activity?.state, 'idle');
  assert.equal(lookup.activity?.waiting?.[0]?.id, 'toolu_adapter_agent');

  const detail = await adapter.read(nativeId);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.session.activity?.waiting?.[0]?.label, 'Review the patch');
});

test('concurrent sibling-branch Agent tool_results and sidechain rows never create ghost waits across list, lookup, read, and readObserved', async (t) => {
  const { work, nativeId, file, adapter } = await setupLiveIdleAdapterSession(
    t,
    'pier-claude-sibling-wait-',
    30002,
  );

  // Mirror real Claude-compatible branching: 3 concurrent Agent calls (u43 -> u44 -> u45),
  // whose tool_results complete out-of-order pointing at their respective tool_use parents
  // (u46 -> u43, u50 -> u45, u54 -> u44). getSessionMessages() follows only one leaf chain
  // and drops sibling branches, whereas the raw JSONL wait reader sees all main rows.
  const u0 = randomUUID();
  const u43 = randomUUID();
  const u44 = randomUUID();
  const u45 = randomUUID();
  const u46 = randomUUID();
  const u50 = randomUUID();
  const u54 = randomUUID();
  const uFinal = randomUUID();
  const uSidechain = randomUUID();

  const baseMeta = { cwd: work, sessionId: nativeId, isSidechain: false };
  const rows = [
    {
      ...baseMeta,
      type: 'user',
      uuid: u0,
      parentUuid: null,
      timestamp: at,
      message: { role: 'user', content: 'Run three parallel agents' },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u43,
      parentUuid: u0,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a1', name: 'Agent', input: { description: 'A1' } },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u44,
      parentUuid: u43,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a2', name: 'Agent', input: { description: 'A2' } },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u45,
      parentUuid: u44,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a3', name: 'Agent', input: { description: 'A3' } },
        ],
      },
    },
    // Sidechain open Agent call must be ignored and never leak into parent waits.
    {
      cwd: work,
      sessionId: nativeId,
      isSidechain: true,
      type: 'assistant',
      uuid: uSidechain,
      parentUuid: u43,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_sidechain',
            name: 'Agent',
            input: { description: 'Nested sidechain agent', run_in_background: true },
          },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u46,
      parentUuid: u43,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-1' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a1', content: 'A1 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u50,
      parentUuid: u45,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-3' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a3', content: 'A3 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u54,
      parentUuid: u44,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-2' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a2', content: 'A2 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: uFinal,
      parentUuid: u54,
      timestamp: later,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'All three agents finished.' }],
      },
    },
  ];

  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const listed = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const lookup = await adapter.lookup(nativeId);
  const detail = await adapter.read(nativeId);
  const observed = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });

  assert.deepEqual(listed?.activity, { state: 'idle' });
  assert.deepEqual(lookup.activity, { state: 'idle' });
  assert.deepEqual(detail.session.activity, { state: 'idle' });
  assert.deepEqual(observed.detail.session.activity, { state: 'idle' });
});

test('waits and queue-operation task-notifications located >128KiB before EOF stay 100% consistent across list, lookup, read, and readObserved', async (t) => {
  const { work, nativeId, file, adapter } = await setupLiveIdleAdapterSession(
    t,
    'pier-claude-head-wait-',
    30003,
  );

  const u1 = randomUUID();
  const a1 = randomUUID();
  const r1 = randomUUID();
  let parent = r1;
  const baseMeta = { cwd: work, sessionId: nativeId, isSidechain: false };
  const initialRows: Array<Record<string, unknown>> = [
    {
      ...baseMeta,
      type: 'user',
      uuid: u1,
      parentUuid: null,
      timestamp: at,
      message: { role: 'user', content: 'Launch long background subagent' },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: a1,
      parentUuid: u1,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_early_async',
            name: 'Agent',
            input: { description: 'Early background audit', run_in_background: true },
          },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: r1,
      parentUuid: a1,
      timestamp: at,
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'agent-early-99' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_early_async', content: 'launched' }],
      },
    },
  ];

  // Push >160 KiB of conversation after the launch so it is strictly beyond the old 128 KiB tail window.
  for (let i = 0; i < 8; i++) {
    const uid = randomUUID();
    initialRows.push({
      ...baseMeta,
      type: 'assistant',
      uuid: uid,
      parentUuid: parent,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `padding-${i}-` + 'x'.repeat(22_000) }],
      },
    });
    parent = uid;
  }

  await writeFile(file, initialRows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const openList = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const openLookup = await adapter.lookup(nativeId);
  const openRead = await adapter.read(nativeId);
  const openObserved = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  const expectedOpen = {
    state: 'idle' as const,
    waiting: [
      {
        kind: 'subagent' as const,
        count: 1,
        id: 'agent-early-99',
        label: 'Early background audit',
        since: at,
      },
    ],
  };
  assert.deepEqual(openList?.activity, expectedOpen);
  assert.deepEqual(openLookup.activity, expectedOpen);
  assert.deepEqual(openRead.session.activity, expectedOpen);
  assert.deepEqual(openObserved.detail.session.activity, expectedOpen);

  const tailRows: Array<Record<string, unknown>> = [
    {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: later,
      content: `<task-notification>
        <task-id>agent-early-99</task-id>
        <tool-use-id>toolu_early_async</tool-use-id>
        <status>completed</status>
      </task-notification>`,
    },
  ];
  for (let i = 0; i < 8; i++) {
    const uid = randomUUID();
    tailRows.push({
      ...baseMeta,
      type: 'assistant',
      uuid: uid,
      parentUuid: parent,
      timestamp: later,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `after-${i}-` + 'y'.repeat(22_000) }],
      },
    });
    parent = uid;
  }
  await appendFile(file, tailRows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const closedList = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const closedLookup = await adapter.lookup(nativeId);
  const closedRead = await adapter.read(nativeId);
  const closedObserved = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.deepEqual(closedList?.activity, { state: 'idle' });
  assert.deepEqual(closedLookup.activity, { state: 'idle' });
  assert.deepEqual(closedRead.session.activity, { state: 'idle' });
  assert.deepEqual(closedObserved.detail.session.activity, { state: 'idle' });
});

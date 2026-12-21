import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAgyAppAdapter } from '../src/app.ts';
import { childWaitItems, listActiveChildSummaries, listChildSummaryState } from '../src/store.ts';
import {
  mergeWaitItems,
  reconcileWaitItems,
  scanTranscriptWaits,
  type WaitTranscriptRow,
} from '../src/wait-tracker.ts';

const NOW = Date.parse('2026-12-18T10:00:00Z');
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION = 'aaaaaaaa-2222-4222-8222-222222222222';
const taskId = (session: string, n: number) => `${session}/task-${n}`;

function subagentRows(conversationId: string): WaitTranscriptRow[] {
  return [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T09:50:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Code Reviewer', TypeName: 'review-agent' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-18T09:50:02Z',
      content: `Created the following subagent: {"conversationId":"${conversationId}","role":"review"}`,
    },
  ];
}

test('scanTranscriptWaits pairs invoke_subagent args with the created conversation id', () => {
  const id = randomUUID();
  const items = scanTranscriptWaits(subagentRows(id), NOW);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    kind: 'subagent',
    id,
    label: 'Code Reviewer',
    since: '2026-12-18T09:50:00.000Z',
  });
});

test('scanTranscriptWaits drops a subagent on the bare-UUID SYSTEM_MESSAGE sender receipt', () => {
  const id = randomUUID();
  const rows = [
    ...subagentRows(id),
    {
      step_index: 9,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T09:55:00Z',
      content: `SYSTEM_MESSAGE sender=${id} status=completed`,
    },
  ];
  assert.deepEqual(scanTranscriptWaits(rows, NOW), []);
});

test('scanTranscriptWaits tracks background tasks only from the RUNNING GENERIC receipt and closes them', () => {
  const id = taskId(SESSION, 7);
  const open: WaitTranscriptRow[] = [
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-18T09:51:00Z',
      content: `Created At: 2026-12-18T09:51:00Z\nTool is running as a background task with task id: ${id}\nTask Description: run typecheck`,
    },
  ];
  const items = scanTranscriptWaits(open, NOW, { sessionId: SESSION });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'task');
  assert.equal(items[0].id, id);
  assert.equal(items[0].label, 'run typecheck');

  const finished: WaitTranscriptRow[] = [
    ...open,
    {
      step_index: 8,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T09:54:00Z',
      content: `Task id "${id}" finished with exit code 0`,
    },
  ];
  assert.deepEqual(scanTranscriptWaits(finished, NOW, { sessionId: SESSION }), []);

  const senderClose: WaitTranscriptRow[] = [
    ...open,
    {
      step_index: 8,
      type: 'SYSTEM_MESSAGE',
      content: `sender=${id} output ready`,
    },
  ];
  assert.deepEqual(scanTranscriptWaits(senderClose, NOW, { sessionId: SESSION }), []);
});

test('scanTranscriptWaits rejects task ids copied from source comments or other sessions', () => {
  const commentLeak =
    '// Tool is running as a background task with task id: <brain>/task-<n>; see docs';
  const foreign = taskId(OTHER_SESSION, 7);
  const rows: WaitTranscriptRow[] = [
    { step_index: 1, type: 'VIEW_FILE', status: 'DONE', content: commentLeak },
    {
      step_index: 2,
      type: 'RUN_COMMAND',
      status: 'DONE',
      content: `grep matched: Tool is running as a background task with task id: ${foreign}\nTask Description: old log`,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      content: `Tool is running as a background task with task id: ${taskId(SESSION, 9)}`,
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${foreign}`,
    },
    {
      step_index: 5,
      type: 'USER_INPUT',
      status: 'DONE',
      content: `Tool is running as a background task with task id: ${taskId(SESSION, 10)}`,
    },
  ];
  assert.deepEqual(scanTranscriptWaits(rows, NOW, { sessionId: SESSION }), []);

  // Without a session filter the strict UUID shape still applies, but the
  // matching session accepts its own id.
  const own = taskId(SESSION, 11);
  const ownRows: WaitTranscriptRow[] = [
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${own}`,
    },
  ];
  const items = scanTranscriptWaits(ownRows, NOW, { sessionId: SESSION });
  assert.deepEqual(
    items.map((item) => item.id),
    [own],
  );
});

test('scanTranscriptWaits closes every receipt in a batched SYSTEM_MESSAGE row', () => {
  const ids = [1, 2, 3, 4].map((n) => taskId(SESSION, n));
  const rows: WaitTranscriptRow[] = ids.map((id, index) => ({
    step_index: index + 1,
    type: 'GENERIC',
    status: 'RUNNING',
    content: `Tool is running as a background task with task id: ${id}`,
  }));
  rows.push({
    step_index: 9,
    type: 'SYSTEM_MESSAGE',
    content: [
      `SYSTEM_MESSAGE sender=${ids[0]} status=done`,
      `sender=${ids[1]} completed`,
      `Task id "${ids[2]}" finished`,
      `Task id "${ids[3]}" was canceled`,
    ].join('\n'),
  });
  assert.deepEqual(scanTranscriptWaits(rows, NOW, { sessionId: SESSION }), []);
});

test('scanTranscriptWaits covers canceled/failed/killed verbs and kill tool calls', () => {
  const canceled = taskId(SESSION, 2);
  const killedTask = taskId(SESSION, 3);
  const failedTask = taskId(SESSION, 4);
  const subKill = randomUUID();
  const subKillAll = randomUUID();
  const rows: WaitTranscriptRow[] = [
    ...[canceled, killedTask, failedTask, taskId(SESSION, 5)].map((id, index) => ({
      step_index: index + 1,
      type: 'GENERIC' as const,
      status: 'RUNNING' as const,
      content: `Tool is running as a background task with task id: ${id}`,
    })),
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: killedTask } }],
    },
    {
      step_index: 11,
      type: 'SYSTEM_MESSAGE',
      content: `Task id "${canceled}" was cancelled; Task id "${failedTask}" failed; Task id "${taskId(SESSION, 5)}" killed`,
    },
    ...subagentRows(subKill),
    ...subagentRows(subKillAll),
    {
      step_index: 20,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [subKill] } },
      ],
    },
    {
      step_index: 21,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }],
    },
  ];
  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  assert.deepEqual(items.map((item) => `${item.kind}:${item.id}`).sort(), []);
});

test('scanTranscriptWaits applies the manage_task list snapshot as an authoritative cleanup', () => {
  const t1 = taskId(SESSION, 1);
  const t2 = taskId(SESSION, 2);
  const t3 = taskId(SESSION, 3);
  const start = (id: string, step: number): WaitTranscriptRow => ({
    step_index: step,
    type: 'GENERIC',
    status: 'RUNNING',
    content: `Tool is running as a background task with task id: ${id}`,
  });

  const emptyRows: WaitTranscriptRow[] = [
    start(t1, 1),
    start(t2, 2),
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }],
    },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'No background tasks' },
  ];
  assert.deepEqual(scanTranscriptWaits(emptyRows, NOW, { sessionId: SESSION }), []);

  const snapshotRows: WaitTranscriptRow[] = [
    start(t1, 1),
    start(t2, 2),
    start(t3, 3),
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'DONE',
      content: JSON.stringify([{ taskId: t2, status: 'RUNNING' }]),
    },
  ];
  assert.deepEqual(
    scanTranscriptWaits(snapshotRows, NOW, { sessionId: SESSION }).map((item) => item.id),
    [t2],
  );
});

test('scanTranscriptWaits closes context-summary subagents flagged running false', () => {
  const id = randomUUID();
  const rows: WaitTranscriptRow[] = [
    ...subagentRows(id),
    {
      step_index: 9,
      type: 'GENERIC',
      status: 'DONE',
      content: `<CONTEXT_SUMMARY>{"subagents":[{"conversationId":"${id}","running":false}]}</CONTEXT_SUMMARY>`,
    },
  ];
  assert.deepEqual(scanTranscriptWaits(rows, NOW), []);
});

test('scanTranscriptWaits closes the backing task when a scheduled timer expires or fires', () => {
  const startedAt = Date.parse('2026-12-18T09:59:00Z');
  const backing = taskId(SESSION, 9);
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T09:59:00Z',
      tool_calls: [
        {
          name: 'schedule',
          args: { DurationSeconds: 600, Prompt: 'Timer: nightly sweep' },
        },
      ],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-18T09:59:05Z',
      content: `Tool is running as a background task with task id: ${backing}\nTask Description: Timer: nightly sweep`,
    },
  ];

  const live = scanTranscriptWaits(rows, startedAt + 30_000, { sessionId: SESSION });
  assert.deepEqual(live.map((item) => item.kind).sort(), ['task', 'timer']);

  const expired = scanTranscriptWaits(rows, startedAt + 601_000, { sessionId: SESSION });
  assert.deepEqual(expired, []);

  const fired: WaitTranscriptRow[] = [
    ...rows,
    {
      step_index: 20,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T10:09:10Z',
      content: 'Scheduled prompt fired: Timer: nightly sweep',
    },
  ];
  assert.deepEqual(scanTranscriptWaits(fired, startedAt + 610_000, { sessionId: SESSION }), []);
});

test('scanTranscriptWaits expires duration-based timers and closes them on prompt echo', () => {
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T09:59:00Z',
      tool_calls: [
        {
          name: 'schedule',
          args: { DurationSeconds: 60, Prompt: 'Nightly summary sweep' },
        },
      ],
    },
  ];
  const live = scanTranscriptWaits(rows, Date.parse('2026-12-18T09:59:30Z'));
  assert.equal(live.length, 1);
  assert.equal(live[0].kind, 'timer');
  assert.equal(live[0].label, 'Nightly summary sweep');

  const expired = scanTranscriptWaits(rows, Date.parse('2026-12-18T10:01:01Z'));
  assert.deepEqual(expired, []);

  const echoed: WaitTranscriptRow[] = [
    ...rows,
    {
      step_index: 20,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T10:00:30Z',
      content: 'Scheduled prompt fired: Nightly summary sweep',
    },
  ];
  assert.deepEqual(scanTranscriptWaits(echoed, Date.parse('2026-12-18T10:00:31Z')), []);
});

test('scanTranscriptWaits converges a killed Cron schedule via prompt linkage and the GENERIC cancel receipt', () => {
  // Desensitized replay of the observed multi-day ghost shape: a recurring
  // `schedule` (CronExpression/MaxIterations, no DurationSeconds) is announced
  // by a RUNNING task three ordinals later (two sibling result rows in between),
  // then killed through manage_task and acknowledged by a bare GENERIC DONE
  // `Task "<id>" cancelled.` row with no SYSTEM_MESSAGE envelope.
  const startedAt = '2026-12-15T13:43:18Z';
  const replayNow = Date.parse('2026-12-25T12:00:00Z');
  const backing = taskId(SESSION, 2608);
  const prompt =
    'Run the periodic readiness sweep and publish a neutral status report for the demo workspace';
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 2605,
      type: 'PLANNER_RESPONSE',
      created_at: startedAt,
      tool_calls: [
        {
          name: 'schedule',
          args: { CronExpression: '*/5 * * * *', MaxIterations: 12, Prompt: prompt },
        },
      ],
    },
    {
      step_index: 2606,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T13:43:36Z',
      content: 'OK',
    },
    {
      step_index: 2607,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T13:43:48Z',
      content: 'Command exited with code 1.',
    },
    {
      step_index: 2608,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T13:43:50Z',
      content: `Tool is running as a background task with task id: ${backing}\nTask Description: Cron: */5 * * * *, Prompt: ${prompt}`,
    },
  ];

  const open = scanTranscriptWaits(rows, Date.parse(startedAt) + 10_000, { sessionId: SESSION });
  assert.deepEqual(open.map((item) => item.kind).sort(), ['task', 'timer']);
  assert.ok(open.some((item) => item.kind === 'task' && item.id === backing));

  // The bare GENERIC cancel receipt alone must converge both actors once the
  // prompt correlation links the timer to its backing task.
  const cancelledByReceipt: WaitTranscriptRow[] = [
    ...rows,
    {
      step_index: 2614,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T13:44:21Z',
      content: `Task "${backing}" cancelled.`,
    },
  ];
  assert.deepEqual(
    scanTranscriptWaits(cancelledByReceipt, replayNow, { sessionId: SESSION }),
    [],
    'GENERIC `Task "<id>" cancelled.` must close the linked cron timer after days',
  );

  // The manage_task kill call cascades to the linked timer even before the
  // terminal tool result is replayed.
  const killedByCall: WaitTranscriptRow[] = [
    ...rows,
    {
      step_index: 2613,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-15T13:44:08Z',
      tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: backing } }],
    },
  ];
  assert.deepEqual(
    scanTranscriptWaits(killedByCall, replayNow, { sessionId: SESSION }),
    [],
    'kill must cascade to the prompt-linked cron timer',
  );
});

test('scanTranscriptWaits keeps an un-receipted long-lived plain task across a multi-day replay', () => {
  // Regression guard: age-based eviction must never hide a genuine unbounded
  // background task (the PPE-hub class). Only native receipts/authority close
  // transcript-only tasks; the reducer does not invent an age cap.
  const live = taskId(SESSION, 12420);
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-19T17:58:58Z',
      content: `Tool is running as a background task with task id: ${live}\nTask Description: start long-running demo hub`,
    },
  ];
  const items = scanTranscriptWaits(rows, Date.parse('2026-12-25T12:00:00Z'), {
    sessionId: SESSION,
  });
  assert.deepEqual(
    items.map((item) => item.id),
    [live],
  );
});

test('mergeWaitItems de-duplicates the same native identity without double counting', () => {
  const id = randomUUID();
  const merged = mergeWaitItems(
    [{ kind: 'subagent', id, label: 'Research', since: '2026-12-18T09:50:00Z' }],
    [{ kind: 'subagent', id, label: 'research-agent' }],
    [{ kind: 'task', id: 'brain/task-1', label: 'build' }],
  );
  assert.equal(merged.length, 2);
  const sub = merged.find((item) => item.id === id);
  assert.ok(sub);
  assert.equal(sub?.count, 1);
  assert.equal(sub?.label, 'Research');
  assert.equal(sub?.since, '2026-12-18T09:50:00Z');
});

test('reconcileWaitItems treats the DB as authority and only uses transcript Role for active children', () => {
  const dbRoleChild = randomUUID();
  const dbTitleChild = randomUUID();
  const idleGhost = randomUUID();
  const killedGhost = randomUUID();
  const recentUnknown = randomUUID();
  const oldUnknown = randomUUID();
  const now = Date.parse('2026-12-18T10:00:00Z');
  const authority = {
    dbAvailable: true,
    active: [
      { id: dbRoleChild, role: 'DB Agent', updatedAt: '2026-12-18T09:58:00Z' },
      { id: dbTitleChild, title: 'Researcher', updatedAt: '2026-12-18T09:57:00Z' },
    ],
    inactiveIds: new Set([idleGhost, killedGhost]),
  };
  const transcript = [
    { kind: 'subagent' as const, id: dbRoleChild, label: 'Transcript Role' },
    { kind: 'subagent' as const, id: dbTitleChild, label: 'Code Reviewer' },
    { kind: 'subagent' as const, id: idleGhost, label: 'Ghost Idle' },
    { kind: 'subagent' as const, id: killedGhost, label: 'Ghost Killed' },
    { kind: 'subagent' as const, id: recentUnknown, since: '2026-12-18T09:59:55Z' },
    { kind: 'subagent' as const, id: oldUnknown, since: '2026-12-18T08:00:00Z' },
    { kind: 'task' as const, id: `${SESSION}/task-1`, label: 'build' },
  ];
  const out = reconcileWaitItems(authority, transcript, now);
  const byId = new Map(out.map((item) => [item.id, item]));
  assert.deepEqual(
    [...byId.keys()].sort(),
    [dbRoleChild, dbTitleChild, recentUnknown, `${SESSION}/task-1`].sort(),
  );
  // DB role wins; transcript Role only fills when the DB has no role/title.
  assert.equal(byId.get(dbRoleChild)?.label, 'DB Agent');
  assert.equal(byId.get(dbTitleChild)?.label, 'Code Reviewer');
  assert.equal(byId.get(recentUnknown)?.kind, 'subagent');

  // DB unavailable: transcript is the best available fact and nothing is blocked.
  const fallback = reconcileWaitItems(undefined, transcript, now);
  assert.ok(fallback.some((item) => item.id === idleGhost));
  assert.ok(fallback.some((item) => item.id === oldUnknown));
  const noDb = reconcileWaitItems(
    { dbAvailable: false, active: [], inactiveIds: new Set() },
    transcript,
    now,
  );
  assert.ok(noDb.some((item) => item.id === killedGhost));
});

function createDb(profile: string, withAgentName: boolean): DatabaseSync {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT 'antigravity'${withAgentName ? ",\n      agent_name TEXT NOT NULL DEFAULT ''" : ''}
    );
  `);
  return db;
}

test('listActiveChildSummaries projects live children with agent_name role and filters dead rows', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-children-'));
  const profile = join(root, 'antigravity');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const parent = randomUUID();
  const live = randomUUID();
  const idleChild = randomUUID();
  const killed = randomUUID();
  const db = createDb(profile, true);
  const insert = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, agent_name)
     VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
  );
  insert.run(
    parent,
    'Parent',
    '2026-12-18 09:40:00+00:00',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    1,
    0,
    '',
  );
  insert.run(
    live,
    'Researcher',
    '2026-12-18 09:58:00+00:00',
    'CASCADE_RUN_STATUS_RUNNING',
    parent,
    1,
    0,
    'research',
  );
  insert.run(
    idleChild,
    'Idle Child',
    '2026-12-18 09:30:00+00:00',
    'CASCADE_RUN_STATUS_IDLE',
    parent,
    0,
    0,
    'self',
  );
  insert.run(
    killed,
    'Killed Child',
    '2026-12-18 09:20:00+00:00',
    'CASCADE_RUN_STATUS_RUNNING',
    parent,
    1,
    1,
    'research',
  );
  db.close();

  const all = await listActiveChildSummaries(profile);
  assert.deepEqual(
    all.map((c) => c.id),
    [live],
  );
  assert.equal(all[0].parentId, parent);
  assert.equal(all[0].role, 'research');
  assert.equal(all[0].updatedAt, '2026-12-18T09:58:00.000Z');

  const one = await listActiveChildSummaries(profile, parent);
  assert.equal(one.length, 1);
  assert.equal((await listActiveChildSummaries(profile, randomUUID())).length, 0);

  const items = childWaitItems(all);
  assert.equal(items[0].kind, 'subagent');
  assert.equal(items[0].label, 'research');
  assert.equal(items[0].id, live);
});

test('listActiveChildSummaries works on schemas without agent_name and returns [] for missing db', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-children-old-'));
  const profile = join(root, 'antigravity');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = randomUUID();
  const child = randomUUID();
  const db = createDb(profile, false);
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle)
     VALUES (?, 'Old Child', '2026-12-18 09:58:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE', ?, 1)`,
  ).run(child, parent);
  db.close();
  const rows = await listActiveChildSummaries(profile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, undefined);
  assert.equal(rows[0].title, 'Old Child');

  const missing = join(root, 'no-db');
  assert.deepEqual(await listActiveChildSummaries(missing), []);
});

test('listChildSummaryState separates active children from idle/killed ids and reports db availability', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-child-state-'));
  const profile = join(root, 'antigravity');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const parent = randomUUID();
  const live = randomUUID();
  const idle = randomUUID();
  const killed = randomUUID();
  const notFullyIdle = randomUUID();
  const db = createDb(profile, true);
  const insert = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, agent_name)
     VALUES (?, ?, '2026-12-18 09:58:00+00:00', '[]', ?, ?, ?, ?, ?)`,
  );
  insert.run(live, 'Live', 'CASCADE_RUN_STATUS_RUNNING', parent, 0, 0, 'research');
  insert.run(idle, 'Idle', 'CASCADE_RUN_STATUS_IDLE', parent, 0, 0, 'self');
  insert.run(killed, 'Killed', 'CASCADE_RUN_STATUS_RUNNING', parent, 1, 1, 'research');
  insert.run(notFullyIdle, 'Not Fully Idle', 'CASCADE_RUN_STATUS_IDLE', parent, 1, 0, 'research');
  db.close();

  const state = await listChildSummaryState(profile, parent);
  assert.equal(state.dbAvailable, true);
  assert.deepEqual(state.active.map((c) => c.id).sort(), [live, notFullyIdle].sort());
  assert.ok(state.inactiveIds.has(idle));
  assert.ok(state.inactiveIds.has(killed));
  assert.equal(state.inactiveIds.has(live), false);

  const missing = await listChildSummaryState(join(root, 'no-db'), parent);
  assert.equal(missing.dbAvailable, false);
  assert.equal(missing.active.length, 0);
});

test('agy-app list/lookup uses the DB as subagent authority while enriching active roles and filtering ghosts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-wait-app-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(join(profile, 'brain'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const parent = randomUUID();
  const dbRoleChild = randomUUID();
  const roleOnlyChild = randomUUID();
  const idleGhost = randomUUID();
  const killedGhost = randomUUID();
  const recentUnknown = randomUUID();
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const sqlTime = (offsetMs: number) =>
    iso(offsetMs)
      .replace('T', ' ')
      .replace(/\.\d+Z$/, '+00:00');
  const db = createDb(profile, true);
  const insert = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir, agent_name)
     VALUES (?, ?, ?, '[]', ?, ?, ?, ?, 'antigravity', ?)`,
  );
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir, agent_name)
     VALUES (?, 'Parent', ?, ?, 'CASCADE_RUN_STATUS_IDLE', '', 1, 0, 'antigravity', '')`,
  ).run(parent, sqlTime(-600_000), JSON.stringify(['file://' + work]));
  insert.run(
    dbRoleChild,
    'Researcher',
    sqlTime(-60_000),
    'CASCADE_RUN_STATUS_RUNNING',
    parent,
    1,
    0,
    'research',
  );
  insert.run(
    roleOnlyChild,
    'Chat',
    sqlTime(-20_000),
    'CASCADE_RUN_STATUS_RUNNING',
    parent,
    1,
    0,
    '',
  );
  insert.run(
    idleGhost,
    'Old Idle',
    sqlTime(-2 * 86_400_000),
    'CASCADE_RUN_STATUS_IDLE',
    parent,
    0,
    0,
    'self',
  );
  insert.run(
    killedGhost,
    'Killed Ghost',
    sqlTime(-86_400_000),
    'CASCADE_RUN_STATUS_RUNNING',
    parent,
    1,
    1,
    'research',
  );
  db.close();

  const logsDir = join(profile, 'brain', parent, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const created = (id: string, step: number, at: number) =>
    JSON.stringify({
      step_index: step,
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(at),
      content: `Created the following subagent: {"conversationId":"${id}"}`,
    });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: iso(-300_000),
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: 3600, Prompt: 'Nightly sweep' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: iso(-10_000),
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Code Reviewer' } },
          { name: 'invoke_subagent', args: { Role: 'Idle Ghost Role' } },
          { name: 'invoke_subagent', args: { Role: 'Killed Ghost Role' } },
          { name: 'invoke_subagent', args: { Role: 'Fresh Spawn' } },
        ],
      }),
      created(roleOnlyChild, 3, -9_000),
      created(idleGhost, 4, -9_000),
      created(killedGhost, 5, -9_000),
      created(recentUnknown, 6, -9_000),
      JSON.stringify({
        step_index: 7,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: iso(-240_000),
        content: `Tool is running as a background task with task id: ${parent}/task-3\nTask Description: run tests`,
      }),
      JSON.stringify({
        step_index: 8,
        type: 'VIEW_FILE',
        status: 'DONE',
        created_at: iso(-200_000),
        content:
          '// Tool is running as a background task with task id: <brain>/task-<n>; // cross: ' +
          `Tool is running as a background task with task id: ${OTHER_SESSION}/task-7`,
      }),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([parent]),
  });
  t.after(() => adapter.close?.());

  const listed = await adapter.list();
  const row = listed.find((s) => s.nativeId === parent);
  assert.ok(row?.activity);
  assert.equal(row.activity.state, 'idle');
  assert.deepEqual(
    row.activity.waiting?.map((item) => item.id).sort(),
    [dbRoleChild, roleOnlyChild, recentUnknown, `${parent}/task-3`, 'schedule:1-0'].sort(),
  );

  const detail = await adapter.lookup(parent);
  assert.deepEqual(row.activity, detail.activity);
  assert.ok(detail.activity);
  assert.equal(detail.activity.state, 'idle');
  const waiting = detail.activity.waiting ?? [];
  const ids = waiting.map((item) => item.id);
  assert.ok(ids.includes(dbRoleChild));
  assert.ok(ids.includes(roleOnlyChild));
  assert.ok(ids.includes(recentUnknown));
  assert.ok(ids.includes(`${parent}/task-3`));
  assert.ok(ids.some((id) => typeof id === 'string' && id.startsWith('schedule:')));
  assert.ok(!ids.includes(idleGhost), 'DB-idle child must not be revived by transcript');
  assert.ok(!ids.includes(killedGhost), 'DB-killed child must not be revived by transcript');
  assert.ok(!ids.includes(`${OTHER_SESSION}/task-7`), 'cross-session task must be rejected');
  assert.ok(!ids.some((id) => typeof id === 'string' && id.includes('<brain>')));

  assert.equal(waiting.find((item) => item.id === dbRoleChild)?.label, 'research');
  assert.equal(waiting.find((item) => item.id === roleOnlyChild)?.label, 'Code Reviewer');
});

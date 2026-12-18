import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAgyAppAdapter } from '../src/app.ts';
import { childWaitItems, listActiveChildSummaries } from '../src/store.ts';
import {
  mergeWaitItems,
  scanTranscriptWaits,
  type WaitTranscriptRow,
} from '../src/wait-tracker.ts';

const NOW = Date.parse('2026-12-18T10:00:00Z');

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

test('scanTranscriptWaits tracks background tasks from the running receipt and closes them', () => {
  const open: WaitTranscriptRow[] = [
    {
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-18T09:51:00Z',
      content:
        'Tool is running as a background task with task id: brain/task-7\nTask Description: run typecheck',
    },
  ];
  const items = scanTranscriptWaits(open, NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'task');
  assert.equal(items[0].id, 'brain/task-7');
  assert.equal(items[0].label, 'run typecheck');

  const finished: WaitTranscriptRow[] = [
    ...open,
    {
      step_index: 8,
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-18T09:54:00Z',
      content: 'Task id "brain/task-7" finished with exit code 0',
    },
  ];
  assert.deepEqual(scanTranscriptWaits(finished, NOW), []);

  const senderClose: WaitTranscriptRow[] = [
    ...open,
    {
      step_index: 8,
      type: 'SYSTEM_MESSAGE',
      content: 'sender=brain/task-7 output ready',
    },
  ];
  assert.deepEqual(scanTranscriptWaits(senderClose, NOW), []);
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

test('agy-app list/lookup project idle-main waits without locking the composer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-wait-app-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(join(profile, 'brain'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const parent = randomUUID();
  const dbChild = randomUUID();
  const transcriptChild = randomUUID();
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const sqlTime = (offsetMs: number) =>
    iso(offsetMs)
      .replace('T', ' ')
      .replace(/\.\d+Z$/, '+00:00');
  const db = createDb(profile, true);
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir, agent_name)
     VALUES (?, 'Parent', ?, ?, 'CASCADE_RUN_STATUS_IDLE', '', 1, 0, 'antigravity', '')`,
  ).run(parent, sqlTime(-600_000), JSON.stringify(['file://' + work]));
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir, agent_name)
     VALUES (?, 'Researcher', ?, '[]', 'CASCADE_RUN_STATUS_RUNNING', ?, 1, 0, 'antigravity', 'research')`,
  ).run(dbChild, sqlTime(-60_000), parent);
  db.close();

  const logsDir = join(profile, 'brain', parent, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: iso(-300_000),
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Code Reviewer' } },
          { name: 'schedule', args: { DurationSeconds: 3600, Prompt: 'Nightly sweep' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: iso(-298_000),
        content: `Created the following subagent: {"conversationId":"${transcriptChild}"}`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        created_at: iso(-240_000),
        content:
          'Tool is running as a background task with task id: brain/task-3\nTask Description: run tests',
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
  assert.ok(row);
  assert.ok(row.activity);
  const rowActivity = row.activity;
  assert.equal(rowActivity.state, 'idle');
  assert.deepEqual(rowActivity.waiting?.map((item) => item.id).sort(), [dbChild]);

  const detail = await adapter.lookup(parent);
  assert.ok(detail.activity);
  const detailActivity = detail.activity;
  assert.equal(detailActivity.state, 'idle');
  const ids = (detailActivity.waiting ?? []).map((item) => item.id);
  assert.ok(ids.includes(dbChild));
  assert.ok(ids.includes(transcriptChild));
  assert.ok(ids.includes('brain/task-3'));
  assert.ok(ids.some((id) => typeof id === 'string' && id.startsWith('schedule:')));
  const reviewer = detailActivity.waiting?.find((item) => item.id === transcriptChild);
  assert.equal(reviewer?.label, 'Code Reviewer');
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearWaitReaderCache,
  readTranscriptWaitItems,
  scanTranscriptWaits,
  type WaitTranscriptRow,
} from '../src/wait-tracker.ts';

async function setupTranscript(): Promise<{
  root: string;
  profile: string;
  sessionId: string;
  file: string;
}> {
  const root = await mkdtemp(join(tmpdir(), 'agy-wait-reader-'));
  const profile = join(root, 'antigravity');
  const sessionId = randomUUID();
  const logs = join(profile, 'brain', sessionId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  return { root, profile, sessionId, file: join(logs, 'transcript_full.jsonl') };
}

function line(row: WaitTranscriptRow): string {
  return JSON.stringify(row) + '\n';
}

test('readTranscriptWaitItems incrementally tracks appends and matches full scanTranscriptWaits', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));

  const baseMs = Date.parse('2026-12-20T00:00:00.000Z');
  const iso = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();
  const childId = randomUUID();
  const task1 = `${sessionId}/task-1`;
  const task2 = `${sessionId}/task-2`;

  const batches: WaitTranscriptRow[][] = [
    [
      { step_index: 0, type: 'USER_INPUT', created_at: iso(0), content: 'Kick off work' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: iso(1),
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Perf Auditor', TypeName: 'research' } },
          { name: 'run_command', args: { CommandLine: 'npm run build', toolSummary: 'Build app' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: iso(2),
        content: `Created the following subagent: {"conversationId":"${childId}"}`,
      },
    ],
    [
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: iso(3),
        content: `Tool is running as a background task with task id: ${task1}\nTask Description: npm run build`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: iso(4),
        content: 'Unrelated commentary mentioning task-99 and SYSTEM_MESSAGE prose',
      },
    ],
    [
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: iso(5),
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: 120, Prompt: 'Check status' } }],
      },
      {
        step_index: 6,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: iso(6),
        content: `Tool is running as a background task with task id: ${task2}\nTask Description: Timer: Check status`,
      },
    ],
    [
      {
        step_index: 7,
        type: 'GENERIC',
        status: 'DONE',
        created_at: iso(10),
        content: `Task "${task1}" cancelled.`,
      },
      {
        step_index: 8,
        type: 'SYSTEM_MESSAGE',
        created_at: iso(11),
        content: `<SYSTEM_MESSAGE>sender=${childId} finished</SYSTEM_MESSAGE>`,
      },
    ],
  ];

  const allRows: WaitTranscriptRow[] = [];
  const checkNow = baseMs + 30_000;
  for (const batch of batches) {
    await appendFile(file, batch.map(line).join(''));
    allRows.push(...batch);
    const incremental = await readTranscriptWaitItems(profile, sessionId, checkNow);
    const expected = scanTranscriptWaits(allRows, checkNow, { sessionId });
    assert.deepEqual(incremental, expected);
  }

  // Verify cold scan after clearing cache matches incremental result 100%.
  clearWaitReaderCache();
  const cold = await readTranscriptWaitItems(profile, sessionId, checkNow);
  assert.deepEqual(cold, scanTranscriptWaits(allRows, checkNow, { sessionId }));
});

test('readTranscriptWaitItems tolerates torn flush with split UTF-8 and recovers on completion without duplication', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = Date.parse('2026-12-20T01:00:00.000Z');
  const taskId = `${sessionId}/task-7`;
  const row1: WaitTranscriptRow = {
    step_index: 0,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(now).toISOString(),
    tool_calls: [
      { name: 'run_command', args: { CommandLine: 'echo ok', toolSummary: '中文任务构建' } },
    ],
  };
  const row2: WaitTranscriptRow = {
    step_index: 1,
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: new Date(now + 1000).toISOString(),
    content: `Tool is running as a background task with task id: ${taskId}\nTask Description: echo ok`,
  };

  await writeFile(file, line(row1));
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, now + 2000), []);

  // Split row2 in the middle of a multi-byte UTF-8 line and omit trailing LF.
  const row2Bytes = Buffer.from(line(row2), 'utf8');
  const splitAt = Math.floor(row2Bytes.length / 2);
  await appendFile(file, row2Bytes.subarray(0, splitAt));
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, now + 2000), []);

  // Finish flushing row2 without its trailing newline first (valid complete JSON).
  await appendFile(file, row2Bytes.subarray(splitAt, row2Bytes.length - 1));
  const beforeLf = await readTranscriptWaitItems(profile, sessionId, now + 2000);
  assert.equal(beforeLf.length, 1);
  assert.equal(beforeLf[0].id, taskId);
  assert.equal(beforeLf[0].label, '中文任务构建');

  // Append the trailing newline and a closing receipt; row2 must not be double-ingested.
  const closeRow: WaitTranscriptRow = {
    step_index: 2,
    type: 'SYSTEM_MESSAGE',
    created_at: new Date(now + 3000).toISOString(),
    content: `sender=${taskId}`,
  };
  await appendFile(file, '\n' + line(closeRow));
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, now + 4000), []);
});

test('readTranscriptWaitItems invalidates cache on same-inode overwrite, truncation, and rename', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = Date.parse('2026-12-20T02:00:00.000Z');
  const taskA = `${sessionId}/task-10`;
  const taskB = `${sessionId}/task-20`;
  const taskC = `${sessionId}/task-30`;

  const makeRow = (taskId: string, pad = ''): WaitTranscriptRow => ({
    step_index: 1,
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: new Date(now).toISOString(),
    content: `Tool is running as a background task with task id: ${taskId}\nTask Description: build ${pad}`,
  });

  await writeFile(file, line(makeRow(taskA, 'aaa')));
  const inoBefore = (await stat(file, { bigint: true })).ino;
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskA],
  );

  // Overwrite in place (same inode) with LARGER payload so size >= completeOffset!
  await writeFile(file, line(makeRow(taskB, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')));
  const inoAfter = (await stat(file, { bigint: true })).ino;
  assert.equal(inoAfter, inoBefore, 'writeFile reuses the same inode');
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskB],
  );

  // Truncate to empty file.
  await writeFile(file, '');
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, now), []);

  // Replace via rename (new inode).
  const tmpFile = join(root, 'replacement.jsonl');
  await writeFile(tmpFile, line(makeRow(taskC, 'ccc')));
  await rename(tmpFile, file);
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskC],
  );
});

test('readTranscriptWaitItems expires duration timers and linked backing tasks without mutating cached state', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));

  const start = Date.parse('2026-12-20T03:00:00.000Z');
  const taskId = `${sessionId}/task-55`;
  await writeFile(
    file,
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(start).toISOString(),
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Health sweep check' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(start + 100).toISOString(),
        content: `Tool is running as a background task with task id: ${taskId}\nTask Description: Timer: Health sweep check`,
      },
    ]
      .map(line)
      .join(''),
  );

  const live = await readTranscriptWaitItems(profile, sessionId, start + 10_000);
  assert.deepEqual(
    live.map((item) => item.kind),
    ['task', 'timer'],
  );
  // Within deadline and unchanged revision -> exact cached reference.
  assert.equal(await readTranscriptWaitItems(profile, sessionId, start + 59_999), live);
  // At deadline -> both timer and linked backing task vanish without touching disk.
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, start + 60_000), []);
  // Pure non-mutating finalize: querying an earlier clock still sees both items.
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, start + 30_000)).map((i) => i.kind),
    ['task', 'timer'],
  );
  // Appending an unrelated row after deadline keeps them expired.
  await appendFile(
    file,
    line({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(start + 61_000).toISOString(),
      content: 'done',
    }),
  );
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, start + 62_000), []);
});

test('readTranscriptWaitItems cold scan across >2 MiB chunk boundaries matches full scanTranscriptWaits', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = Date.parse('2026-12-20T04:00:00.000Z');
  const iso = (s: number) => new Date(now + s * 1000).toISOString();
  const openTask = `${sessionId}/task-901`;
  const closedTask = `${sessionId}/task-900`;
  const openChild = randomUUID();
  const closedChild = randomUUID();
  const filler = 'x'.repeat(32 * 1024);

  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: iso(1),
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Early Worker' } },
        { name: 'run_command', args: { CommandLine: 'sleep 10', toolSummary: 'Early job' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(2),
      content: `Created the following subagent: {"conversationId":"${closedChild}"}`,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: iso(3),
      content: `Tool is running as a background task with task id: ${closedTask}\nTask Description: sleep 10`,
    },
  ];

  // Push > 2.4 MiB of noise lines so the file crosses the 2 MiB chunk read boundary.
  for (let i = 0; i < 80; i++) {
    rows.push({
      step_index: 10 + i,
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(10 + i),
      content: `log chunk ${i}: ${filler}`,
    });
  }

  rows.push(
    {
      step_index: 200,
      type: 'USER_INPUT',
      created_at: iso(200),
      content: `<CONTEXT_SUMMARY>{"conversationId":"${closedChild}","running":false}</CONTEXT_SUMMARY>`,
    },
    {
      step_index: 201,
      type: 'PLANNER_RESPONSE',
      created_at: iso(201),
      tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }],
    },
    {
      step_index: 202,
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(202),
      content: 'You have 0 background tasks.',
    },
    {
      step_index: 203,
      type: 'PLANNER_RESPONSE',
      created_at: iso(203),
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Late Worker' } },
        { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run suite' } },
      ],
    },
    {
      step_index: 204,
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(204),
      content: `Created the following subagent: {"conversationId":"${openChild}"}`,
    },
    {
      step_index: 205,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: iso(205),
      content: `Tool is running as a background task with task id: ${openTask}\nTask Description: npm test`,
    },
  );

  await writeFile(file, rows.map(line).join(''));
  clearWaitReaderCache();
  const [coldA, coldB] = await Promise.all([
    readTranscriptWaitItems(profile, sessionId, now + 300_000),
    readTranscriptWaitItems(profile, sessionId, now + 300_000),
  ]);
  const expected = scanTranscriptWaits(rows, now + 300_000, { sessionId });
  assert.deepEqual(coldA, expected);
  assert.deepEqual(coldB, expected);
  assert.deepEqual(
    coldA.map((item) => ({ kind: item.kind, id: item.id, label: item.label })),
    [
      { kind: 'subagent', id: openChild, label: 'Late Worker' },
      { kind: 'task', id: openTask, label: 'Run suite' },
    ],
  );
});

test('readTranscriptWaitItems never skips \\uXXXX-escaped JSONL rows and handles same-length middle overwrites', async (t) => {
  const { root, profile, sessionId, file } = await setupTranscript();
  t.after(() => rm(root, { recursive: true, force: true }));
  clearWaitReaderCache();

  const now = Date.parse('2026-12-20T05:00:00.000Z');
  const taskId = `${sessionId}/task-77`;
  // Escape "RUNNING" and "SYSTEM_MESSAGE" using JSON \uXXXX so literal ASCII needles are absent.
  const escapedStart =
    `{"step_index":1,"type":"GENERIC","status":"RUN\\u004eING","created_at":"${new Date(now).toISOString()}",` +
    `"content":"Tool is running as a background task with task id: ${taskId}\\nTask Description: escaped job"}\n`;
  await writeFile(file, escapedStart);
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now + 1000)).map((w) => w.id),
    [taskId],
  );

  const escapedClose =
    `{"step_index":2,"type":"SYST\\u0045M_MESSAGE","created_at":"${new Date(now + 2000).toISOString()}",` +
    `"content":"sender=${taskId}"}\n`;
  await appendFile(file, escapedClose);
  assert.deepEqual(await readTranscriptWaitItems(profile, sessionId, now + 3000), []);

  // Same-inode, exact same byte length in-place overwrite with identical head/tail 64B must trigger cold rescan.
  const head = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'H'.repeat(80) });
  const tail = JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', content: 'T'.repeat(80) });
  const taskA = `${sessionId}/task-111`;
  const taskB = `${sessionId}/task-222`;
  const midA = JSON.stringify({
    step_index: 1,
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: new Date(now).toISOString(),
    content: `Tool is running as a background task with task id: ${taskA}\nTask Description: job a`,
  });
  const midB = JSON.stringify({
    step_index: 1,
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: new Date(now).toISOString(),
    content: `Tool is running as a background task with task id: ${taskB}\nTask Description: job b`,
  });
  assert.equal(Buffer.byteLength(midA), Buffer.byteLength(midB));

  clearWaitReaderCache();
  await writeFile(file, `${head}\n${midA}\n${tail}\n`);
  await utimes(file, 1_797_000_000, 1_797_000_000);
  const st1 = await stat(file, { bigint: true });
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskA],
  );

  await writeFile(file, `${head}\n${midB}\n${tail}\n`);
  await utimes(file, 1_797_000_100, 1_797_000_100);
  const st2 = await stat(file, { bigint: true });
  assert.equal(st2.ino, st1.ino);
  assert.equal(st2.size, st1.size);
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskB],
  );

  // Same-inode middle equal-length overwrite FOLLOWED BY an appended line (head & tail 64B of
  // prior prefix remain identical while size grows) must fail SHA-256 prefix check and cold rescan.
  const appended = JSON.stringify({
    step_index: 10,
    type: 'PLANNER_RESPONSE',
    content: 'appended',
  });
  await writeFile(file, `${head}\n${midA}\n${tail}\n${appended}\n`);
  const st3 = await stat(file, { bigint: true });
  assert.equal(st3.ino, st2.ino);
  assert.ok(st3.size > st2.size);
  assert.deepEqual(
    (await readTranscriptWaitItems(profile, sessionId, now)).map((w) => w.id),
    [taskA],
  );
});

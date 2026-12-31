import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import type { NativeChange } from '@ai-pier/core';
import {
  APP_INTERRUPT_UNAVAILABLE_REASON,
  createAgyAppBridgeClient,
  type AgyAppBridge,
} from '../src/app-bridge.ts';
import { createAppOverlay } from '../src/app-overlay.ts';
import { startAgyAppSidecar } from '../src/app-sidecar.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import {
  clearUndeliveredInboxCache,
  readNativeUndeliveredInbox,
} from '../src/app-undelivered-inbox.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import {
  clearWaitReaderCache,
  clearWaitStepAuthorityCache,
  readTranscriptWaitItems,
  resolveSessionWaitItems,
  scanTranscriptWaits,
} from '../src/wait-tracker.ts';
import {
  PLANNER_RESPONSE_STEP_TYPE,
  RUNNING_NATIVE_STEP_STATUS,
  readRunningPlannerStep,
  resolveNativeRunningFocus,
} from '../src/wait-step-authority.ts';
import { seedAppDb } from './app-fixture.ts';

function encodeMetadataTimestamp(iso: string): Uint8Array {
  const ms = Date.parse(iso);
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  const writer = new BinaryWriter();
  writer.tag(1, WireType.LengthDelimited).fork();
  writer.tag(1, WireType.Varint).int64(seconds);
  writer.tag(2, WireType.Varint).int32(nanos);
  writer.join();
  return writer.finish();
}

async function seedConversationStepsDb(
  profile: string,
  nativeId: string,
  steps: ReadonlyArray<{
    idx: number;
    stepType: number;
    status: number;
    createdAt?: string;
  }>,
  options?: { omitMetadataColumn?: boolean },
): Promise<string> {
  const dir = join(profile, 'conversations');
  await mkdir(dir, { recursive: true });
  const dbPath = join(dir, `${nativeId}.db`);
  const db = new DatabaseSync(dbPath);
  if (options?.omitMetadataColumn) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0
      );
    `);
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status) VALUES (?, ?, ?)',
    );
    for (const s of steps) stmt.run(s.idx, s.stepType, s.status);
  } else {
    db.exec(`
      CREATE TABLE IF NOT EXISTS steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0,
        metadata BLOB
      );
    `);
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)',
    );
    for (const s of steps) {
      stmt.run(
        s.idx,
        s.stepType,
        s.status,
        s.createdAt ? encodeMetadataTimestamp(s.createdAt) : null,
      );
    }
  }
  db.close();
  return dbPath;
}

async function writeUndeliveredMessage(
  profile: string,
  nativeId: string,
  msgId: string,
  payload: Record<string, unknown>,
): Promise<{ sentinelPath: string; jsonPath: string }> {
  const messagesDir = join(profile, 'brain', nativeId, '.system_generated', 'messages');
  const undeliveredDir = join(messagesDir, 'undelivered');
  await mkdir(undeliveredDir, { recursive: true });
  const jsonPath = join(messagesDir, `${msgId}.json`);
  const sentinelPath = join(undeliveredDir, msgId);
  await writeFile(jsonPath, JSON.stringify(payload), 'utf8');
  await writeFile(sentinelPath, '', 'utf8');
  return { sentinelPath, jsonPath };
}

function sendRawUds(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buf = '';
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      socket.destroy();
      try {
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function createFakeBridge(conversationId: string): AgyAppBridge {
  return {
    async health() {
      return {
        ok: true,
        protocolVersion: 1,
        canSend: true,
        canCreate: false,
        canInterrupt: false,
      };
    },
    async send() {
      return { conversationId };
    },
    async create() {
      return { conversationId };
    },
  };
}

test('finished background task clears waiting immediately during model generation stall and reflects queued user inbox across all 4 endpoints', async (t) => {
  clearWaitReaderCache();
  clearWaitStepAuthorityCache();
  clearUndeliveredInboxCache();

  const root = await mkdtemp(join(tmpdir(), 'agy-app-stall-proj-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const taskId = `${nativeId}/task-23922`;
  const plannerStartIso = '2026-12-31T13:56:58.000Z';
  const writeSummary = (status: string, notFullyIdle: number) =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Release Coordinator',
        updatedAt: '2026-12-31 13:56:58+00:00',
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  writeSummary('CASCADE_RUN_STATUS_RUNNING', 1);
  await writeFile(
    transcriptPath,
    [
      {
        step_index: 23920,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-31T13:56:20Z',
        content: '<USER_REQUEST>\nPublish release tags\n</USER_REQUEST>',
      },
      {
        step_index: 23921,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-31T13:56:30Z',
        tool_calls: [{ name: 'run_command', args: { toolSummary: 'Push release tags' } }],
      },
      {
        step_index: 23922,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-31T13:56:47Z',
        content: `Created At: 2026-12-31T21:56:47+08:00\nTool is running as a background task with task id: ${taskId}\nTask Description: git push origin main`,
      },
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
    'utf8',
  );

  // Phase 1: Both task-23922 (status=2) and step 23923 PLANNER_RESPONSE (status=2) are active.
  await seedConversationStepsDb(profile, nativeId, [
    {
      idx: 23922,
      stepType: 132,
      status: RUNNING_NATIVE_STEP_STATUS,
      createdAt: '2026-12-31T13:56:47.000Z',
    },
    {
      idx: 23923,
      stepType: PLANNER_RESPONSE_STEP_TYPE,
      status: RUNNING_NATIVE_STEP_STATUS,
      createdAt: plannerStartIso,
    },
  ]);

  const makeAdapter = () =>
    createAgyAppAdapter({
      profile,
      bridge: createFakeBridge(nativeId),
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });

  const adapter = makeAdapter();
  t.after(() => adapter.close?.());

  const assertAllEndpoints = async () => {
    const [listed] = await adapter.list();
    const looked = await adapter.lookup(nativeId);
    const readDetail = await adapter.read(nativeId);
    const observed = await adapter.readObserved!(nativeId, {
      changedTurns: [],
      rewritten: false,
    });
    assert.deepEqual(listed.activity, looked.activity);
    assert.deepEqual(listed.activity, readDetail.session.activity);
    assert.deepEqual(listed.activity, observed.detail.session.activity);
    return { listed, readDetail };
  };

  const phase1 = await assertAllEndpoints();
  assert.equal(phase1.listed.activity?.state, 'running');
  assert.deepEqual(
    phase1.listed.activity?.waiting?.map((w) => w.id),
    [taskId],
  );
  assert.deepEqual(phase1.listed.activity?.focus, {
    text: '模型生成中',
    since: plannerStartIso,
  });

  // Phase 2: task-23922 finishes (DB step 23922 -> status=3 DONE + undelivered finish receipt),
  // while step 23923 remains stuck generating and transcript_full.jsonl has NOT consumed the receipt yet.
  await seedConversationStepsDb(profile, nativeId, [
    { idx: 23922, stepType: 132, status: 3, createdAt: '2026-12-31T13:56:47.000Z' },
    {
      idx: 23923,
      stepType: PLANNER_RESPONSE_STEP_TYPE,
      status: RUNNING_NATIVE_STEP_STATUS,
      createdAt: plannerStartIso,
    },
  ]);
  const taskReceipt = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'receipt-23922',
    recipient: nativeId,
    sender: taskId,
    priority: 'MESSAGE_PRIORITY_HIGH',
    timestamp: '2026-12-31T13:57:04.273Z',
    renderDetails: { messageTitle: 'Push release tags finished' },
    content: `Task id "${taskId}" finished with result:\nDuration: 16s\nCommand exited with code 0.`,
  });

  const phase2 = await assertAllEndpoints();
  assert.equal(phase2.listed.activity?.state, 'running');
  assert.equal(
    phase2.listed.activity?.waiting,
    undefined,
    'finished background task must be cleared from waiting immediately even before transcript consumption',
  );
  assert.deepEqual(phase2.listed.activity?.focus, {
    text: '模型生成中',
    since: plannerStartIso,
  });

  // Phase 3: Fresh cold adapter instance (simulating daemon restart) sees the exact same clean projection.
  const freshAdapter = makeAdapter();
  t.after(() => freshAdapter.close?.());
  const coldDetail = await freshAdapter.read(nativeId);
  assert.equal(coldDetail.session.activity?.waiting, undefined);
  assert.deepEqual(coldDetail.session.activity?.focus, {
    text: '模型生成中',
    since: plannerStartIso,
  });

  // Phase 4: Two unconsumed user messages arrive in undelivered/ while model generation is still stalled.
  const u1 = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'u1',
    recipient: nativeId,
    sender: 'user',
    priority: 'MESSAGE_PRIORITY_HIGH',
    timestamp: '2026-12-31T13:59:33Z',
  });
  const u2 = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'u2',
    recipient: nativeId,
    sender: 'user',
    priority: 'MESSAGE_PRIORITY_HIGH',
    timestamp: '2026-12-31T14:09:15Z',
  });

  const phase4 = await assertAllEndpoints();
  assert.equal(phase4.listed.activity?.state, 'running');
  assert.equal(phase4.listed.activity?.waiting, undefined);
  assert.deepEqual(phase4.listed.activity?.focus, {
    text: '模型生成中（2 条消息排队待消费）',
    since: plannerStartIso,
  });

  // Phase 5: Explicit native `update_focus` on the active turn still overrides derived runtimeFocus on detail reads.
  await appendFile(
    transcriptPath,
    JSON.stringify({
      step_index: 23923,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'RUNNING',
      created_at: '2026-12-31T14:10:00Z',
      tool_calls: [{ name: 'update_focus', args: { focus: 'Checking CI pipelines…' } }],
    }) + '\n',
    'utf8',
  );
  const withExplicitFocus = await adapter.read(nativeId);
  assert.deepEqual(withExplicitFocus.session.activity?.focus, {
    text: 'Checking CI pipelines…',
    since: '2026-12-31T14:10:00.000Z',
  });

  // Phase 6: Generation finishes (status=7 ERROR + retry status=3 DONE), inbox drains, session becomes IDLE.
  await unlink(taskReceipt.sentinelPath);
  await unlink(u1.sentinelPath);
  await unlink(u2.sentinelPath);
  await seedConversationStepsDb(profile, nativeId, [
    { idx: 23922, stepType: 132, status: 3, createdAt: '2026-12-31T13:56:47.000Z' },
    { idx: 23923, stepType: PLANNER_RESPONSE_STEP_TYPE, status: 7, createdAt: plannerStartIso },
    {
      idx: 23925,
      stepType: PLANNER_RESPONSE_STEP_TYPE,
      status: 3,
      createdAt: '2026-12-31T14:16:24.000Z',
    },
  ]);
  writeSummary('CASCADE_RUN_STATUS_IDLE', 0);

  const phase6 = await assertAllEndpoints();
  assert.deepEqual(phase6.listed.activity, { state: 'idle' });
});

test('conversation DB step authority closes terminal tasks (3/4/5/6/7) and linked timers without creating WAL/SHM sidecars, and ignores stale planner steps', async (t) => {
  clearWaitReaderCache();
  clearWaitStepAuthorityCache();
  clearUndeliveredInboxCache();

  const root = await mkdtemp(join(tmpdir(), 'agy-step-auth-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const taskDone = `${nativeId}/task-10`;
  const taskInvalid = `${nativeId}/task-11`;
  const taskCompacted = `${nativeId}/task-12`;
  const taskCanceled = `${nativeId}/task-13`;
  const taskError = `${nativeId}/task-14`;
  const taskRunning = `${nativeId}/task-15`;
  const taskPending = `${nativeId}/task-16`;
  const timerTask = `${nativeId}/task-20`;
  const nowIso = '2026-12-31T14:00:00.000Z';

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      ...[
        taskDone,
        taskInvalid,
        taskCompacted,
        taskCanceled,
        taskError,
        taskRunning,
        taskPending,
      ].map((id, i) => ({
        step_index: 10 + i,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${id}\nTask Description: job-${i}`,
      })),
      {
        step_index: 19,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: 3600, Prompt: 'Check release status' } },
        ],
      },
      {
        step_index: 20,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${timerTask}\nTask Description: Timer: 1h, Prompt: Check release status`,
      },
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
    'utf8',
  );

  // DB marks 10..14 and timer backing task 20 terminal; 15 (RUNNING) and 16 (PENDING) remain live.
  // Also include a stale historical PLANNER_RESPONSE (idx=5, status=2) superseded by newer tool step idx=21.
  await seedConversationStepsDb(
    profile,
    nativeId,
    [
      { idx: 5, stepType: PLANNER_RESPONSE_STEP_TYPE, status: RUNNING_NATIVE_STEP_STATUS },
      { idx: 10, stepType: 132, status: 3 },
      { idx: 11, stepType: 132, status: 4 },
      { idx: 12, stepType: 132, status: 5 },
      { idx: 13, stepType: 132, status: 6 },
      { idx: 14, stepType: 132, status: 7 },
      { idx: 15, stepType: 132, status: 2 },
      { idx: 16, stepType: 132, status: 1 },
      { idx: 20, stepType: 132, status: 6 },
      { idx: 21, stepType: 132, status: 2 },
    ],
    { omitMetadataColumn: true },
  );

  const waits = await resolveSessionWaitItems(profile, {
    nativeId,
    nativeStatus: 'CASCADE_RUN_STATUS_RUNNING',
    notFullyIdle: true,
  });
  assert.deepEqual(
    waits.map((w) => `${w.kind}:${w.id}`),
    [`task:${taskRunning}`, `task:${taskPending}`],
    'all terminal DB steps (3/4/5/6/7) and linked canceled timer must be removed; live 1/2 tasks stay',
  );

  // Stale historical planner step (idx=5) must NOT trigger model-generation focus because idx=21 is latest.
  assert.equal(await readRunningPlannerStep(profile, nativeId), undefined);
  assert.equal(await resolveNativeRunningFocus(profile, nativeId), undefined);

  // Immutable read-only URI must not create `-wal` or `-shm` sidecar files on a clean DB.
  const convFiles = await readdir(join(profile, 'conversations'));
  assert.deepEqual(convFiles, [`${nativeId}.db`]);
});

test('undelivered inbox closes finished/canceled/expired/bulk-stop tasks without DB, while preserving still-running notices and rejecting non-authoritative senders or symlinks', async (t) => {
  clearWaitReaderCache();
  clearWaitStepAuthorityCache();
  clearUndeliveredInboxCache();

  const root = await mkdtemp(join(tmpdir(), 'agy-inbox-wait-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const tFinished = `${nativeId}/task-101`;
  const tCanceled = `${nativeId}/task-102`;
  const tStillRunning = `${nativeId}/task-103`;
  const tQuotedByPeer = `${nativeId}/task-104`;
  const tTimer = `${nativeId}/task-105`;
  const nowIso = '2026-12-31T14:00:00.000Z';

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      ...[tFinished, tCanceled, tStillRunning, tQuotedByPeer].map((id, idx) => ({
        step_index: 101 + idx,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${id}\nTask Description: cmd-${idx}`,
      })),
      {
        step_index: 104,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: 600, Prompt: 'Watch CI status' } },
        ],
      },
      {
        step_index: 105,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${tTimer}\nTask Description: Timer: 10m, Prompt: Watch CI status`,
      },
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
    'utf8',
  );

  // Authoritative terminal receipts: finished, canceled, and one-shot Timer has expired.
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-fin',
    recipient: nativeId,
    sender: tFinished,
    content: `Task id "${tFinished}" finished with result:\nCommand exited with code 0.`,
  });
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-can',
    recipient: nativeId,
    sender: tCanceled,
    renderDetails: { messageTitle: 'cmd-1 was canceled' },
    content: `Task id "${tCanceled}" was canceled with result:\nTool execution was canceled`,
  });
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-timer',
    recipient: nativeId,
    sender: tTimer,
    renderDetails: { messageTitle: '10m timer: Timer has expired' },
    content: 'Watch CI status',
  });

  // Non-terminal progress notification (even when command snippet contains "finished").
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-still',
    recipient: nativeId,
    sender: tStillRunning,
    renderDetails: { messageTitle: 'Long build: Notification timeout reached' },
    content: `Background command is still running after 180s: grep 'Task id "${tStillRunning}" finished' log.txt`,
  });

  // Peer agent message and user message mentioning task-104 must NOT close task-104.
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-peer',
    recipient: nativeId,
    sender: randomUUID(),
    content: `FYI Task id "${tQuotedByPeer}" finished according to log`,
  });
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-user',
    recipient: nativeId,
    sender: 'user',
    content: `Is Task id "${tQuotedByPeer}" finished yet?`,
  });

  // Symlinked receipt pointing outside brain directory must fail closed.
  const outside = join(root, 'outside-receipt.json');
  await writeFile(
    outside,
    JSON.stringify({
      sender: tQuotedByPeer,
      content: `Task id "${tQuotedByPeer}" finished with result: ok`,
    }),
    'utf8',
  );
  const messagesDir = join(profile, 'brain', nativeId, '.system_generated', 'messages');
  const symId = randomUUID();
  await symlink(outside, join(messagesDir, `${symId}.json`));
  await writeFile(join(messagesDir, 'undelivered', symId), '', 'utf8');

  const inbox = readNativeUndeliveredInbox(profile, nativeId);
  assert.equal(inbox.undeliveredUserCount, 1);
  assert.equal(inbox.hasUndeliveredUserMessages, true);
  assert.equal(inbox.hasBulkStop, false);
  assert.deepEqual([...inbox.terminalTaskIds].sort(), [tFinished, tCanceled, tTimer].sort());

  const waits = await resolveSessionWaitItems(profile, {
    nativeId,
    nativeStatus: 'CASCADE_RUN_STATUS_RUNNING',
    notFullyIdle: true,
  });
  assert.deepEqual(
    waits.map((w) => `${w.kind}:${w.id}`),
    [`task:${tStillRunning}`, `task:${tQuotedByPeer}`],
    'finished/canceled/expired tasks & linked timer close; still-running and peer/user/symlink mentions stay open',
  );

  // Without DB, unconsumed user inbox still surfaces a clear running focus.
  assert.deepEqual(await resolveNativeRunningFocus(profile, nativeId), {
    text: '运行中（1 条消息排队待消费）',
  });

  // System bulk-stop notice in undelivered/ clears every remaining wait immediately.
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-bulk',
    recipient: nativeId,
    sender: 'system',
    content: '[Notice] All your subagents and background tasks have been stopped.',
  });
  const afterBulkStop = await resolveSessionWaitItems(profile, {
    nativeId,
    nativeStatus: 'CASCADE_RUN_STATUS_RUNNING',
    notFullyIdle: true,
  });
  assert.deepEqual(afterBulkStop, []);
});

test('wait-scanner and incremental wait-reader close tasks on terminal same-step_index rows and keep still-running SYSTEM_MESSAGE tasks open', async (t) => {
  clearWaitReaderCache();
  const root = await mkdtemp(join(tmpdir(), 'agy-wait-step-row-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const taskA = `${nativeId}/task-42`;
  const taskB = `${nativeId}/task-43`;
  const taskC = `${nativeId}/task-44`;

  const initialRows = [
    {
      step_index: 42,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-31T14:00:00Z',
      content: `Tool is running as a background task with task id: ${taskA}\nTask Description: build A`,
    },
    {
      step_index: 43,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-31T14:00:01Z',
      content: `Tool is running as a background task with task id: ${taskB}\nTask Description: build B`,
    },
    {
      step_index: 44,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-31T14:00:02Z',
      content: `Tool is running as a background task with task id: ${taskC}\nTask Description: build C`,
    },
  ];
  await writeFile(filePath, initialRows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8');

  // Prime incremental reader cache on all 3 open tasks.
  const open = await readTranscriptWaitItems(profile, nativeId);
  assert.deepEqual(
    open.map((item) => item.id),
    [taskA, taskB, taskC],
  );

  // Append:
  // 1) A terminal same-step_index row for step 42 (no "task-42" text in content),
  // 2) A batched SYSTEM_MESSAGE where task-43 is still running (NotificationTimeoutSeconds)
  //    while task-44 finished.
  const appendedRows = [
    {
      step_index: 42,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-31T14:00:10Z',
      content: 'Command exited with code 0.',
    },
    {
      step_index: 45,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-31T14:01:00Z',
      content: [
        '<SYSTEM_MESSAGE>',
        `[Message] timestamp=2026-12-31T14:01:00Z sender=${taskB} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: npm test`,
        `[Message] timestamp=2026-12-31T14:01:01Z sender=${taskC} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskC}" finished with result: ok`,
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
    },
  ];
  await appendFile(filePath, appendedRows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8');

  const fullScan = scanTranscriptWaits([...initialRows, ...appendedRows], Date.now(), {
    sessionId: nativeId,
  });
  const incremental = await readTranscriptWaitItems(profile, nativeId);
  assert.deepEqual(
    fullScan.map((item) => item.id),
    [taskB],
  );
  assert.deepEqual(
    incremental.map((item) => item.id),
    [taskB],
  );
});

test('turnObserver publishes session update when waiting clears and runtime focus changes during stall', async (t) => {
  clearWaitReaderCache();
  clearWaitStepAuthorityCache();
  clearUndeliveredInboxCache();

  const root = await mkdtemp(join(tmpdir(), 'agy-observer-focus-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const taskId = `${nativeId}/task-55`;
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 54,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-31T14:00:00Z',
        content: '<USER_REQUEST>\nRun checks\n</USER_REQUEST>',
      },
      {
        step_index: 55,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-31T14:00:02Z',
        content: `Tool is running as a background task with task id: ${taskId}\nTask Description: checks`,
      },
    ]
      .map((r) => JSON.stringify(r) + '\n')
      .join(''),
    'utf8',
  );
  await seedConversationStepsDb(profile, nativeId, [
    { idx: 55, stepType: 132, status: 2, createdAt: '2026-12-31T14:00:02.000Z' },
    {
      idx: 56,
      stepType: PLANNER_RESPONSE_STEP_TYPE,
      status: 2,
      createdAt: '2026-12-31T14:00:05.000Z',
    },
  ]);

  const changes: NativeChange[] = [];
  const overlay = createAppOverlay(profile);
  const observer = createAppTurnObserver({
    profile,
    coalesceMessagesMs: 0,
    hasListeners: () => true,
    isClosed: () => false,
    publish: (change) => changes.push(change),
    lookupSession: async (id) => ({
      nativeId: id,
      title: 'Stall Observer',
      cwd: work,
      updatedAt: '2026-12-31T14:00:05.000Z',
      nativeStatus: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: true,
    }),
    checkWriters: async () => new Set([nativeId]),
    waitingForSession: (session) => resolveSessionWaitItems(profile, session),
    runtimeFocusForSession: (session, isRunning) =>
      isRunning ? resolveNativeRunningFocus(profile, session.nativeId) : Promise.resolve(undefined),
    hydrateOverlay: (id) => overlay.hydrateOverlay(id),
    hasActivePendingTurn: (id, running) => overlay.hasActivePendingTurn(id, running),
    applyOverlay: (id, snap, opts) => overlay.applyOverlay(id, snap, opts),
    activityFor: (sess, writers, waiting, focus) =>
      overlay.activityFor(sess, writers, waiting, focus),
  });
  t.after(() => observer.clear());

  await observer.reconcileNow(nativeId);
  changes.length = 0;

  // Task 55 completes -> trigger a session-scope file observation and confirm observer emits `session`.
  await seedConversationStepsDb(profile, nativeId, [
    { idx: 55, stepType: 132, status: 3, createdAt: '2026-12-31T14:00:02.000Z' },
    {
      idx: 56,
      stepType: PLANNER_RESPONSE_STEP_TYPE,
      status: 2,
      createdAt: '2026-12-31T14:00:05.000Z',
    },
  ]);
  observer.handleObservedFileChange({ nativeId, scope: 'session' });
  await observer.reconcileNow(nativeId);
  assert.ok(
    changes.some((c) => c.nativeId === nativeId && c.scope === 'session'),
    'clearing waiting task must emit a session change hint',
  );
  changes.length = 0;

  // User message enters undelivered/ -> focus text updates from "模型生成中" to include queued count.
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'obs-u1',
    recipient: nativeId,
    sender: 'user',
  });
  observer.handleObservedFileChange({ nativeId, scope: 'session' });
  await observer.reconcileNow(nativeId);
  assert.ok(
    changes.some((c) => c.nativeId === nativeId && c.scope === 'session'),
    'focus transition to queued user inbox must emit a session change hint',
  );
});

test('agy-app honestly declares no external interrupt capability across detail, adapter.interrupt(), and Sidecar UDS bridge', async (t) => {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'agy-int-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Running App Chat',
      updatedAt: '2026-12-31 14:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-31T14:00:00Z',
        content: '<USER_REQUEST>\nLong running turn\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-31T14:00:01Z',
        content: 'Working...',
      },
    ]
      .map((r) => JSON.stringify(r) + '\n')
      .join(''),
    'utf8',
  );

  // 1. Live Sidecar explicitly reports canInterrupt: false and rejects op:'interrupt' with 409 interrupt_unavailable
  //    without ever invoking agentapi.
  let runnerCalls = 0;
  const socketPath = join(root, 'bridge.sock');
  const sidecar = await startAgyAppSidecar({
    socketPath,
    projectId: 'proj-1',
    projectCwd: work,
    runner: {
      async run() {
        runnerCalls += 1;
        return { stdout: '{}', stderr: '' };
      },
    },
  });
  t.after(() => sidecar.close());

  const bridge = createAgyAppBridgeClient(socketPath);
  const health = await bridge.health(true);
  assert.equal(health?.ok, true);
  assert.equal(health?.canSend, true);
  assert.equal(health?.canCreate, true);
  assert.equal(health?.canInterrupt, false);

  const interruptReply = await sendRawUds(socketPath, {
    op: 'interrupt',
    conversationId: nativeId,
    turnId: 'turn-0',
  });
  assert.deepEqual(interruptReply, {
    ok: false,
    code: 'interrupt_unavailable',
    message: APP_INTERRUPT_UNAVAILABLE_REASON,
    status: 409,
  });
  const invalidInterruptReply = await sendRawUds(socketPath, {
    op: 'interrupt',
    conversationId: '../bad',
  });
  assert.equal(invalidInterruptReply.ok, false);
  assert.equal(invalidInterruptReply.code, 'invalid_request');
  assert.equal(invalidInterruptReply.status, 400);
  assert.equal(runnerCalls, 0, 'interrupt request must never shell out to agentapi');

  // 2. Older Sidecar omitting `canInterrupt` normalizes honestly to `canInterrupt: false`.
  const legacySock = join(root, 'legacy.sock');
  const legacyServer: Server = createServer((socket) => {
    socket.once('data', () => {
      socket.end(
        JSON.stringify({ ok: true, protocolVersion: 1, canSend: true, canCreate: false }) + '\n',
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    legacyServer.once('error', reject);
    legacyServer.listen(legacySock, () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        legacyServer.close(() => resolve());
      }),
  );
  const legacyBridge = createAgyAppBridgeClient(legacySock);
  const legacyHealth = await legacyBridge.health(true);
  assert.equal(legacyHealth?.canInterrupt, false);

  // 3. Adapter read/readObserved never fabricate interruptibleTurnId (while keeping steerableTurnId),
  //    and adapter.interrupt() fails honestly with 409 interrupt_unavailable (or 404 for unknown session).
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read(nativeId);
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.session.activity?.state, 'running');
  assert.equal(detail.steerableTurnId, 'turn-0');
  assert.equal(detail.interruptibleTurnId, undefined);

  const observed = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(observed.detail.interruptibleTurnId, undefined);

  await assert.rejects(
    () => adapter.interrupt!(nativeId, 'turn-0'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'interrupt_unavailable');
      assert.equal((error as { status?: number }).status, 409);
      assert.equal(error.message, APP_INTERRUPT_UNAVAILABLE_REASON);
      return true;
    },
  );

  await assert.rejects(
    () => adapter.interrupt!(randomUUID(), 'turn-0'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'session_not_found');
      assert.equal((error as { status?: number }).status, 404);
      return true;
    },
  );
});

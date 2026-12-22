import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgyAppAdapter } from '../src/app.ts';
import { createAgyAdapter } from '../src/index.ts';
import { readTranscriptWaitItems } from '../src/wait-tracker.ts';
import { seedAppDb } from './app-fixture.ts';
import { seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

test('an idle main turn with a background task stays idle across catalog and detail reads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'app-wait-'));
  const profile = join(root, 'antigravity');
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  const file = join(logs, 'transcript_full.jsonl');
  await mkdir(logs, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = id + '/task-1';
  const updatedAt = '2026-01-01T00:01:00.000Z';
  const row = { id, cwd: root, title: 'Build', updatedAt, notFullyIdle: 1 };
  seedAppDb(profile, [row]);
  await writeFile(
    file,
    [
      { step_index: 0, type: 'USER_INPUT', content: 'Build' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: ' + task,
      },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'In progress' },
    ]
      .map((entry) => JSON.stringify({ created_at: updatedAt, ...entry }) + '\n')
      .join(''),
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([id]),
  });
  t.after(() => adapter.close?.());
  for (let pass = 0; pass < 3; pass++) {
    const [listed] = await adapter.list();
    const lookup = await adapter.lookup(id);
    const { session } = await adapter.read(id);
    assert.equal(listed.activity?.state, 'idle');
    assert.deepEqual(
      listed.activity?.waiting?.map((item) => item.id),
      [task],
    );
    assert.deepEqual(listed.activity, lookup.activity);
    assert.deepEqual(listed.activity, session.activity);
  }

  seedAppDb(profile, [{ ...row, status: 'CASCADE_RUN_STATUS_RUNNING' }]);
  assert.equal((await adapter.list())[0].activity?.state, 'running');
  await appendFile(
    file,
    JSON.stringify({
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      content: 'sender=' + task,
    }) + '\n',
  );
  assert.deepEqual((await adapter.list())[0].activity, { state: 'running' });
  seedAppDb(profile, [{ ...row, notFullyIdle: 0 }]);
  assert.deepEqual((await adapter.list())[0].activity, { state: 'idle' });
  assert.deepEqual((await adapter.lookup(id)).activity, { state: 'idle' });
});

test('unchanged transcript receipts expire on the timer deadline', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'timer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const start = Date.parse('2026-01-01T00:00:00Z');
  await writeFile(
    join(logs, 'transcript_full.jsonl'),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: new Date(start).toISOString(),
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Wake up' } }],
    }) + '\n',
  );
  const open = await readTranscriptWaitItems(profile, id, start);
  assert.deepEqual(
    open.map((item) => item.kind),
    ['timer'],
  );
  assert.equal(await readTranscriptWaitItems(profile, id, start + 999), open);
  assert.deepEqual(await readTranscriptWaitItems(profile, id, start + 1000), []);
});

test('agy-app idle session with zombie transcript task never flaps even while desktop daemon is alive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'app-wait-zombie-'));
  const profile = join(root, 'antigravity');
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  const file = join(logs, 'transcript_full.jsonl');
  await mkdir(logs, { recursive: true });
  // Simulate a live Antigravity Desktop daemon so default `heldAgyAppWriters` returns all IDs.
  await mkdir(join(profile, 'daemon'), { recursive: true });
  await writeFile(join(profile, 'daemon', 'ls_test.json'), JSON.stringify({ pid: process.pid }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const zombieTask = `${id}/task-4028`;
  const updatedAt = '2026-12-15T10:00:00.000Z';
  const updatedDate = new Date(updatedAt);
  seedAppDb(profile, [
    {
      id,
      cwd: root,
      title: 'Historical Idle Chat',
      updatedAt,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);
  await writeFile(
    file,
    [
      { step_index: 0, type: 'USER_INPUT', created_at: updatedAt, content: 'Run long job' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: updatedAt,
        content: `Tool is running as a background task with task id: ${zombieTask}\nTask Description: old background job`,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: updatedAt,
        content: 'Done',
      },
    ]
      .map((entry) => JSON.stringify(entry) + '\n')
      .join(''),
  );
  await utimes(file, updatedDate, updatedDate);

  // Use default `heldAgyAppWriters` (no checkWriters override) with live daemon!
  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
  });
  t.after(() => adapter.close?.());

  const [listed] = await adapter.list();
  const lookup = await adapter.lookup(id);
  const detail = await adapter.read(id);
  const observed = await adapter.readObserved!(id, { changedTurns: [], rewritten: false });

  assert.deepEqual(listed.activity, { state: 'idle' });
  assert.deepEqual(lookup.activity, { state: 'idle' });
  assert.deepEqual(detail.session.activity, { state: 'idle' });
  assert.deepEqual(observed.detail.session.activity, { state: 'idle' });
});

test('agy CLI list, lookup, read, and readObserved share one wait projection for both active and idle sessions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cli-wait-parity-'));
  const profile = join(root, 'antigravity');
  const activeId = randomUUID();
  const idleZombieId = randomUUID();
  const activeLogs = join(profile, 'brain', activeId, '.system_generated', 'logs');
  const zombieLogs = join(profile, 'brain', idleZombieId, '.system_generated', 'logs');
  await mkdir(activeLogs, { recursive: true });
  await mkdir(zombieLogs, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nowIso = new Date().toISOString();
  const liveTask = `${activeId}/task-12`;
  const zombieTask = `${idleZombieId}/task-99`;
  seedSummaryDb(profile, [
    {
      id: activeId,
      cwd: root,
      title: 'CLI Background Wait',
      updatedAt: nowIso,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 1,
    },
    {
      id: idleZombieId,
      cwd: root,
      title: 'CLI Historical Idle',
      updatedAt: '2026-12-15T10:00:00.000Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  await writeFile(
    join(activeLogs, 'transcript_full.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', created_at: nowIso, content: 'Watch build' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${liveTask}\nTask Description: build workspace`,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        content: 'Running in background',
      },
    ]
      .map((entry) => JSON.stringify(entry) + '\n')
      .join(''),
  );
  const zombieFile = join(zombieLogs, 'transcript_full.jsonl');
  await writeFile(
    zombieFile,
    [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-15T10:00:00.000Z',
        content: 'Old run',
      },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-15T10:00:00.000Z',
        content: `Tool is running as a background task with task id: ${zombieTask}\nTask Description: stale build`,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-15T10:00:00.000Z',
        content: 'Finished',
      },
    ]
      .map((entry) => JSON.stringify(entry) + '\n')
      .join(''),
  );
  const zombieDate = new Date('2026-12-15T10:00:00.000Z');
  await utimes(zombieFile, zombieDate, zombieDate);

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([activeId]),
    connectRpc: async () => {
      throw new Error('local DB/transcript reads must not spawn RPC');
    },
  });
  t.after(() => adapter.close?.());

  const listed = await adapter.list();
  const listedActive = listed.find((s) => s.nativeId === activeId);
  const listedZombie = listed.find((s) => s.nativeId === idleZombieId);

  const lookupActive = await adapter.lookup(activeId);
  const readActive = await adapter.read(activeId);
  const observedActive = await adapter.readObserved!(activeId, {
    changedTurns: [],
    rewritten: false,
  });

  assert.equal(listedActive?.activity?.state, 'idle');
  assert.deepEqual(
    listedActive?.activity?.waiting?.map((item) => item.id),
    [liveTask],
  );
  assert.deepEqual(listedActive?.activity, lookupActive.activity);
  assert.deepEqual(listedActive?.activity, readActive.session.activity);
  assert.deepEqual(listedActive?.activity, observedActive.detail.session.activity);

  const lookupZombie = await adapter.lookup(idleZombieId);
  const readZombie = await adapter.read(idleZombieId);
  const observedZombie = await adapter.readObserved!(idleZombieId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.deepEqual(listedZombie?.activity, { state: 'idle' });
  assert.deepEqual(lookupZombie.activity, { state: 'idle' });
  assert.deepEqual(readZombie.session.activity, { state: 'idle' });
  assert.deepEqual(observedZombie.detail.session.activity, { state: 'idle' });
});

test('stale idle DB row (notFullyIdle=0) deep-scans on agy-app pendingTurn/newer transcript and on agy CLI writer/activeTurn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-stale-db-wait-'));
  const profile = join(root, 'antigravity');
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  const file = join(logs, 'transcript_full.jsonl');
  await mkdir(logs, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const task = `${id}/task-700`;
  const updatedAt = '2026-12-20T08:00:00.000Z';
  const updatedDate = new Date(updatedAt);
  const dbRow = {
    id,
    cwd: root,
    title: 'Stale DB Wait',
    updatedAt,
    status: 'CASCADE_RUN_STATUS_IDLE',
    notFullyIdle: 0,
  };
  seedAppDb(profile, [dbRow]);
  await writeFile(
    file,
    [
      { step_index: 0, type: 'USER_INPUT', created_at: updatedAt, content: 'Start task' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: updatedAt,
        content: `Tool is running as a background task with task id: ${task}\nTask Description: active work`,
      },
    ]
      .map((entry) => JSON.stringify(entry) + '\n')
      .join(''),
  );
  await utimes(file, updatedDate, updatedDate);

  // 1a. agy-app: daemon writer alone does NOT trigger deep scan when transcript is not newer than DB.
  const appAdapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([id]),
    bridge: {
      health: async () => ({ ok: true, protocolVersion: 1, canSend: true, canCreate: false }),
      send: async () => ({ conversationId: id }),
      create: async () => ({ conversationId: id }),
    },
  });
  t.after(() => appAdapter.close?.());
  assert.deepEqual((await appAdapter.list())[0].activity, { state: 'idle' });
  assert.deepEqual((await appAdapter.lookup(id)).activity, { state: 'idle' });
  assert.deepEqual((await appAdapter.read(id)).session.activity, { state: 'idle' });

  // 1b. agy-app: once `send()` activates `pendingTurn`, all 4 endpoints deep-scan and surface the task.
  await appAdapter.send!(id, 'check progress');
  const [pendingListed] = await appAdapter.list();
  const pendingLookup = await appAdapter.lookup(id);
  const pendingRead = await appAdapter.read(id);
  const pendingObserved = await appAdapter.readObserved!(id, {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(pendingListed.activity?.state, 'running');
  assert.deepEqual(
    pendingListed.activity?.waiting?.map((w) => w.id),
    [task],
  );
  assert.deepEqual(pendingListed.activity, pendingLookup.activity);
  assert.deepEqual(pendingListed.activity, pendingRead.session.activity);
  assert.deepEqual(pendingListed.activity, pendingObserved.detail.session.activity);

  // 1c. agy-app: without pendingTurn, if transcript mtime is >1s newer than stale DB updatedAt,
  // all 4 endpoints deep-scan and surface the fresh task consistently.
  const freshAppAdapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([id]),
  });
  t.after(() => freshAppAdapter.close?.());
  const newerDate = new Date(updatedDate.getTime() + 5000);
  await utimes(file, newerDate, newerDate);
  const [staleListed] = await freshAppAdapter.list();
  const staleLookup = await freshAppAdapter.lookup(id);
  const staleRead = await freshAppAdapter.read(id);
  const staleObserved = await freshAppAdapter.readObserved!(id, {
    changedTurns: [],
    rewritten: false,
  });
  assert.deepEqual(
    staleListed.activity?.waiting?.map((w) => w.id),
    [task],
  );
  assert.deepEqual(staleListed.activity, staleLookup.activity);
  assert.deepEqual(staleListed.activity, staleRead.session.activity);
  assert.deepEqual(staleListed.activity, staleObserved.detail.session.activity);

  // Reset mtime back to DB updatedAt for CLI writer/activeTurn checks.
  await utimes(file, updatedDate, updatedDate);

  // 2. agy CLI: per-session flock writer AND managed activeTurn both deep-scan despite notFullyIdle=0.
  seedSummaryDb(profile, [dbRow]);
  let cliWriterHeld = true;
  let resolvePrompt!: () => void;
  const promptPending = new Promise<void>((resolve) => {
    resolvePrompt = resolve;
  });
  const { rpc } = mockRpc(async (method) => {
    if (method === 'initialize') return { protocolVersion: 1 };
    if (method === 'session/load') return { sessionId: id };
    if (method === 'session/prompt') {
      await promptPending;
      return { stopReason: 'end_turn' };
    }
    return {};
  });
  const cliAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => (cliWriterHeld ? new Set([id]) : new Set()),
    rpc,
  });
  t.after(async () => {
    resolvePrompt();
    await cliAdapter.close?.();
  });

  // Active writer with stale DB -> all 4 CLI paths see the task.
  const [cliListed] = await cliAdapter.list();
  assert.deepEqual(
    cliListed.activity?.waiting?.map((w) => w.id),
    [task],
  );
  assert.deepEqual((await cliAdapter.lookup(id)).activity, cliListed.activity);
  assert.deepEqual((await cliAdapter.read(id)).session.activity, cliListed.activity);
  assert.deepEqual(
    (await cliAdapter.readObserved!(id, { changedTurns: [], rewritten: false })).detail.session
      .activity,
    cliListed.activity,
  );

  // Release external writer, start a managed activeTurn via send() -> still deep-scans across all 4 paths.
  cliWriterHeld = false;
  await cliAdapter.send!(id, 'continue');
  const [turnListed] = await cliAdapter.list();
  assert.equal(turnListed.activity?.state, 'running');
  assert.deepEqual(
    turnListed.activity?.waiting?.map((w) => w.id),
    [task],
  );
  assert.deepEqual((await cliAdapter.lookup(id)).activity?.waiting, turnListed.activity?.waiting);
  assert.deepEqual(
    (await cliAdapter.read(id)).session.activity?.waiting,
    turnListed.activity?.waiting,
  );
  assert.deepEqual(
    (await cliAdapter.readObserved!(id, { changedTurns: [], rewritten: false })).detail.session
      .activity?.waiting,
    turnListed.activity?.waiting,
  );
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActivityWaitItem } from '@ai-pier/core';
import {
  resolveLiveWaiting,
  WAIT_PROCESS_START_TOLERANCE_MS,
  type Inventory,
  type Registration,
} from '../src/activity.ts';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

const at = '2026-12-18T10:00:00.000Z';
const resumedMs = Date.parse('2026-12-20T09:00:00.000Z');

async function setupAdapterFixture(t: test.TestContext, prefix: string) {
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

  let currentInventory: Inventory = { sessions: new Map(), reportsStatus: true };
  const registerLive = async (
    pid: number,
    startedAt: number,
    status: 'idle' | 'busy' | 'waiting' = 'idle',
  ) => {
    const reg: Registration = { sessionId: nativeId, pid, startedAt };
    await writeFile(join(sessionsDir, `${pid}.json`), JSON.stringify({ ...reg, status }));
    const sessions = new Map<string, Registration[]>(
      'sessions' in currentInventory ? currentInventory.sessions : [],
    );
    const existing = sessions.get(nativeId) ?? [];
    sessions.set(nativeId, [...existing.filter((item) => item.pid !== pid), reg]);
    currentInventory = { sessions, reportsStatus: true };
  };
  const clearLive = async (pid?: number) => {
    if (pid !== undefined) {
      await unlink(join(sessionsDir, `${pid}.json`)).catch(() => undefined);
    }
    currentInventory = { sessions: new Map(), reportsStatus: true };
  };
  const setInventory = (next: Inventory) => {
    currentInventory = next;
  };

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: 'claude',
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: async () => currentInventory,
  });
  t.after(() => adapter.close?.());

  return {
    root,
    profile,
    sessionsDir,
    work,
    nativeId,
    file: join(project, `${nativeId}.jsonl`),
    adapter,
    registerLive,
    clearLive,
    setInventory,
  };
}

test('resolveLiveWaiting unit boundaries: dead process, tolerance window, multi-PID, missing startedAt, and probe failure', () => {
  const nativeId = 'sess-unit-1';
  const startMs = Date.parse('2027-01-01T12:00:00.000Z');
  const staleBeforeCutoff = new Date(startMs - WAIT_PROCESS_START_TOLERANCE_MS - 1).toISOString();
  const atCutoff = new Date(startMs - WAIT_PROCESS_START_TOLERANCE_MS).toISOString();
  const afterStart = new Date(startMs + 2_000).toISOString();

  const items: ActivityWaitItem[] = [
    { kind: 'subagent', id: 'old-agent', label: 'Old', since: staleBeforeCutoff },
    { kind: 'task', id: 'edge-task', label: 'Edge', since: atCutoff },
    { kind: 'timer', id: 'new-timer', label: 'New', since: afterStart },
    { kind: 'task', id: 'no-since', label: 'No since' },
  ];

  // Dead process (absent or empty registrations, no inFlight/retained) drops all waits.
  const emptyInv: Inventory = { sessions: new Map(), reportsStatus: true };
  assert.equal(
    resolveLiveWaiting(items, emptyInv, nativeId, { inFlight: false, hasRetained: false }),
    undefined,
  );
  const emptyArrayInv: Inventory = {
    sessions: new Map([[nativeId, []]]),
    reportsStatus: true,
  };
  assert.equal(
    resolveLiveWaiting(items, emptyArrayInv, nativeId, { inFlight: false, hasRetained: false }),
    undefined,
  );

  // Local writer (inFlight or retained) without registration preserves normalized waits.
  assert.equal(
    resolveLiveWaiting(items, emptyInv, nativeId, { inFlight: true, hasRetained: false })?.length,
    4,
  );
  assert.equal(
    resolveLiveWaiting(items, emptyInv, nativeId, { inFlight: false, hasRetained: true })?.length,
    4,
  );

  // Single live registration filters out strictly pre-cutoff items and retains >= cutoff + no-since.
  const singleLive: Inventory = {
    sessions: new Map([[nativeId, [{ sessionId: nativeId, pid: 1001, startedAt: startMs }]]]),
    reportsStatus: true,
  };
  assert.deepEqual(
    resolveLiveWaiting(items, singleLive, nativeId, { inFlight: false, hasRetained: false })?.map(
      (item) => item.id,
    ),
    ['edge-task', 'new-timer', 'no-since'],
  );

  // All waits older than cutoff -> returns undefined (never empty array).
  assert.equal(
    resolveLiveWaiting([items[0]], singleLive, nativeId, { inFlight: false, hasRetained: false }),
    undefined,
  );

  // Multiple live registrations use the earliest valid startedAt.
  const multiLive: Inventory = {
    sessions: new Map([
      [
        nativeId,
        [
          { sessionId: nativeId, pid: 1002, startedAt: startMs + 60_000 },
          { sessionId: nativeId, pid: 1001, startedAt: startMs },
        ],
      ],
    ]),
    reportsStatus: true,
  };
  assert.deepEqual(
    resolveLiveWaiting(items, multiLive, nativeId, { inFlight: false, hasRetained: false })?.map(
      (item) => item.id,
    ),
    ['edge-task', 'new-timer', 'no-since'],
  );

  // If any live registration lacks valid startedAt, fail-safe keeps all normalized waits.
  const missingStart: Inventory = {
    sessions: new Map([
      [
        nativeId,
        [
          { sessionId: nativeId, pid: 1001, startedAt: startMs },
          { sessionId: nativeId, pid: 1002 },
        ],
      ],
    ]),
    reportsStatus: true,
  };
  assert.equal(
    resolveLiveWaiting(items, missingStart, nativeId, { inFlight: false, hasRetained: false })
      ?.length,
    4,
  );

  // Inventory probe failure -> fail-safe keeps all normalized waits.
  const failedInv: Inventory = { reason: 'probe failed' };
  assert.equal(
    resolveLiveWaiting(items, failedInv, nativeId, { inFlight: false, hasRetained: false })?.length,
    4,
  );
});

test('dead CLI process with unclosed historical subagent, task, and timer never outputs waiting across list, lookup, read, and readObserved', async (t) => {
  const { work, nativeId, file, adapter, setInventory } = await setupAdapterFixture(
    t,
    'pier-claude-dead-wait-',
  );
  const rows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Start background jobs then crash' },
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
            id: 'toolu_dead_agent',
            name: 'Agent',
            input: { description: 'Dead subagent', run_in_background: true },
          },
          {
            type: 'tool_use',
            id: 'toolu_dead_bash',
            name: 'Bash',
            input: {
              description: 'Dead shell task',
              command: 'sleep 999',
              run_in_background: true,
            },
          },
          {
            type: 'tool_use',
            id: 'toolu_dead_cron',
            name: 'CronCreate',
            input: { prompt: 'Dead timer' },
          },
        ],
      },
    },
  ];
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  // No live PID, not inFlight, not retained -> zero zombie waits.
  const listed = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const lookup = await adapter.lookup(nativeId);
  const detail = await adapter.read(nativeId);
  const observed = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(listed?.activity, { state: 'idle' });
  assert.deepEqual(lookup.activity, { state: 'idle' });
  assert.deepEqual(detail.session.activity, { state: 'idle' });
  assert.deepEqual(observed.detail.session.activity, { state: 'idle' });

  // When inventory probe fails, fail-safe preserves waits with state: 'unknown'.
  setInventory({ reason: 'inventory unavailable' });
  const unknownListed = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const unknownLookup = await adapter.lookup(nativeId);
  const unknownDetail = await adapter.read(nativeId);
  assert.equal(unknownListed?.activity?.state, 'unknown');
  assert.equal(unknownListed?.activity?.waiting?.length, 3);
  assert.equal(unknownLookup.activity?.state, 'unknown');
  assert.equal(unknownLookup.activity?.waiting?.length, 3);
  assert.equal(unknownDetail.session.activity?.state, 'unknown');
  assert.equal(unknownDetail.session.activity?.waiting?.length, 3);
});

test('resumed session filters historical waits older than live process startedAt while preserving waits from the live process', async (t) => {
  const { work, nativeId, file, adapter, registerLive, clearLive } = await setupAdapterFixture(
    t,
    'pier-claude-resumed-wait-',
  );
  const withinToleranceIso = new Date(resumedMs - 3_000).toISOString();
  const afterResumeIso = new Date(resumedMs + 5_000).toISOString();
  const rows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Old session turn' },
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
            id: 'toolu_stale_old_agent',
            name: 'Agent',
            input: { description: 'Stale from previous process', run_in_background: true },
          },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: withinToleranceIso,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tolerance_task',
            name: 'Bash',
            input: {
              description: 'Within startup tolerance',
              command: 'echo ok',
              run_in_background: true,
            },
          },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: afterResumeIso,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_live_new_agent',
            name: 'Agent',
            input: { description: 'Active in resumed process', run_in_background: true },
          },
        ],
      },
    },
  ];
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await registerLive(42424, resumedMs, 'idle');

  const expectedIds = ['toolu_tolerance_task', 'toolu_live_new_agent'];
  const listed = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const lookup = await adapter.lookup(nativeId);
  const detail = await adapter.read(nativeId);
  const observed = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });

  assert.equal(listed?.activity?.state, 'idle');
  assert.deepEqual(
    listed?.activity?.waiting?.map((item) => item.id),
    expectedIds,
  );
  assert.deepEqual(
    lookup.activity?.waiting?.map((item) => item.id),
    expectedIds,
  );
  assert.deepEqual(
    detail.session.activity?.waiting?.map((item) => item.id),
    expectedIds,
  );
  assert.deepEqual(
    observed.detail.session.activity?.waiting?.map((item) => item.id),
    expectedIds,
  );

  // Once the resumed CLI process exits, all unclosed waits clear immediately.
  await clearLive(42424);
  assert.deepEqual((await adapter.lookup(nativeId)).activity, { state: 'idle' });
});

test('inFlight and retained local writer preserve live waits and clear them after writer exits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-claude-retained-wait-'));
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

  const file = join(project, `${nativeId}.jsonl`);
  const seedId = randomUUID();
  await writeFile(
    file,
    [
      {
        type: 'user',
        uuid: seedId,
        parentUuid: null,
        timestamp: at,
        cwd: work,
        sessionId: nativeId,
        message: { role: 'user', content: 'Old crashed turn' },
      },
      {
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: seedId,
        timestamp: at,
        cwd: work,
        sessionId: nativeId,
        message: {
          role: 'assistant',
          model: 'fixture-model',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_pre_resume_zombie',
              name: 'Agent',
              input: { description: 'Old zombie wait', run_in_background: true },
            },
          ],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  const executable = join(root, 'claude-wait.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const sessions = join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
const registration = join(sessions, process.pid + '.json');
const startedAt = Date.now();
process.on('exit', () => { if (existsSync(registration)) unlinkSync(registration); });
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const id = frame.session_id;
  writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: id, startedAt, status: 'busy' }));
  const jsonl = ${JSON.stringify(file)};
  const prior = JSON.parse(readFileSync(jsonl, 'utf8').trim().split('\\n').at(-1));
  const nowIso = new Date().toISOString();
  appendFileSync(jsonl, JSON.stringify({
    type: 'user', uuid: frame.uuid, parentUuid: prior.uuid, sessionId: id, cwd: process.cwd(), timestamp: nowIso, isSidechain: false, message: frame.message,
  }) + '\\n');
  appendFileSync(jsonl, JSON.stringify({
    type: 'assistant', uuid: randomUUID(), parentUuid: frame.uuid, sessionId: id, cwd: process.cwd(), timestamp: nowIso, isSidechain: false,
    message: { role: 'assistant', model: 'fixture-model', content: [{ type: 'tool_use', id: 'toolu_live_retained', name: 'Agent', input: { description: 'Live retained subagent', run_in_background: true } }] },
  }) + '\\n');
  console.log(JSON.stringify({ session_id: id, type: 'system', subtype: 'init' }));
  console.log(JSON.stringify({ session_id: id, type: 'user', uuid: frame.uuid }));
  const gate = join(${JSON.stringify(root)}, frame.uuid + '.finish');
  watchFile(gate, { interval: 10 }, (st) => {
    if (!st.nlink) return;
    unwatchFile(gate);
    writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: id, startedAt, status: 'idle' }));
    console.log(JSON.stringify({ session_id: id, type: 'result', subtype: 'success', user_message_uuid: frame.uuid }));
  });
});
`,
    { mode: 0o700 },
  );

  const readLiveInventory = async (): Promise<Inventory> => {
    const files = await readdir(sessionsDir);
    const sessions = new Map<string, Registration[]>();
    for (const entry of files) {
      if (!entry.endsWith('.json')) continue;
      const row = JSON.parse(await readFile(join(sessionsDir, entry), 'utf8')) as Registration;
      sessions.set(row.sessionId, [...(sessions.get(row.sessionId) ?? []), row]);
    }
    return { sessions, reportsStatus: true };
  };

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: readLiveInventory,
  });
  t.after(() => adapter.close?.());

  // Before resuming, the historical zombie wait is dropped.
  assert.deepEqual((await adapter.lookup(nativeId)).activity, { state: 'idle' });

  const requestId = randomUUID();
  await adapter.send(nativeId, 'resume with live subagent', [], undefined, { requestId });

  // While inFlight: state is 'running', pre-resume zombie is filtered out, new wait is kept.
  const duringTurn = await adapter.lookup(nativeId);
  assert.equal(duringTurn.activity?.state, 'running');
  assert.deepEqual(
    duringTurn.activity?.waiting?.map((item) => item.id),
    ['toolu_live_retained'],
  );

  // Finish the turn so the writer becomes idle-retained.
  await writeFile(join(root, `${requestId}.finish`), '');
  await t.waitFor(
    async () => {
      const afterTurn = await adapter.lookup(nativeId);
      assert.equal(afterTurn.activity?.state, 'idle');
      assert.deepEqual(
        afterTurn.activity?.waiting?.map((item) => item.id),
        ['toolu_live_retained'],
      );
    },
    { interval: 15 },
  );

  // Closing the adapter terminates the retained writer and clears the wait.
  await adapter.close!();
  const freshAdapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: readLiveInventory,
  });
  t.after(() => freshAdapter.close?.());
  assert.deepEqual((await freshAdapter.lookup(nativeId)).activity, { state: 'idle' });
});

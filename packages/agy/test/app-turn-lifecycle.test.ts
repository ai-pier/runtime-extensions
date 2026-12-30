import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { isPierTurnTerminal, type NativeChange, type NativeTransition } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import {
  createAppTurnLifecycle,
  isSessionBlockingTerminal,
  mapTerminalRangeStatus,
} from '../src/app-turn-lifecycle.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { errorMessageStepType } from '../src/native-errors.ts';
import type { TranscriptSnapshot } from '../src/store.ts';
import { seedAppDb } from './app-fixture.ts';

function userRow(stepIndex: number, text: string, createdAt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function modelRow(
  stepIndex: number,
  text: string,
  createdAt: string,
  status = 'DONE',
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status,
    created_at: createdAt,
    model: 'gemini-4-neon-high',
    content: text,
    ...extra,
  });
}

function encodeNativeErrorStep(message: string, code = 429): Uint8Array {
  const details = new BinaryWriter();
  details.tag(1, WireType.LengthDelimited).string(message);
  details.tag(4, WireType.Varint).bool(false);
  details.tag(7, WireType.Varint).int32(code);
  const errorStep = new BinaryWriter();
  errorStep.tag(3, WireType.LengthDelimited).bytes(details.finish());
  const outer = new BinaryWriter();
  outer.tag(1, WireType.Varint).int32(errorMessageStepType);
  outer.tag(24, WireType.LengthDelimited).bytes(errorStep.finish());
  return outer.finish();
}

function seedConversationErrorDb(profile: string, nativeId: string, stepIndex: number): void {
  const dbPath = join(profile, 'conversations', `${nativeId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      step_payload BLOB NOT NULL
    );
  `);
  db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
    stepIndex,
    errorMessageStepType,
    encodeNativeErrorStep('Quota exhausted for model'),
  );
  db.close();
}

function createBridge(
  conversationId: string,
  onSend?: (input: { conversationId: string; text: string }) => Promise<void> | void,
): AgyAppBridge {
  return {
    async health() {
      return {
        ok: true,
        protocolVersion: 1,
        canSend: true,
        canCreate: true,
      };
    },
    async send(input) {
      await onSend?.(input);
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId };
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(stepMs);
  }
  return predicate();
}

function assertValidNativeTransition(transition: NativeTransition): void {
  const allowedKeys = new Set(['type', 'turnId', 'itemId', 'nativeType']);
  for (const key of Object.keys(transition)) {
    assert.ok(allowedKeys.has(key), `unexpected NativeTransition key: ${key}`);
  }
  assert.equal(typeof transition.turnId, 'string');
  assert.ok(transition.turnId.length > 0);
  assert.equal(
    transition.turnId.startsWith('pending-'),
    false,
    `canonical transition must never use provisional turnId: ${transition.turnId}`,
  );
}

test('1s ultra-fast [SILENT] turn uses one real native turnId for turn.started and turn.completed without premature emission or duplicates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-silent-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Fast Silent Chat',
      updatedAt: '2026-12-29 10:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(866, 'Older request', '2026-12-29T09:59:00Z'),
      modelRow(867, 'Older reply', '2026-12-29T09:59:05Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(nativeId),
    watchFiles: true,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const changes: NativeChange[] = [];
  const stop = await adapter.observe!((change) => changes.push(change));
  t.after(stop);

  await adapter.send(nativeId, 'ping', undefined, undefined, { requestId: 'req-silent-1' });
  // Must NOT emit synthetic pending-* transitions before a native turn exists.
  assert.equal(
    changes.filter((c) => c.transition).length,
    0,
    'send() must not emit provisional pending-* transitions',
  );

  // Step 1: USER_INPUT lands first without PLANNER_RESPONSE while DB is still IDLE.
  // Emits turn.started(turn-868) and MUST NOT prematurely emit turn.completed.
  await appendFile(transcriptPath, userRow(868, 'ping', '2026-12-29T10:00:10Z') + '\n');
  assert.equal(
    await waitForCondition(() =>
      changes.some(
        (c) => c.transition?.type === 'turn.started' && c.transition.turnId === 'turn-868',
      ),
    ),
    true,
  );
  await delay(200);
  assert.equal(
    changes.filter((c) => c.transition?.type === 'turn.completed').length,
    0,
    'USER_INPUT without assistant output must not trigger premature turn.completed',
  );

  // Step 2: [SILENT] reply lands within ~1s while DB remains IDLE (never observed RUNNING).
  await appendFile(transcriptPath, modelRow(869, '[SILENT]', '2026-12-29T10:00:11Z') + '\n');
  assert.equal(
    await waitForCondition(() =>
      changes.some(
        (c) => c.transition?.type === 'turn.completed' && c.transition.turnId === 'turn-868',
      ),
    ),
    true,
  );

  const transitions = changes.filter((c) => c.transition).map((c) => c.transition!);
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-868' },
    { type: 'turn.completed', turnId: 'turn-868' },
  ]);
  for (const tr of transitions) assertValidNativeTransition(tr);

  // Repeated file changes, DB touches, and read() calls must NOT emit duplicates.
  await adapter.read(nativeId);
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Fast Silent Chat Updated',
      updatedAt: '2026-12-29 10:00:15+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await appendFile(transcriptPath, '\n');
  await delay(250);
  assert.equal(changes.filter((c) => c.transition).length, 2);
});

test('P1-2: bridge.send() delayed 400ms after disk flush with live watchFiles emits strict started(turn-2) -> completed(turn-2) and back-to-back turns stay ordered', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-delayed-bridge-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Delayed Bridge Chat',
      updatedAt: '2026-12-29 10:10:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Old turn', '2026-12-29T10:00:00Z'),
      modelRow(1, 'Old answer', '2026-12-29T10:00:02Z'),
    ].join('\n') + '\n',
  );

  let sendCount = 0;
  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: true,
    checkWriters: async () => new Set([nativeId]),
    bridge: createBridge(nativeId, async ({ text }) => {
      sendCount += 1;
      if (sendCount === 1) {
        await appendFile(
          transcriptPath,
          [
            userRow(2, text, '2026-12-29T10:10:01Z'),
            modelRow(3, '[SILENT]', '2026-12-29T10:10:02Z'),
          ].join('\n') + '\n',
        );
        // Simulate slow HTTP receipt returning 400ms AFTER file watcher already saw the flush.
        await delay(400);
      } else {
        await appendFile(
          transcriptPath,
          [
            userRow(4, text, '2026-12-29T10:10:03Z'),
            modelRow(5, 'failed step', '2026-12-29T10:10:04Z', 'ERROR'),
          ].join('\n') + '\n',
        );
      }
    }),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  await adapter.send(nativeId, 'round 1', undefined, undefined, { requestId: 'req-r1' });
  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-2'),
    ),
    true,
  );
  await adapter.send(nativeId, 'round 2', undefined, undefined, { requestId: 'req-r2' });
  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.failed' && tr.turnId === 'turn-4'),
    ),
    true,
  );
  await delay(150);

  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
    { type: 'turn.started', turnId: 'turn-4' },
    { type: 'turn.failed', turnId: 'turn-4' },
  ]);
  for (const tr of transitions) assertValidNativeTransition(tr);
});

test('P1-1: 513-turn historical session produces zero replays across 10 consecutive readObserved() calls and still emits turn 514', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-513-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Long 513-Turn Chat',
      updatedAt: '2026-12-29 09:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const lines: string[] = [];
  for (let i = 0; i < 513; i++) {
    const step = i * 2;
    lines.push(userRow(step, `prompt-${i}`, '2026-12-29T08:00:00Z'));
    // Include one unanswered historical turn in the middle (i === 10) to verify watermark never stalls.
    if (i !== 10) {
      lines.push(modelRow(step + 1, `reply-${i}`, '2026-12-29T08:00:01Z'));
    }
  }
  await writeFile(transcriptPath, lines.join('\n') + '\n');

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  for (let pass = 0; pass < 10; pass++) {
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  }
  assert.equal(
    transitions.length,
    0,
    `513-turn history must emit 0 replays across 10 readObserved calls, got ${transitions.length}`,
  );

  // Append turn 514 (step 1026) -> emits exactly started(turn-1026) -> completed(turn-1026).
  await appendFile(
    transcriptPath,
    [
      userRow(1026, 'prompt-513', '2026-12-29T09:05:00Z'),
      modelRow(1027, 'reply-513', '2026-12-29T09:05:01Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });

  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-1026' },
    { type: 'turn.completed', turnId: 'turn-1026' },
  ]);
});

test('P1-3: concurrent readObserved() suspended at checkWriters() barrier never pairs stale IDLE with a newly running intermediate reply', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-barrier-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeDb = (status: string, notFullyIdle: number, updatedAt: string) =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Barrier Race Chat',
        updatedAt,
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 10:20:00+00:00');
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Old', '2026-12-29T10:15:00Z'),
      modelRow(1, 'Old reply', '2026-12-29T10:15:02Z'),
    ].join('\n') + '\n',
  );

  let enteredFirstCheck!: () => void;
  const firstCheckEntered = new Promise<void>((resolve) => {
    enteredFirstCheck = resolve;
  });
  let releaseFirstCheck!: () => void;
  const firstCheckBarrier = new Promise<void>((resolve) => {
    releaseFirstCheck = resolve;
  });
  let checkCalls = 0;

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => {
      checkCalls += 1;
      if (checkCalls === 1) {
        enteredFirstCheck();
        await firstCheckBarrier;
      }
      return new Set([nativeId]);
    },
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Start readObserved() while DB is IDLE; it stalls inside checkWriters().
  const staleReadPromise = adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  await firstCheckEntered;

  // While stalled, the session enters RUNNING and flushes an intermediate assistant message.
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1, '2026-12-29 10:20:05+00:00');
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Long task', '2026-12-29T10:20:05Z'),
      modelRow(3, 'Working on step 1...', '2026-12-29T10:20:06Z'),
    ].join('\n') + '\n',
  );

  releaseFirstCheck();
  await staleReadPromise;

  assert.equal(
    transitions.filter((tr) => tr.type === 'turn.completed').length,
    0,
    `stale readObserved() must never emit premature turn.completed while RUNNING, got: ${JSON.stringify(transitions)}`,
  );
  assert.deepEqual(transitions, [{ type: 'turn.started', turnId: 'turn-2' }]);

  // Once truly IDLE + notFullyIdle=0, next observation emits turn.completed(turn-2) once.
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 10:20:10+00:00');
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('P1-4: calling adapter.list() immediately after DB flips to IDLE never consumes observer summary baseline or drops turn.completed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-list-race-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeDb = (status: string, notFullyIdle: number, updatedAt: string) =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Summary Watcher Isolation',
        updatedAt,
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 10:30:00+00:00');
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Seed', '2026-12-29T10:25:00Z'),
      modelRow(1, 'Seed reply', '2026-12-29T10:25:02Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(nativeId),
    watchFiles: true,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Enter RUNNING and write full reply while DB stays RUNNING (so transcript watcher cannot emit completed yet).
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1, '2026-12-29 10:30:01+00:00');
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Run job', '2026-12-29T10:30:01Z'),
      modelRow(3, 'Job done', '2026-12-29T10:30:02Z'),
    ].join('\n') + '\n',
  );
  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.started' && tr.turnId === 'turn-2'),
    ),
    true,
  );
  await delay(200);
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  // Flip DB to IDLE and IMMEDIATELY call adapter.list() BEFORE the 120ms summary debounce fires!
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 10:30:03+00:00');
  const listed = await adapter.list();
  assert.equal(listed.find((s) => s.nativeId === nativeId)?.activity?.state, 'idle');

  // Summary watcher must STILL detect RUNNING -> IDLE and emit turn.completed(turn-2).
  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-2'),
    ),
    true,
    `list() must not swallow summary transition; transitions=${JSON.stringify(transitions)}`,
  );
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('P1-5: cold-start RUNNING never replays historical turn-0, while native fast single and back-to-back double turns emit full started+completed pairs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-native-multi-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const runningAtBootId = randomUUID();
  const desktopFastId = randomUUID();
  for (const id of [runningAtBootId, desktopFastId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const bootTranscript = join(
    profile,
    'brain',
    runningAtBootId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const fastTranscript = join(
    profile,
    'brain',
    desktopFastId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );

  // runningAtBootId starts in RUNNING summary, but its transcript tail is already-finished historical turn-0!
  await writeFile(
    bootTranscript,
    [
      userRow(0, 'Pre-boot turn', '2026-12-29T07:00:00Z'),
      modelRow(1, 'Pre-boot reply', '2026-12-29T07:00:05Z'),
    ].join('\n') + '\n',
  );
  // desktopFastId starts IDLE with historical turn-0.
  await writeFile(
    fastTranscript,
    [
      userRow(0, 'Historical turn', '2026-12-29T07:00:00Z'),
      modelRow(1, 'Historical reply', '2026-12-29T07:00:05Z'),
    ].join('\n') + '\n',
  );

  const writeDb = (bootStatus: string, bootNotIdle: number) =>
    seedAppDb(profile, [
      {
        id: runningAtBootId,
        cwd: work,
        title: 'Running At Cold Start',
        updatedAt: '2026-12-29 07:01:00+00:00',
        status: bootStatus,
        notFullyIdle: bootNotIdle,
        appDataDir: basename(profile),
      },
      {
        id: desktopFastId,
        cwd: work,
        title: 'Desktop Fast Turns',
        updatedAt: '2026-12-29 07:00:05+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
        appDataDir: basename(profile),
      },
    ]);
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([runningAtBootId, desktopFastId]),
  });
  t.after(() => adapter.close?.());

  const bySession = new Map<string, NativeTransition[]>();
  const stop = await adapter.observe!((change) => {
    if (!change.transition) return;
    const list = bySession.get(change.nativeId) ?? [];
    list.push(change.transition);
    bySession.set(change.nativeId, list);
  });
  t.after(stop);

  // 1. Cold-start RUNNING session finishes back to IDLE without writing any new turn -> ZERO replay of turn-0!
  await adapter.readObserved!(runningAtBootId, { changedTurns: [], rewritten: false });
  writeDb('CASCADE_RUN_STATUS_IDLE', 0);
  await adapter.readObserved!(runningAtBootId, { changedTurns: [], rewritten: false });
  assert.deepEqual(
    bySession.get(runningAtBootId) ?? [],
    [],
    'cold-start RUNNING with historical completed turn-0 must never replay turn-0',
  );

  // 2. Desktop native completes TWO back-to-back turns (turn-2 and turn-4) BEFORE first observation!
  // Intentionally reuse an older static timestamp to verify byte-offset prefix baseline works without clock assumptions.
  await appendFile(
    fastTranscript,
    [
      userRow(2, 'Fast turn A', '2026-12-29T07:00:10Z'),
      modelRow(3, 'Fast reply A', '2026-12-29T07:00:11Z'),
      userRow(4, 'Fast turn B', '2026-12-29T07:00:12Z'),
      modelRow(5, 'Fast reply B', '2026-12-29T07:00:13Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(desktopFastId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(desktopFastId), [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
    { type: 'turn.started', turnId: 'turn-4' },
    { type: 'turn.completed', turnId: 'turn-4' },
  ]);

  // 3. Subsequent single fast turn between two observations also emits started + completed.
  await appendFile(
    fastTranscript,
    [
      userRow(6, 'Fast turn C', '2026-12-29T07:00:14Z'),
      modelRow(7, 'Fast reply C', '2026-12-29T07:00:15Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(desktopFastId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(desktopFastId)?.slice(-2), [
    { type: 'turn.started', turnId: 'turn-6' },
    { type: 'turn.completed', turnId: 'turn-6' },
  ]);
});

test('P1-6: planner status normalization (INTERRUPTED / IN_PROGRESS / GENERATING / ERROR) and late ERROR_MESSAGE DB correction', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-status-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const statusId = randomUUID();
  const lateErrorId = randomUUID();
  for (const id of [statusId, lateErrorId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: statusId,
      cwd: work,
      title: 'Planner Status Normalization',
      updatedAt: '2026-12-29 12:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
    {
      id: lateErrorId,
      cwd: work,
      title: 'Late Native Error DB',
      updatedAt: '2026-12-29 12:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const statusPath = join(
    profile,
    'brain',
    statusId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const lateErrorPath = join(
    profile,
    'brain',
    lateErrorId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([statusId, lateErrorId]),
  });
  t.after(() => adapter.close?.());

  const bySession = new Map<string, NativeTransition[]>();
  const stop = await adapter.observe!((change) => {
    if (!change.transition) return;
    const list = bySession.get(change.nativeId) ?? [];
    list.push(change.transition);
    bySession.set(change.nativeId, list);
  });
  t.after(stop);

  // 1. PLANNER_RESPONSE IN_PROGRESS must stay non-terminal (emits turn.started only, 0 turn.completed).
  await writeFile(
    statusPath,
    [
      userRow(0, 'streaming task', '2026-12-29T12:00:01Z'),
      modelRow(1, 'still generating...', '2026-12-29T12:00:02Z', 'IN_PROGRESS'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(statusId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(statusId), [{ type: 'turn.started', turnId: 'turn-0' }]);

  // 2. PLANNER_RESPONSE GENERATING also stays non-terminal.
  await appendFile(
    statusPath,
    modelRow(2, 'more partial...', '2026-12-29T12:00:03Z', 'GENERATING') + '\n',
  );
  await adapter.readObserved!(statusId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(statusId), [{ type: 'turn.started', turnId: 'turn-0' }]);

  // 3. PLANNER_RESPONSE INTERRUPTED maps to turn.interrupted (never turn.completed!).
  await appendFile(
    statusPath,
    modelRow(3, 'stopped by user', '2026-12-29T12:00:04Z', 'INTERRUPTED') + '\n',
  );
  await adapter.readObserved!(statusId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(statusId), [
    { type: 'turn.started', turnId: 'turn-0' },
    { type: 'turn.interrupted', turnId: 'turn-0' },
  ]);

  // 4. Late native ERROR_MESSAGE written to conversations/<id>.db AFTER initial assistant text:
  // emits one authoritative turn.failed correction without duplicating on subsequent reads.
  await writeFile(
    lateErrorPath,
    [
      userRow(0, 'quota bound prompt', '2026-12-29T12:01:00Z'),
      modelRow(1, 'initial partial reply', '2026-12-29T12:01:01Z', 'DONE'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(lateErrorId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(lateErrorId), [
    { type: 'turn.started', turnId: 'turn-0' },
    { type: 'turn.completed', turnId: 'turn-0' },
  ]);

  seedConversationErrorDb(profile, lateErrorId, 2);
  await adapter.readObserved!(lateErrorId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(lateErrorId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(lateErrorId), [
    { type: 'turn.started', turnId: 'turn-0' },
    { type: 'turn.completed', turnId: 'turn-0' },
    { type: 'turn.failed', turnId: 'turn-0' },
  ]);
});

test('P2: missing cold-start summary DB never seeds an empty baseline or replays history when DB recovers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-missing-db-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // Transcript already has historical turn-0, while conversation_summaries.db is missing at observe() start!
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Historical before DB mount', '2026-12-29T06:00:00Z'),
      modelRow(1, 'Historical answer', '2026-12-29T06:00:05Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // DB appears later with the existing historical session -> must NOT replay turn-0!
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Recovered DB Chat',
      updatedAt: '2026-12-29 06:00:05+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [], 'recovering summary DB must never replay historical turn-0');

  // New turn appended after recovery emits normally.
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Post-recovery turn', '2026-12-29T14:00:00Z'),
      modelRow(3, 'Post-recovery answer', '2026-12-29T14:00:02Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('PierService.observe receives standard NativeTransition contract on create() and pure unit guards enforce waiting states & bounded session cap', async (t) => {
  // 1. Pure state machine guards: waiting-approval, waiting-input, notFullyIdle, running tool, bounded cap.
  const lifecycle = createAppTurnLifecycle({ maxSessions: 2 });
  const baseSnap = (
    ranges: TranscriptSnapshot['ranges'],
    messages: TranscriptSnapshot['messages'],
    bytes = 100,
  ) => ({ bytes, messages, ranges });

  const sessionBase = {
    nativeId: 's1',
    updatedAt: '2026-12-29T12:00:00Z',
    nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
    notFullyIdle: false,
  };
  lifecycle.seedSessionBaseline('s1', baseSnap([], []));

  const completedSnap = baseSnap(
    [
      {
        id: 'turn-0',
        start: 0,
        end: 2,
        status: 'completed',
        startedAt: '2026-12-29T12:00:01Z',
        completedAt: '2026-12-29T12:00:02Z',
        revision: 'r0',
        previousRevision: '',
      },
    ],
    [
      { id: 'u0', turnId: 'turn-0', role: 'user', text: 'hi' },
      { id: 'a0', turnId: 'turn-0', role: 'assistant', text: 'hello' },
    ],
    200,
  );

  // Every blocking state may emit turn.started(turn-0) once, and MUST suppress turn.completed.
  for (const state of ['running', 'waiting-approval', 'waiting-input'] as const) {
    assert.equal(
      isSessionBlockingTerminal({
        session: sessionBase,
        writers: new Set(),
        activity: { state },
        hasPendingTurn: false,
        hasSettledFinalAnswer: true,
      }),
      true,
    );
    const out = lifecycle.reconcile({
      nativeId: 's1',
      session: sessionBase,
      writers: new Set(),
      activity: { state },
      snapshot: completedSnap,
      hasPendingTurn: false,
    });
    assert.equal(
      out.filter((tr) => tr.type === 'turn.completed').length,
      0,
      `must not emit turn.completed while activity.state=${state}`,
    );
  }

  // notFullyIdle = true must suppress turn.completed even if activity.state === 'idle'.
  assert.deepEqual(
    lifecycle.reconcile({
      nativeId: 's1',
      session: { ...sessionBase, notFullyIdle: true },
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: completedSnap,
      hasPendingTurn: false,
    }),
    [],
  );

  // Running range or running tool inside range must suppress turn.completed.
  assert.equal(mapTerminalRangeStatus('running'), undefined);
  assert.equal(mapTerminalRangeStatus('unknown'), undefined);
  assert.equal(mapTerminalRangeStatus('incomplete'), undefined);
  assert.deepEqual(
    lifecycle.reconcile({
      nativeId: 's1',
      session: sessionBase,
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: baseSnap(
        [
          {
            id: 'turn-0',
            start: 0,
            end: 2,
            status: 'completed',
            revision: 'r0',
            previousRevision: '',
          },
        ],
        [
          { id: 'u0', turnId: 'turn-0', role: 'user', text: 'run' },
          {
            id: 't0',
            turnId: 'turn-0',
            role: 'tool',
            text: 'cmd',
            presentation: { kind: 'tool', name: 'run_command', status: 'running' },
          },
        ],
      ),
      hasPendingTurn: false,
    }),
    [],
  );

  // Once truly idle and completed -> emits turn.completed(turn-0) once, then deduplicates.
  assert.deepEqual(
    lifecycle.reconcile({
      nativeId: 's1',
      session: sessionBase,
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: completedSnap,
      hasPendingTurn: false,
    }),
    [{ type: 'turn.completed', turnId: 'turn-0' }],
  );
  assert.deepEqual(
    lifecycle.reconcile({
      nativeId: 's1',
      session: sessionBase,
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: completedSnap,
      hasPendingTurn: false,
    }),
    [],
  );

  // Bounded session cap and clear().
  lifecycle.seedSessionBaseline('s2', baseSnap([], []));
  lifecycle.seedSessionBaseline('s3', baseSnap([], []));
  assert.equal(lifecycle.trackedSessionCount(), 2);
  lifecycle.clear();
  assert.equal(lifecycle.trackedSessionCount(), 0);

  // 2. PierService integration verification on create() with matching real native turnId.
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-service-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const createdId = randomUUID();
  const logsDir = join(profile, 'brain', createdId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(createdId),
    watchFiles: true,
    checkWriters: async () => new Set([createdId]),
  });
  t.after(() => adapter.close?.());

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  const expectedPublicId = `${service.sourceAgents[0].prefix}.${createdId}`;
  const observed: Array<{ id: string; change: NativeChange }> = [];
  const stopService = await service.observe(
    (id, change) => {
      observed.push({ id, change });
    },
    () => {},
  );
  t.after(stopService);

  const created = await adapter.create!(work, 'hello new session', undefined, undefined, {
    requestId: 'req-create-1',
  });
  assert.equal(created.nativeId, createdId);

  seedAppDb(profile, [
    {
      id: createdId,
      cwd: work,
      title: 'Created Session',
      updatedAt: '2026-12-29 12:30:01+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      userRow(0, 'hello new session', '2026-12-29T12:30:00Z'),
      modelRow(1, '[SILENT]', '2026-12-29T12:30:01Z'),
    ].join('\n') + '\n',
  );

  const gotTerminal = await waitForCondition(() =>
    observed.some(
      (item) =>
        item.id === expectedPublicId &&
        item.change.transition?.type === 'turn.completed' &&
        item.change.transition.turnId === 'turn-0',
    ),
  );
  assert.equal(
    gotTerminal,
    true,
    `expected service turn.completed, got: ${JSON.stringify(observed)}`,
  );

  const serviceTransitions = observed
    .filter((item) => item.id === expectedPublicId && item.change.transition)
    .map((item) => item.change.transition!);
  assert.deepEqual(serviceTransitions, [
    { type: 'turn.started', turnId: 'turn-0' },
    { type: 'turn.completed', turnId: 'turn-0' },
  ]);
  assert.equal(isPierTurnTerminal(serviceTransitions[1].type), true);
  for (const tr of serviceTransitions) assertValidNativeTransition(tr);
});

test('multi-second approval/notFullyIdle wait and live conversations/<id>.db ERROR_MESSAGE watcher emit exact terminal transitions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-wait-err-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const waitId = randomUUID();
  const errorId = randomUUID();
  for (const id of [waitId, errorId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeDb = (waitStatus: string, waitNotIdle: number, updatedAt: string) =>
    seedAppDb(profile, [
      {
        id: waitId,
        cwd: work,
        title: 'Approval Wait Chat',
        updatedAt,
        status: waitStatus,
        notFullyIdle: waitNotIdle,
        appDataDir: basename(profile),
      },
      {
        id: errorId,
        cwd: work,
        title: 'Live Error DB Chat',
        updatedAt: '2026-12-29 11:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
        appDataDir: basename(profile),
      },
    ]);

  const waitPath = join(
    profile,
    'brain',
    waitId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const errorPath = join(
    profile,
    'brain',
    errorId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 11:00:00+00:00');
  await writeFile(
    waitPath,
    [
      userRow(0, 'Seed', '2026-12-29T10:55:00Z'),
      modelRow(1, 'Seed done', '2026-12-29T10:55:05Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(waitId),
    watchFiles: true,
    checkWriters: async () => new Set([waitId, errorId]),
  });
  t.after(() => adapter.close?.());

  const bySession = new Map<string, NativeTransition[]>();
  const stop = await adapter.observe!((change) => {
    if (!change.transition) return;
    const list = bySession.get(change.nativeId) ?? [];
    list.push(change.transition);
    bySession.set(change.nativeId, list);
  });
  t.after(stop);

  // 1. Approval / WAITING_FOR_USER / notFullyIdle=1 suppresses turn.completed until true idle.
  await adapter.send(waitId, 'deploy', undefined, undefined, { requestId: 'req-wait' });
  writeDb('CASCADE_RUN_STATUS_WAITING_FOR_USER', 1, '2026-12-29 11:00:01+00:00');
  await appendFile(
    waitPath,
    [
      userRow(2, 'deploy', '2026-12-29T11:00:01Z'),
      modelRow(3, 'Waiting for approval...', '2026-12-29T11:00:02Z'),
    ].join('\n') + '\n',
  );
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(waitId) ?? []).some(
        (tr) => tr.type === 'turn.started' && tr.turnId === 'turn-2',
      ),
    ),
    true,
  );
  writeDb('CASCADE_RUN_STATUS_IDLE', 1, '2026-12-29 11:00:03+00:00');
  await delay(250);
  assert.equal(
    (bySession.get(waitId) ?? []).filter((tr) => tr.type === 'turn.completed').length,
    0,
  );

  await appendFile(waitPath, modelRow(4, 'Approved and deployed.', '2026-12-29T11:00:04Z') + '\n');
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 11:00:05+00:00');
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(waitId) ?? []).some(
        (tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-2',
      ),
    ),
    true,
  );
  assert.deepEqual(bySession.get(waitId), [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);

  // 2. Live watcher detects conversations/<id>.db ERROR_MESSAGE and emits turn.started -> turn.failed.
  await adapter.send(errorId, 'hit quota', undefined, undefined, { requestId: 'req-err' });
  await writeFile(errorPath, userRow(0, 'hit quota', '2026-12-29T11:01:00Z') + '\n');
  seedConversationErrorDb(profile, errorId, 1);
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(errorId) ?? []).some(
        (tr) => tr.type === 'turn.failed' && tr.turnId === 'turn-0',
      ),
    ),
    true,
  );
  assert.deepEqual(bySession.get(errorId), [
    { type: 'turn.started', turnId: 'turn-0' },
    { type: 'turn.failed', turnId: 'turn-0' },
  ]);
});

test('R2 P1-A: rewriting/expanding historical turn-0 and appending turn-2 after observe() never replays turn-0', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r2-p1a-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Rewrite Expand Chat',
      updatedAt: '2026-12-29 15:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Original question', '2026-12-29T14:55:00Z'),
      modelRow(1, 'Short reply', '2026-12-29T14:55:02Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Rewrite turn-0 with much longer text (shifting byte offsets past original file size)
  // AND append new turn-2 before the first reconcile runs.
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Original question', '2026-12-29T14:55:00Z'),
      modelRow(1, 'Expanded historical reply: ' + 'x'.repeat(2048), '2026-12-29T14:55:02Z'),
      userRow(2, 'New prompt after rewrite', '2026-12-29T15:01:00Z'),
      modelRow(3, 'New answer', '2026-12-29T15:01:02Z'),
    ].join('\n') + '\n',
  );

  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('R2 P1-B: compacting transcript to shorter byte size (drop turn-0/2, keep turn-4, append turn-6 then turn-8) never drops turn-6', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r2-p1b-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Compacted Transcript Chat',
      updatedAt: '2026-12-29 15:10:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Turn 0 ' + 'a'.repeat(1500), '2026-12-29T15:00:00Z'),
      modelRow(1, 'Reply 0 ' + 'b'.repeat(1500), '2026-12-29T15:00:05Z'),
      userRow(2, 'Turn 2 ' + 'c'.repeat(1500), '2026-12-29T15:02:00Z'),
      modelRow(3, 'Reply 2 ' + 'd'.repeat(1500), '2026-12-29T15:02:05Z'),
      userRow(4, 'Turn 4', '2026-12-29T15:04:00Z'),
      modelRow(5, 'Reply 4', '2026-12-29T15:04:05Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Compact transcript (drop turn-0 and turn-2 -> total file size shrinks dramatically) and append turn-6.
  await writeFile(
    transcriptPath,
    [
      userRow(4, 'Turn 4', '2026-12-29T15:04:00Z'),
      modelRow(5, 'Reply 4', '2026-12-29T15:04:05Z'),
      userRow(6, 'Turn 6', '2026-12-29T15:11:00Z'),
      modelRow(7, 'Reply 6', '2026-12-29T15:11:02Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-6' },
    { type: 'turn.completed', turnId: 'turn-6' },
  ]);

  // Append turn-8 -> emits S8 -> C8 cleanly without replaying turn-4 or turn-6.
  await appendFile(
    transcriptPath,
    [
      userRow(8, 'Turn 8', '2026-12-29T15:12:00Z'),
      modelRow(9, 'Reply 8', '2026-12-29T15:12:02Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-6' },
    { type: 'turn.completed', turnId: 'turn-6' },
    { type: 'turn.started', turnId: 'turn-8' },
    { type: 'turn.completed', turnId: 'turn-8' },
  ]);
});

test('R2 P1-C: desktop turn-2 completed after observe() is never swallowed when first adapter.send() writes turn-4', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r2-p1c-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Desktop Then Send Chat',
      updatedAt: '2026-12-29 15:20:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Historical turn-0', '2026-12-29T15:15:00Z'),
      modelRow(1, 'Historical reply-0', '2026-12-29T15:15:02Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
    bridge: createBridge(nativeId, async ({ text }) => {
      await appendFile(
        transcriptPath,
        [
          userRow(4, text, '2026-12-29T15:22:00Z'),
          modelRow(5, 'Send reply-4', '2026-12-29T15:22:01Z'),
        ].join('\n') + '\n',
      );
    }),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Desktop writes completed turn-2 before any watcher or readObserved consumes it.
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Desktop prompt-2', '2026-12-29T15:21:00Z'),
      modelRow(3, 'Desktop reply-2', '2026-12-29T15:21:01Z'),
    ].join('\n') + '\n',
  );

  // Immediately invoke adapter.send() to write turn-4 -> must emit S2 -> C2 -> S4 -> C4!
  await adapter.send(nativeId, 'Send prompt-4', undefined, undefined, { requestId: 'req-p1c' });
  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-4'),
    ),
    true,
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });

  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
    { type: 'turn.started', turnId: 'turn-4' },
    { type: 'turn.completed', turnId: 'turn-4' },
  ]);
  for (const tr of transitions) assertValidNativeTransition(tr);
});

test('R3 P1-1: cold-start RUNNING+notFullyIdle tail with intermediate DONE reply emits S2->C2 on progress while unchanged coldBusy tail stays 0 replay', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r3-p1-1-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const activeTailId = randomUUID();
  const coldBusyId = randomUUID();
  for (const id of [activeTailId, coldBusyId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const activePath = join(
    profile,
    'brain',
    activeTailId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const busyPath = join(
    profile,
    'brain',
    coldBusyId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );

  // activeTailId: turn-0 done, turn-2 already has an intermediate DONE reply while still RUNNING + notFullyIdle=1.
  await writeFile(
    activePath,
    [
      userRow(0, 'Done turn-0', '2026-12-29T16:00:00Z'),
      modelRow(1, 'Reply turn-0', '2026-12-29T16:00:02Z'),
      userRow(2, 'Multi-step turn-2', '2026-12-29T16:01:00Z'),
      modelRow(3, 'Intermediate commentary...', '2026-12-29T16:01:01Z', 'DONE'),
    ].join('\n') + '\n',
  );
  // coldBusyId: turn-0 already completed before restart, only summary DB still says RUNNING.
  await writeFile(
    busyPath,
    [
      userRow(0, 'Old turn-0', '2026-12-29T16:00:00Z'),
      modelRow(1, 'Old reply-0', '2026-12-29T16:00:02Z'),
    ].join('\n') + '\n',
  );

  const writeDb = (status: string, notFullyIdle: number) =>
    seedAppDb(profile, [
      {
        id: activeTailId,
        cwd: work,
        title: 'Active Intermediate Tail',
        updatedAt: '2026-12-29 16:01:01+00:00',
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
      {
        id: coldBusyId,
        cwd: work,
        title: 'Cold Busy Tail',
        updatedAt: '2026-12-29 16:00:02+00:00',
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([activeTailId, coldBusyId]),
  });
  t.after(() => adapter.close?.());

  const bySession = new Map<string, NativeTransition[]>();
  const stop = await adapter.observe!((change) => {
    if (!change.transition) return;
    const list = bySession.get(change.nativeId) ?? [];
    list.push(change.transition);
    bySession.set(change.nativeId, list);
  });
  t.after(stop);

  // While still RUNNING with zero new progress on either session -> 0 emissions.
  await adapter.readObserved!(activeTailId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(coldBusyId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(activeTailId) ?? [], []);
  assert.deepEqual(bySession.get(coldBusyId) ?? [], []);

  // activeTailId appends final reply on turn-2; coldBusyId has NO new steps. Both flip to IDLE.
  await appendFile(
    activePath,
    modelRow(4, 'Final answer for turn-2', '2026-12-29T16:01:05Z', 'DONE') + '\n',
  );
  writeDb('CASCADE_RUN_STATUS_IDLE', 0);

  await adapter.readObserved!(activeTailId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(coldBusyId, { changedTurns: [], rewritten: false });

  assert.deepEqual(bySession.get(activeTailId), [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
  assert.deepEqual(
    bySession.get(coldBusyId) ?? [],
    [],
    'unchanged coldBusy tail must absorb silently with 0 replay',
  );

  // Subsequent new turn on coldBusyId still emits normally.
  await appendFile(
    busyPath,
    [
      userRow(2, 'Fresh prompt', '2026-12-29T16:02:00Z'),
      modelRow(3, 'Fresh reply', '2026-12-29T16:02:01Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(coldBusyId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(coldBusyId), [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('R3 P1-2: 2049 existing cold-start sessions never evict early session watermarks or replay turn-0', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r3-p1-2-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const targetId = 'sess-0000-earliest';
  const targetLogsDir = join(profile, 'brain', targetId, '.system_generated', 'logs');
  const targetPath = join(targetLogsDir, 'transcript_full.jsonl');
  await mkdir(targetLogsDir, { recursive: true });
  await writeFile(
    targetPath,
    [
      userRow(0, 'Historical turn-0', '2026-12-29T15:00:00Z'),
      modelRow(1, 'Historical reply-0', '2026-12-29T15:00:02Z'),
    ].join('\n') + '\n',
  );

  // Seed 2049 existing sessions (targetId is seeded first so an LRU cap of 2048 would evict it).
  const rows = [
    {
      id: targetId,
      cwd: work,
      title: 'Earliest Session',
      updatedAt: '2026-12-29 15:00:02+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ];
  for (let i = 1; i < 2049; i++) {
    rows.push({
      id: `sess-${String(i).padStart(4, '0')}`,
      cwd: work,
      title: `Session ${i}`,
      updatedAt: '2026-12-29 14:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    });
  }
  seedAppDb(profile, rows);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([targetId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.nativeId === targetId && change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Append turn-2 to targetId -> must emit ONLY S2 -> C2, never replaying turn-0!
  await appendFile(
    targetPath,
    [
      userRow(2, 'New prompt-2', '2026-12-29T16:10:00Z'),
      modelRow(3, 'New reply-2', '2026-12-29T16:10:01Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(targetId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('R3 P1-3: cold-start EACCES and corrupt JSONL (including unterminated bad line) defer baseline, publish diagnostics, and never replay turn-0 on recovery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r3-p1-3-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const eaccesId = randomUUID();
  const corruptId = randomUUID();
  for (const id of [eaccesId, corruptId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(work, { recursive: true });
  const eaccesPath = join(
    profile,
    'brain',
    eaccesId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const corruptPath = join(
    profile,
    'brain',
    corruptId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  t.after(async () => {
    try {
      await chmod(eaccesPath, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(
    eaccesPath,
    [
      userRow(0, 'Protected historical turn-0', '2026-12-29T15:30:00Z'),
      modelRow(1, 'Protected historical reply-0', '2026-12-29T15:30:02Z'),
    ].join('\n') + '\n',
  );
  await chmod(eaccesPath, 0o000);
  // Corrupt JSONL with NO trailing newline at cold start.
  await writeFile(corruptPath, '{corrupt_unterminated_jsonl_without_newline');

  seedAppDb(profile, [
    {
      id: eaccesId,
      cwd: work,
      title: 'EACCES Chat',
      updatedAt: '2026-12-29 15:30:02+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
    {
      id: corruptId,
      cwd: work,
      title: 'Corrupt Chat',
      updatedAt: '2026-12-29 15:30:02+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const diagEvents: Array<{ stage?: string; code?: string }> = [];
  const onDiag = (message: unknown) => {
    if (message && typeof message === 'object') {
      diagEvents.push(message as { stage?: string; code?: string });
    }
  };
  subscribe('ai-pier.agy-app.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy-app.observation', onDiag));

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([eaccesId, corruptId]),
  });
  t.after(() => adapter.close?.());

  const bySession = new Map<string, NativeTransition[]>();
  const stop = await adapter.observe!((change) => {
    if (!change.transition) return;
    const list = bySession.get(change.nativeId) ?? [];
    list.push(change.transition);
    bySession.set(change.nativeId, list);
  });
  t.after(stop);

  // Structured diagnostics must have been published for the corrupt unterminated line (and EACCES if non-root).
  assert.ok(
    diagEvents.some((e) => e.stage === 'turn-lifecycle-baseline-parse'),
    `expected turn-lifecycle-baseline-parse diagnostic, got: ${JSON.stringify(diagEvents)}`,
  );

  // Reading while still corrupt must keep the baseline deferred (0 emissions).
  await adapter.readObserved!(corruptId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(corruptId) ?? [], []);

  // Recover EACCES and corrupt files back to healthy historical turn-0.
  await chmod(eaccesPath, 0o600);
  await writeFile(
    corruptPath,
    [
      userRow(0, 'Recovered historical turn-0', '2026-12-29T15:30:00Z'),
      modelRow(1, 'Recovered historical reply-0', '2026-12-29T15:30:02Z'),
    ].join('\n') + '\n',
  );

  // First healthy observation conservatively absorbs turn-0 -> 0 historical replay!
  await adapter.readObserved!(eaccesId, { changedTurns: [], rewritten: false });
  await adapter.readObserved!(corruptId, { changedTurns: [], rewritten: false });
  assert.deepEqual(bySession.get(eaccesId) ?? [], [], 'EACCES recovery must not replay turn-0');
  assert.deepEqual(
    bySession.get(corruptId) ?? [],
    [],
    'corrupt JSONL recovery must not replay turn-0',
  );

  // Appending turn-2 after recovery emits ONLY S2 -> C2 for both sessions.
  for (const [id, filePath] of [
    [eaccesId, eaccesPath],
    [corruptId, corruptPath],
  ] as const) {
    await appendFile(
      filePath,
      [
        userRow(2, 'Post-recovery turn-2', '2026-12-29T16:20:00Z'),
        modelRow(3, 'Post-recovery reply-2', '2026-12-29T16:20:01Z'),
      ].join('\n') + '\n',
    );
    await adapter.readObserved!(id, { changedTurns: [], rewritten: false });
    assert.deepEqual(bySession.get(id), [
      { type: 'turn.started', turnId: 'turn-2' },
      { type: 'turn.completed', turnId: 'turn-2' },
    ]);
  }
});

test('R4 P1-1: transient summary DB omission never drops coldWatermarks or replays turn-0 when session returns', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r4-p1-1-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const otherId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Historical turn-0', '2026-12-29T16:00:00Z'),
      modelRow(1, 'Historical reply-0', '2026-12-29T16:00:02Z'),
    ].join('\n') + '\n',
  );

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Target Chat',
      updatedAt: '2026-12-29 16:00:02+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
    {
      id: otherId,
      cwd: work,
      title: 'Other Chat',
      updatedAt: '2026-12-29 16:00:02+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: true,
    checkWriters: async () => new Set([nativeId, otherId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Temporarily omit nativeId from conversation_summaries (e.g. transient app_data_dir filter flip)
  // so reconcileSummaryChanges() runs while nativeId is absent.
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.prepare(
    "UPDATE conversation_summaries SET app_data_dir = 'other-dir' WHERE conversation_id = ?",
  ).run(nativeId);
  db.close();
  await delay(250);

  // Restore nativeId in summary DB and append turn-2 -> must emit ONLY S2 -> C2, 0 replay of turn-0!
  const dbRestore = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  dbRestore
    .prepare('UPDATE conversation_summaries SET app_data_dir = ? WHERE conversation_id = ?')
    .run(basename(profile), nativeId);
  dbRestore.close();

  await appendFile(
    transcriptPath,
    [
      userRow(2, 'New turn-2 after omission', '2026-12-29T16:30:00Z'),
      modelRow(3, 'New reply-2', '2026-12-29T16:30:01Z'),
    ].join('\n') + '\n',
  );

  assert.equal(
    await waitForCondition(() =>
      transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-2'),
    ),
    true,
    `expected S2->C2 after summary recovery, got: ${JSON.stringify(transitions)}`,
  );
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('R4 P1-2: deferred baseline stays deferred across 0-byte truncation during recovery and never replays turn-0', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-r4-p1-2-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(async () => {
    try {
      await chmod(transcriptPath, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rm(root, { recursive: true, force: true });
  });

  // Start with corrupt JSONL so cold-start marks the session baseline deferred.
  await writeFile(transcriptPath, '{corrupt_jsonl_line');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Truncate Mid Recovery Chat',
      updatedAt: '2026-12-29 16:40:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Mid-recovery truncation to 0 bytes triggers readObserved() -> must STAY deferred, NOT seed empty!
  await writeFile(transcriptPath, '');
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, []);

  // Write historical turn-0 back and observe -> absorbs turn-0 as baseline with 0 replay!
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Restored historical turn-0', '2026-12-29T16:35:00Z'),
      modelRow(1, 'Restored historical reply-0', '2026-12-29T16:35:02Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [], 'restored turn-0 must be absorbed as baseline with 0 replay');

  // Append new turn-2 -> emits ONLY S2 -> C2!
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Fresh turn-2', '2026-12-29T16:45:00Z'),
      modelRow(3, 'Fresh reply-2', '2026-12-29T16:45:01Z'),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);
});

test('append-only RUNNING background tool followed by final_answer emits turn.completed, while trailing running tool still blocks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-bg-tool-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeDb = (status: string, notFullyIdle: number, updatedAt: string) =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Background Task Chat',
        updatedAt,
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-30 03:00:00+00:00');
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Seed request', '2026-12-30T03:00:00Z'),
      modelRow(1, 'Seed reply', '2026-12-30T03:00:02Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Step 1: Turn 2 launches a backgrounded run_command whose append-only GENERIC row stays status="RUNNING",
  // plus commentary text alongside another tool call. Must stay non-terminal even if DB appears IDLE.
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'Run long check', '2026-12-30T03:01:00Z'),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T03:01:01Z',
        content: 'Launching background command...',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo bg' } }],
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-30T03:01:02Z',
        content: 'Tool is running as a background task with id bg-1',
      }),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(
    transitions,
    [{ type: 'turn.started', turnId: 'turn-2' }],
    'trailing RUNNING background tool + commentary must NOT prematurely emit turn.completed',
  );

  // Step 2: Background task completes and the agent writes final_answer (tool_calls: []).
  // The earlier GENERIC row remains status="RUNNING" forever in append-only JSONL, yet
  // the subsequent final_answer proves turn-2 settled -> MUST emit turn.completed!
  await appendFile(
    transcriptPath,
    [modelRow(5, 'All checks finished cleanly.', '2026-12-30T03:01:10Z')].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-2' },
    { type: 'turn.completed', turnId: 'turn-2' },
  ]);

  // Step 3: Turn 6 has final_answer followed by ANOTHER RUNNING background tool at the tail
  // -> must still block turn.completed until a new final_answer closes it!
  await appendFile(
    transcriptPath,
    [
      userRow(6, 'Second check', '2026-12-30T03:02:00Z'),
      modelRow(7, 'Intermediate note', '2026-12-30T03:02:01Z'),
      JSON.stringify({
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T03:02:02Z',
        content: '',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo bg2' } }],
      }),
      JSON.stringify({
        step_index: 9,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-30T03:02:03Z',
        content: 'Tool is running as a background task with id bg-2',
      }),
    ].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(
    transitions.slice(2),
    [{ type: 'turn.started', turnId: 'turn-6' }],
    'a new RUNNING tool after an earlier final_answer must re-block turn.completed',
  );

  // Step 4: User interrupts turn-6 with a brand-new USER_INPUT (turn-10) before turn-6 produces a final answer.
  // turn-6 is now superseded (!isLast) and permanently closed -> emits turn.completed(turn-6) (zero orphaned turn.started),
  // while turn-10 (user-only, trailing) emits only turn.started(turn-10)!
  await appendFile(
    transcriptPath,
    [userRow(10, 'Switch direction now', '2026-12-30T03:02:10Z')].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions.slice(2), [
    { type: 'turn.started', turnId: 'turn-6' },
    { type: 'turn.completed', turnId: 'turn-6' },
    { type: 'turn.started', turnId: 'turn-10' },
  ]);

  // Step 5: turn-10 finishes cleanly.
  await appendFile(
    transcriptPath,
    [modelRow(11, 'Switched direction cleanly.', '2026-12-30T03:02:12Z')].join('\n') + '\n',
  );
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.deepEqual(transitions.slice(2), [
    { type: 'turn.started', turnId: 'turn-6' },
    { type: 'turn.completed', turnId: 'turn-6' },
    { type: 'turn.started', turnId: 'turn-10' },
    { type: 'turn.completed', turnId: 'turn-10' },
  ]);
});

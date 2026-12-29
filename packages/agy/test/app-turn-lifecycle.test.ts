import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
}

test('1s ultra-fast [SILENT] turn emits turn.started and exactly one turn.completed even when nativeStatus stays IDLE', async (t) => {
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

  const started = changes.filter((c) => c.transition?.type === 'turn.started');
  assert.equal(started.length, 1, 'app.send must immediately emit turn.started');
  assertValidNativeTransition(started[0].transition!);
  assert.ok(started[0].transition!.turnId.startsWith('pending-'));

  // Step 1: USER_INPUT lands first without PLANNER_RESPONSE while DB is still IDLE.
  // Must NOT prematurely emit turn.completed!
  await appendFile(transcriptPath, userRow(868, 'ping', '2026-12-29T10:00:10Z') + '\n');
  await delay(250);
  assert.equal(
    changes.filter((c) => c.transition?.type === 'turn.completed').length,
    0,
    'USER_INPUT without assistant output must not trigger premature turn.completed',
  );

  // Step 2: [SILENT] reply lands within ~1s while DB remains IDLE (never observed RUNNING).
  await appendFile(transcriptPath, modelRow(869, '[SILENT]', '2026-12-29T10:00:11Z') + '\n');

  const gotCompleted = await waitForCondition(() =>
    changes.some(
      (c) => c.transition?.type === 'turn.completed' && c.transition.turnId === 'turn-868',
    ),
  );
  assert.equal(
    gotCompleted,
    true,
    `expected turn.completed for turn-868, got: ${JSON.stringify(changes)}`,
  );

  const completed = changes.filter((c) => c.transition?.type === 'turn.completed');
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].transition, { type: 'turn.completed', turnId: 'turn-868' });
  assertValidNativeTransition(completed[0].transition!);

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
  assert.equal(
    changes.filter((c) => c.transition?.type === 'turn.completed').length,
    1,
    'must deduplicate repeated file/DB updates for the same turnId',
  );
});

test('1s turn that finishes on disk before bridge.send() resolves still emits turn.started then turn.completed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-instant-'));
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
      title: 'Instant Flush Chat',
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

  // Even with watchFiles: false, flushing during bridge.send() triggers immediate follow-up reconcile.
  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
    bridge: createBridge(nativeId, async () => {
      await appendFile(
        transcriptPath,
        [
          userRow(2, 'quick check', '2026-12-29T10:10:01Z'),
          modelRow(3, '[SILENT]', '2026-12-29T10:10:02Z'),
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

  await adapter.send(nativeId, 'quick check', undefined, undefined, { requestId: 'req-instant' });
  const settled = await waitForCondition(() =>
    transitions.some((tr) => tr.type === 'turn.completed'),
  );
  assert.equal(settled, true);
  assert.equal(transitions.length, 2);
  assert.equal(transitions[0].type, 'turn.started');
  assert.deepEqual(transitions[1], { type: 'turn.completed', turnId: 'turn-2' });
});

test('multi-second turn and approval/notFullyIdle guard never emit prematurely and emit once on true idle', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-wait-'));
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
        title: 'Multi-step Turn',
        updatedAt,
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 11:00:00+00:00');
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Baseline turn', '2026-12-29T10:55:00Z'),
      modelRow(1, 'Baseline done', '2026-12-29T10:55:05Z'),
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

  await adapter.send(nativeId, 'run deploy script', undefined, undefined, {
    requestId: 'req-multi',
  });
  assert.equal(transitions.filter((tr) => tr.type === 'turn.started').length, 1);

  // Enter RUNNING with intermediate assistant text -> 0 terminal transitions.
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1, '2026-12-29 11:00:01+00:00');
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'run deploy script', '2026-12-29T11:00:01Z'),
      modelRow(3, 'Waiting for your approval before running command...', '2026-12-29T11:00:02Z'),
    ].join('\n') + '\n',
  );
  await delay(250);
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  // Enter WAITING_FOR_USER / notFullyIdle = 1 -> still 0 terminal transitions.
  writeDb('CASCADE_RUN_STATUS_WAITING_FOR_USER', 1, '2026-12-29 11:00:03+00:00');
  await delay(250);
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  // IDLE row but notFullyIdle = 1 (outstanding background child / approval) -> still 0!
  writeDb('CASCADE_RUN_STATUS_IDLE', 1, '2026-12-29 11:00:04+00:00');
  await delay(250);
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  // Approval granted -> resumes RUNNING -> finishes -> IDLE + notFullyIdle = 0.
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1, '2026-12-29 11:00:05+00:00');
  await appendFile(
    transcriptPath,
    modelRow(4, 'Deploy finished successfully.', '2026-12-29T11:00:06Z') + '\n',
  );
  await delay(200);
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 11:00:07+00:00');
  const finished = await waitForCondition(() =>
    transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-2'),
  );
  assert.equal(
    finished,
    true,
    `expected turn.completed for turn-2, got: ${JSON.stringify(transitions)}`,
  );
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 1);
  // Managed send already emitted turn.started; must not duplicate turn.started during RUNNING.
  assert.equal(transitions.filter((tr) => tr.type === 'turn.started').length, 1);
});

test('failed and interrupted turns map to turn.failed and turn.interrupted (including native ERROR_MESSAGE DB steps)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-errors-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const failedId = randomUUID();
  const interruptedId = randomUUID();
  const nativeErrorId = randomUUID();
  for (const id of [failedId, interruptedId, nativeErrorId]) {
    await mkdir(join(profile, 'brain', id, '.system_generated', 'logs'), { recursive: true });
  }
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: failedId,
      cwd: work,
      title: 'Failed Turn Chat',
      updatedAt: '2026-12-29 12:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
    {
      id: interruptedId,
      cwd: work,
      title: 'Interrupted Turn Chat',
      updatedAt: '2026-12-29 12:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
    {
      id: nativeErrorId,
      cwd: work,
      title: 'Native DB Error Chat',
      updatedAt: '2026-12-29 12:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(failedId),
    watchFiles: true,
    checkWriters: async () => new Set([failedId, interruptedId, nativeErrorId]),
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

  // 1. PLANNER_RESPONSE status ERROR -> turn.failed
  await adapter.send(failedId, 'trigger fail', undefined, undefined, { requestId: 'req-fail' });
  await writeFile(
    join(profile, 'brain', failedId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    [
      userRow(0, 'trigger fail', '2026-12-29T12:00:05Z'),
      modelRow(1, 'fatal error', '2026-12-29T12:00:06Z', 'ERROR'),
    ].join('\n') + '\n',
  );
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(failedId) ?? []).some(
        (tr) => tr.type === 'turn.failed' && tr.turnId === 'turn-0',
      ),
    ),
    true,
  );

  // 2. PLANNER_RESPONSE status CANCELLED -> turn.interrupted
  await adapter.send(interruptedId, 'trigger cancel', undefined, undefined, {
    requestId: 'req-cancel',
  });
  await writeFile(
    join(profile, 'brain', interruptedId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    [
      userRow(0, 'trigger cancel', '2026-12-29T12:00:07Z'),
      modelRow(1, 'partial', '2026-12-29T12:00:08Z', 'CANCELLED'),
    ].join('\n') + '\n',
  );
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(interruptedId) ?? []).some(
        (tr) => tr.type === 'turn.interrupted' && tr.turnId === 'turn-0',
      ),
    ),
    true,
  );

  // 3. Native ERROR_MESSAGE in conversations/<id>.db -> turn.failed
  await adapter.send(nativeErrorId, 'hit quota limit', undefined, undefined, {
    requestId: 'req-quota',
  });
  await writeFile(
    join(profile, 'brain', nativeErrorId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    userRow(0, 'hit quota limit', '2026-12-29T12:00:09Z') + '\n',
  );
  seedConversationErrorDb(profile, nativeErrorId, 1);
  assert.equal(
    await waitForCondition(() =>
      (bySession.get(nativeErrorId) ?? []).some(
        (tr) => tr.type === 'turn.failed' && tr.turnId === 'turn-0',
      ),
    ),
    true,
  );
});

test('cold-start never replays historical turns, while native desktop-initiated turns emit turn.started and turn.completed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-native-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeDb = (
    status: string,
    notFullyIdle: number,
    updatedAt: string,
    title = 'Desktop Chat',
  ) =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title,
        updatedAt,
        status,
        notFullyIdle,
        appDataDir: basename(profile),
      },
    ]);

  // Seed historical completed turns before adapter/observe start.
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 08:00:00+00:00');
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Historical 1', '2026-12-29T07:58:00Z'),
      modelRow(1, 'Historical reply 1', '2026-12-29T07:58:05Z'),
      userRow(2, 'Historical 2', '2026-12-29T07:59:00Z'),
      modelRow(3, 'Historical reply 2', '2026-12-29T07:59:05Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: true,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change) => {
    if (change.transition) transitions.push(change.transition);
  });
  t.after(stop);

  // Touch DB title and transcript without adding a new turn -> 0 historical replay!
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 08:05:00+00:00', 'Renamed Chat');
  await adapter.read(nativeId);
  await delay(250);
  assert.equal(transitions.length, 0, 'cold-start historical turns must never be replayed');

  // Native desktop user starts a new turn (idle -> RUNNING -> turn-4 in progress -> IDLE).
  writeDb('CASCADE_RUN_STATUS_RUNNING', 1, '2026-12-29 08:10:00+00:00');
  await appendFile(transcriptPath, userRow(4, 'Desktop prompt', '2026-12-29T08:10:00Z') + '\n');
  const gotNativeStart = await waitForCondition(() =>
    transitions.some((tr) => tr.type === 'turn.started' && tr.turnId === 'turn-4'),
  );
  assert.equal(
    gotNativeStart,
    true,
    `expected native turn.started for turn-4, got: ${JSON.stringify(transitions)}`,
  );
  assert.equal(transitions.filter((tr) => tr.type === 'turn.completed').length, 0);

  // Complete turn-4 and flip DB back to IDLE.
  await appendFile(transcriptPath, modelRow(5, 'Desktop reply', '2026-12-29T08:10:04Z') + '\n');
  writeDb('CASCADE_RUN_STATUS_IDLE', 0, '2026-12-29 08:10:05+00:00');
  const gotNativeEnd = await waitForCondition(() =>
    transitions.some((tr) => tr.type === 'turn.completed' && tr.turnId === 'turn-4'),
  );
  assert.equal(
    gotNativeEnd,
    true,
    `expected native turn.completed for turn-4, got: ${JSON.stringify(transitions)}`,
  );
  assert.deepEqual(transitions, [
    { type: 'turn.started', turnId: 'turn-4' },
    { type: 'turn.completed', turnId: 'turn-4' },
  ]);
});

test('PierService.observe receives standard NativeTransition contract from agy-app and pure unit guards enforce waiting states & bounded memory', async (t) => {
  // 1. Pure state machine guard verification: waiting-approval, waiting-input, notFullyIdle, running tool, bounded eviction.
  const lifecycle = createAppTurnLifecycle({ maxSessions: 2, maxTurnsPerSession: 3 });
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
  lifecycle.recordStarted('s1', 'pending-1', baseSnap([], []));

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

  // Every blocking state must suppress turn.completed.
  for (const state of ['running', 'waiting-approval', 'waiting-input'] as const) {
    assert.equal(
      isSessionBlockingTerminal({
        session: sessionBase,
        writers: new Set(),
        activity: { state },
        hasPendingTurn: false,
      }),
      true,
    );
    assert.deepEqual(
      lifecycle.reconcile({
        nativeId: 's1',
        session: sessionBase,
        writers: new Set(),
        activity: { state },
        snapshot: completedSnap,
        hasPendingTurn: false,
      }),
      [],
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

  // Once truly idle and completed -> emits exactly once, then deduplicates.
  const emitted = lifecycle.reconcile({
    nativeId: 's1',
    session: sessionBase,
    writers: new Set(),
    activity: { state: 'idle' },
    snapshot: completedSnap,
    hasPendingTurn: false,
  });
  assert.deepEqual(emitted, [{ type: 'turn.completed', turnId: 'turn-0' }]);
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

  // Bounded session tracking enforces maxSessions cap and clear() drains state.
  lifecycle.recordStarted('s2', 'pending-2', baseSnap([], []));
  lifecycle.recordStarted('s3', 'pending-3', baseSnap([], []));
  assert.equal(lifecycle.trackedSessionCount(), 2);
  lifecycle.clear();
  assert.equal(lifecycle.trackedSessionCount(), 0);

  // 2. PierService integration verification (Daemon consumer contract).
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
  const stopService = await service.observe((id, change) => {
    observed.push({ id, change });
  });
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
  assert.equal(serviceTransitions.length, 2);
  assert.equal(serviceTransitions[0].type, 'turn.started');
  assert.deepEqual(serviceTransitions[1], { type: 'turn.completed', turnId: 'turn-0' });
  assert.equal(isPierTurnTerminal(serviceTransitions[1].type), true);
  for (const tr of serviceTransitions) {
    assertValidNativeTransition(tr);
  }
});

test('read() clearing pendingTurns before observe callback never suppresses turn.completed, and no-observer read() has zero side effects', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-lifecycle-read-race-'));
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
      title: 'Read Race Chat',
      updatedAt: '2026-12-29 13:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);
  await writeFile(
    transcriptPath,
    [
      userRow(0, 'Old prompt', '2026-12-29T12:55:00Z'),
      modelRow(1, 'Old reply', '2026-12-29T12:55:02Z'),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    bridge: createBridge(nativeId),
    watchFiles: true,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  // Pure read() with zero observers must be completely side-effect free.
  const preRead = await adapter.read(nativeId);
  assert.equal(preRead.session.activity.state, 'idle');

  const changes: NativeChange[] = [];
  const stop = await adapter.observe!((change) => changes.push(change));
  t.after(stop);

  // Send a message, flush [SILENT] to disk, and immediately invoke read() so applyOverlay
  // clears pendingTurns before the fs watcher callback completes.
  await adapter.send(nativeId, 'race check', undefined, undefined, { requestId: 'req-race' });
  await appendFile(
    transcriptPath,
    [
      userRow(2, 'race check', '2026-12-29T13:00:05Z'),
      modelRow(3, '[SILENT]', '2026-12-29T13:00:06Z'),
    ].join('\n') + '\n',
  );
  const midRead = await adapter.read(nativeId);
  assert.equal(midRead.session.activity.state, 'idle');
  assert.equal(midRead.messages.filter((m) => m.provisional).length, 0);

  const gotCompleted = await waitForCondition(() =>
    changes.some(
      (c) => c.transition?.type === 'turn.completed' && c.transition.turnId === 'turn-2',
    ),
  );
  assert.equal(
    gotCompleted,
    true,
    `expected turn.completed despite eager read(), got: ${JSON.stringify(changes)}`,
  );

  // Verify Daemon native_queue deduplication contract: [sessionId, type, turnId, itemId].
  const emittedTransitions = changes.filter((c) => c.transition);
  const dedupKeys = new Set(
    emittedTransitions.map((c) =>
      JSON.stringify([nativeId, c.transition!.type, c.transition!.turnId, c.transition!.itemId]),
    ),
  );
  assert.equal(
    dedupKeys.size,
    emittedTransitions.length,
    'every emitted transition must be unique',
  );
  assert.equal(emittedTransitions.filter((c) => c.transition?.type === 'turn.completed').length, 1);
  assert.equal(
    emittedTransitions.find((c) => c.transition?.type === 'turn.completed')?.changedTurn,
    'turn-2',
  );
});

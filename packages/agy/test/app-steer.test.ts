import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Activity, TranscriptPage } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import {
  assertSupportedAppDelivery,
  buildAgyAppDetail,
  resolveSteerableTurnId,
} from '../src/app-detail.ts';
import { createAppOverlay, emptySnapshot } from '../src/app-overlay.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { seedAppDb } from './app-fixture.ts';

function userStep(stepIndex: number, text: string, createdAt: string) {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function modelStep(stepIndex: number, text: string, createdAt: string, status = 'DONE') {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status,
    created_at: createdAt,
    model: 'gemini-4-neon-high',
    content: text,
  });
}

test('resolveSteerableTurnId and buildAgyAppDetail expose steerableTurnId only when reply + running', () => {
  const pageWithTurns: TranscriptPage = {
    messages: [],
    turns: [{ id: 'turn-3', status: 'running' }],
  };
  const snapshotWithRanges = {
    ...emptySnapshot(),
    ranges: [
      {
        id: 'turn-1',
        start: 0,
        end: 1,
        status: 'running' as const,
        revision: 'r1',
        previousRevision: '',
      },
    ],
  };

  assert.equal(
    resolveSteerableTurnId(
      { mode: 'reply' },
      { state: 'running' },
      pageWithTurns,
      snapshotWithRanges,
    ),
    'turn-3',
  );
  assert.equal(
    resolveSteerableTurnId(
      { mode: 'reply' },
      { state: 'running' },
      { turns: [] },
      snapshotWithRanges,
    ),
    'turn-1',
  );
  assert.equal(
    resolveSteerableTurnId(
      { mode: 'reply' },
      { state: 'running' },
      { turns: [{ id: '  turn-9  ', status: 'running' }] },
      snapshotWithRanges,
    ),
    'turn-9',
  );
  assert.equal(
    resolveSteerableTurnId(
      { mode: 'reply' },
      { state: 'running' },
      { turns: [{ id: '   ', status: 'running' }] },
      {
        ranges: [
          {
            id: '  turn-2  ',
            start: 0,
            end: 1,
            status: 'running',
            revision: 'r2',
            previousRevision: '',
          },
        ],
      },
    ),
    'turn-2',
  );
  assert.equal(
    resolveSteerableTurnId(
      { mode: 'reply' },
      { state: 'running' },
      { turns: [{ id: '   ', status: 'running' }] },
      {
        ranges: [
          {
            id: '   ',
            start: 0,
            end: 1,
            status: 'running',
            revision: 'r3',
            previousRevision: '',
          },
        ],
      },
    ),
    'active',
  );
  assert.equal(
    resolveSteerableTurnId({ mode: 'reply' }, { state: 'running' }, {}, emptySnapshot()),
    'active',
  );

  // Never expose steerableTurnId in read-only mode even when running.
  assert.equal(
    resolveSteerableTurnId(
      { mode: 'read-only', reason: 'sidecar offline' },
      { state: 'running' },
      pageWithTurns,
      snapshotWithRanges,
    ),
    undefined,
  );

  // Never expose steerableTurnId in any non-running activity state.
  const nonRunningStates: Activity['state'][] = [
    'idle',
    'waiting-approval',
    'waiting-input',
    'failed',
    'interrupted',
    'unknown',
  ];
  for (const state of nonRunningStates) {
    assert.equal(
      resolveSteerableTurnId({ mode: 'reply' }, { state }, pageWithTurns, snapshotWithRanges),
      undefined,
      `expected undefined steerableTurnId for activity.state=${state}`,
    );
    const detail = buildAgyAppDetail({
      session: {
        nativeId: 'sess-1',
        title: 'Test',
        cwd: '/tmp',
        updatedAt: '2026-12-26T00:00:00Z',
      },
      access: { mode: 'reply' },
      activity: { state },
      page: pageWithTurns,
      snapshot: snapshotWithRanges,
    });
    assert.equal(detail.steerableTurnId, undefined);
    assert.equal(detail.canConfigureReply, true);
  }

  assert.deepEqual(assertSupportedAppDelivery(undefined), { isSteer: false });
  assert.deepEqual(assertSupportedAppDelivery({ mode: 'steer', turnId: 'turn-3' }), {
    isSteer: true,
  });
  assert.throws(() => assertSupportedAppDelivery({ mode: 'queue', turnId: 'turn-3' }), {
    code: 'delivery_unavailable',
    status: 409,
  });
  for (const invalidTurnId of [undefined, '', '   ']) {
    assert.throws(
      () => assertSupportedAppDelivery({ mode: 'steer', turnId: invalidTurnId }),
      { code: 'delivery_unavailable', status: 409 },
      `expected 409 delivery_unavailable for turnId=${JSON.stringify(invalidTurnId)}`,
    );
  }
});

test('Agy App adapter exposes steerableTurnId on running reply sessions, delivers steer without model via PierService, and reconciles multiple steers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-steer-e2e-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const runningId = randomUUID();
  const emptyRunningId = randomUUID();
  const idleId = randomUUID();
  const bgWaitId = randomUUID();
  const bgChildId = randomUUID();

  let runningStatus = 'CASCADE_RUN_STATUS_RUNNING';
  let canSend = true;
  const writeDb = () =>
    seedAppDb(profile, [
      {
        id: runningId,
        cwd: work,
        title: 'Running Chat',
        updatedAt: '2026-12-26 12:00:00+00:00',
        status: runningStatus,
        notFullyIdle: runningStatus === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
        appDataDir: basename(profile),
      },
      {
        id: emptyRunningId,
        cwd: work,
        title: 'Fresh Running Chat',
        updatedAt: '2026-12-26 12:00:05+00:00',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
        appDataDir: basename(profile),
      },
      {
        id: idleId,
        cwd: work,
        title: 'Idle Chat',
        updatedAt: '2026-12-26 11:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
        appDataDir: basename(profile),
      },
      {
        id: bgWaitId,
        cwd: work,
        title: 'Idle With Subagent',
        updatedAt: '2026-12-26 11:30:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
        appDataDir: basename(profile),
      },
      {
        id: bgChildId,
        cwd: work,
        title: 'Child Worker',
        updatedAt: '2026-12-26 11:31:00+00:00',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
        parentId: bgWaitId,
        agentName: 'research',
        appDataDir: basename(profile),
      },
    ]);
  writeDb();

  const logsDir = join(profile, 'brain', runningId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    transcriptPath,
    [
      userStep(0, 'Start long refactor', '2026-12-26T12:00:00Z'),
      modelStep(1, 'Inspecting files...', '2026-12-26T12:00:02Z', 'RUNNING'),
    ].join('\n') + '\n',
  );

  const sentPayloads: Array<{ conversationId: string; text: string; model?: string }> = [];
  const bridge: AgyAppBridge = {
    async health() {
      if (!canSend) return undefined;
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send(input) {
      sentPayloads.push(input);
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: randomUUID() };
    },
  };

  let fakeNow = Date.parse('2026-12-26T12:00:10Z');
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([runningId, emptyRunningId, bgWaitId]),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  assert.equal(adapter.supportsTurnDelivery, true);

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  const prefix = service.sourceAgents[0].prefix;
  const runningPublicId = `${prefix}.${runningId}`;
  const emptyRunningPublicId = `${prefix}.${emptyRunningId}`;
  const idlePublicId = `${prefix}.${idleId}`;
  const bgWaitPublicId = `${prefix}.${bgWaitId}`;

  // 1. Running + reply exposes stable steerableTurnId (from page.turns, readObserved, and 'active' fallback).
  const runningDetail = await service.read(runningPublicId);
  assert.equal(runningDetail.access.mode, 'reply');
  assert.equal(runningDetail.session.activity.state, 'running');
  assert.equal(runningDetail.steerableTurnId, 'turn-0');
  assert.equal(runningDetail.canConfigureReply, true);

  const observed = await adapter.readObserved!(runningId, {
    checkpoint: runningDetail.turns!.map((turn) => ({ id: turn.id, revision: 'stale' })),
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(observed.detail.steerableTurnId, 'turn-0');

  const emptyRunningDetail = await service.read(emptyRunningPublicId);
  assert.equal(emptyRunningDetail.session.activity.state, 'running');
  assert.equal(emptyRunningDetail.steerableTurnId, 'active');

  // 2. Idle and idle-with-waiting-children never expose steerableTurnId.
  const idleDetail = await service.read(idlePublicId);
  assert.equal(idleDetail.session.activity.state, 'idle');
  assert.equal(idleDetail.steerableTurnId, undefined);

  const bgWaitDetail = await service.read(bgWaitPublicId);
  assert.equal(bgWaitDetail.session.activity.state, 'idle');
  assert.equal(bgWaitDetail.steerableTurnId, undefined);

  // 3. Offline sidecar (read-only) never exposes steerableTurnId even while running.
  canSend = false;
  const readOnlyRunning = await service.read(runningPublicId);
  assert.equal(readOnlyRunning.access.mode, 'read-only');
  assert.equal(readOnlyRunning.session.activity.state, 'running');
  assert.equal(readOnlyRunning.steerableTurnId, undefined);
  canSend = true;

  // 4. PierService rejects queue delivery (409 delivery_unavailable) and steer+settings (409 reply_settings_unavailable).
  const queuePrep = await service.prepareSend(
    runningPublicId,
    'queue me',
    undefined,
    undefined,
    randomUUID(),
    { mode: 'queue', turnId: 'turn-0' },
  );
  await assert.rejects(() => queuePrep.deliver(), {
    code: 'delivery_unavailable',
    status: 409,
  });

  const steerWithSettingsPrep = await service.prepareSend(
    runningPublicId,
    'steer with model',
    undefined,
    { model: 'pro' },
    randomUUID(),
    { mode: 'steer', turnId: 'turn-0' },
  );
  await assert.rejects(() => steerWithSettingsPrep.deliver(), {
    code: 'reply_settings_unavailable',
    status: 409,
  });
  assert.equal(sentPayloads.length, 0);

  // Direct adapter.send with steer ignores settings and omits model; queue is rejected directly too.
  await assert.rejects(
    () =>
      adapter.send(runningId, 'direct queue', undefined, undefined, {
        requestId: randomUUID(),
        delivery: { mode: 'queue', turnId: 'turn-0' },
      }),
    { code: 'delivery_unavailable', status: 409 },
  );

  // 5. Two back-to-back steers succeed without model, even if the second arrives right as DB flips idle.
  const req1 = randomUUID();
  const req2 = randomUUID();
  const steer1 = await service.prepareSend(
    runningPublicId,
    'Also keep comments concise',
    undefined,
    undefined,
    req1,
    { mode: 'steer', turnId: 'turn-0' },
  );
  const receipt1 = await steer1.deliver();
  assert.equal(receipt1.nativeId, runningId);
  assert.equal(receipt1.clientMessageId, req1);

  fakeNow += 1_000;
  // Direct adapter steer call passing settings still preserves the session's existing model
  // rather than switching to the passed settings or dropping --model back to global default.
  const receipt2 = await adapter.send(
    runningId,
    'And add unit tests',
    undefined,
    { model: 'gemini-4-neon', effort: 'xhigh' },
    { requestId: req2, delivery: { mode: 'steer', turnId: 'turn-0' } },
  );
  assert.equal(receipt2.nativeId, runningId);
  assert.equal(receipt2.clientMessageId, req2);

  assert.deepEqual(sentPayloads, [
    {
      conversationId: runningId,
      text: 'Also keep comments concise',
      model: 'gemini-4-neon-high',
    },
    { conversationId: runningId, text: 'And add unit tests', model: 'gemini-4-neon-high' },
  ]);

  // Both steers are visible as provisional before flush.
  const beforeFlush = await service.read(runningPublicId);
  assert.deepEqual(
    beforeFlush.messages
      .filter((m) => m.provisional)
      .map((m) => ({ text: m.text, sourceMessageId: m.sourceMessageId })),
    [
      { text: 'Also keep comments concise', sourceMessageId: req1 },
      { text: 'And add unit tests', sourceMessageId: req2 },
    ],
  );
  assert.ok(beforeFlush.steerableTurnId);

  // Native USER_INPUT steps flush to disk and session returns to IDLE -> zero duplicates, no stuck running.
  await writeFile(
    transcriptPath,
    [
      userStep(2, 'Also keep comments concise', '2026-12-26T12:00:15Z'),
      modelStep(3, 'Got it, keeping comments concise.', '2026-12-26T12:00:17Z'),
      userStep(4, 'And add unit tests', '2026-12-26T12:00:20Z'),
      modelStep(5, 'Added unit tests and verified.', '2026-12-26T12:00:25Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  runningStatus = 'CASCADE_RUN_STATUS_IDLE';
  writeDb();

  const afterFlush = await service.read(runningPublicId);
  assert.equal(afterFlush.messages.filter((m) => m.provisional).length, 0);
  assert.equal(afterFlush.session.activity.state, 'idle');
  assert.equal(afterFlush.steerableTurnId, undefined);
  assert.equal(
    afterFlush.messages.filter((m) => m.text === 'Also keep comments concise').length,
    1,
  );
  assert.equal(afterFlush.messages.filter((m) => m.text === 'And add unit tests').length, 1);
  assert.equal(
    afterFlush.messages.find((m) => m.text === 'Also keep comments concise')?.sourceMessageId,
    req1,
  );
  assert.equal(
    afterFlush.messages.find((m) => m.text === 'And add unit tests')?.sourceMessageId,
    req2,
  );
});

test('createAppOverlay reconciles multiple steered USER_INPUTs landing inside the last existing TurnRange without duplicates or stuck running', () => {
  const fakeNow = 5_000_000;
  const overlay = createAppOverlay('/tmp/fake-profile', { now: () => fakeNow });
  const nativeId = 'sess-inline-steer';

  // Existing turn-0 already has 2 messages: initial user prompt ("continue") + assistant progress.
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 1,
    baseMessageCount: 2,
    turnId: 'pending-s1',
    requestId: 'req-steer-1',
    text: 'continue',
    uploadedImages: [],
    startedAt: '2026-12-26T12:00:10Z',
  });
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 1,
    baseMessageCount: 2,
    turnId: 'pending-s2',
    requestId: 'req-steer-2',
    text: 'continue',
    uploadedImages: [],
    startedAt: '2026-12-26T12:00:11Z',
  });

  // Before either steer lands on disk, the existing initial "continue" at index 0 must NOT consume pending turns.
  const beforeLanding = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-0',
      bytes: 100,
      messages: [
        {
          id: 'turn-0/step-0',
          turnId: 'turn-0',
          sourceMessageId: 'step-0',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:00Z',
        },
        {
          id: 'turn-0/step-1',
          turnId: 'turn-0',
          nativeType: 'assistantMessage',
          role: 'assistant',
          text: 'Working...',
          at: '2026-12-26T12:00:02Z',
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 2,
          status: 'running',
          startedAt: '2026-12-26T12:00:00Z',
          revision: 'r0',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(beforeLanding.messages.filter((m) => m.provisional).length, 2);
  assert.equal(beforeLanding.messages[0].sourceMessageId, 'step-0');

  // First steer lands inside the SAME turn-0 range at index 2 -> settles req-steer-1 only, leaving index 0 untouched.
  const afterFirstInline = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-1',
      bytes: 200,
      messages: [
        {
          id: 'turn-0/step-0',
          turnId: 'turn-0',
          sourceMessageId: 'step-0',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:00Z',
        },
        {
          id: 'turn-0/step-1',
          turnId: 'turn-0',
          nativeType: 'assistantMessage',
          role: 'assistant',
          text: 'Working...',
          at: '2026-12-26T12:00:02Z',
        },
        {
          id: 'turn-0/step-2',
          turnId: 'turn-0',
          sourceMessageId: 'step-2',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:12Z',
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 3,
          status: 'running',
          startedAt: '2026-12-26T12:00:00Z',
          revision: 'r1',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(afterFirstInline.messages[0].sourceMessageId, 'step-0');
  assert.equal(afterFirstInline.messages[2].sourceMessageId, 'req-steer-1');
  assert.equal(afterFirstInline.messages[2].provisional, undefined);
  assert.deepEqual(
    afterFirstInline.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    ['req-steer-2'],
  );

  // Second steer also lands inside turn-0 and turn completes -> zero provisional bubbles, no stuck running.
  const afterSecondInline = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-2',
      bytes: 300,
      messages: [
        {
          id: 'turn-0/step-0',
          turnId: 'turn-0',
          sourceMessageId: 'step-0',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:00Z',
        },
        {
          id: 'turn-0/step-1',
          turnId: 'turn-0',
          nativeType: 'assistantMessage',
          role: 'assistant',
          text: 'Working...',
          at: '2026-12-26T12:00:02Z',
        },
        {
          id: 'turn-0/step-2',
          turnId: 'turn-0',
          sourceMessageId: 'step-2',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:12Z',
        },
        {
          id: 'turn-0/step-3',
          turnId: 'turn-0',
          sourceMessageId: 'step-3',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-26T12:00:13Z',
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 4,
          status: 'completed',
          startedAt: '2026-12-26T12:00:00Z',
          revision: 'r2',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: false },
  );
  assert.equal(afterSecondInline.messages.filter((m) => m.provisional).length, 0);
  assert.equal(afterSecondInline.messages[0].sourceMessageId, 'step-0');
  assert.equal(afterSecondInline.messages[2].sourceMessageId, 'req-steer-1');
  assert.equal(afterSecondInline.messages[3].sourceMessageId, 'req-steer-2');
  assert.equal(overlay.hasActivePendingTurn(nativeId, false), false);
});

test('Agy App lookup() and list() immediately settle flushed steer turns to idle without read(), and rejected deliveries leave zero uploaded images', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-steer-r1-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const lookupSessionId = randomUUID();
  const listSessionId = randomUUID();
  let lookupStatus = 'CASCADE_RUN_STATUS_RUNNING';
  let listStatus = 'CASCADE_RUN_STATUS_RUNNING';

  const writeDb = () =>
    seedAppDb(profile, [
      {
        id: lookupSessionId,
        cwd: work,
        title: 'Lookup Settle Session',
        updatedAt: '2026-12-26 14:00:00+00:00',
        status: lookupStatus,
        notFullyIdle: lookupStatus === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
        appDataDir: basename(profile),
      },
      {
        id: listSessionId,
        cwd: work,
        title: 'List Settle Session',
        updatedAt: '2026-12-26 14:00:05+00:00',
        status: listStatus,
        notFullyIdle: listStatus === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
        appDataDir: basename(profile),
      },
    ]);
  writeDb();

  const initTranscript = async (sid: string) => {
    const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript_full.jsonl');
    await writeFile(
      file,
      [
        userStep(0, 'Initial task', '2026-12-26T14:00:00Z'),
        modelStep(1, 'Working...', '2026-12-26T14:00:02Z', 'RUNNING'),
      ].join('\n') + '\n',
    );
    return file;
  };
  const lookupTranscript = await initTranscript(lookupSessionId);
  const listTranscript = await initTranscript(listSessionId);

  let sendCount = 0;
  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send(input) {
      sendCount += 1;
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: randomUUID() };
    },
  };

  const fakeNow = Date.parse('2026-12-26T14:00:10Z');
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([lookupSessionId, listSessionId]),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  // 1. Rejected deliveries with attached images must fail closed before saving any upload file.
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const uploadDir = join(profile, 'brain', lookupSessionId, '.user_uploaded');
  for (const invalidDelivery of [
    { mode: 'queue' as const, turnId: 'turn-0' },
    { mode: 'steer' as const, turnId: undefined },
    { mode: 'steer' as const, turnId: '' },
    { mode: 'steer' as const, turnId: '   ' },
  ]) {
    await assert.rejects(
      () =>
        adapter.send(
          lookupSessionId,
          'should not save image',
          [{ mediaType: 'image/png', data: pngBase64 }],
          undefined,
          { requestId: randomUUID(), delivery: invalidDelivery },
        ),
      { code: 'delivery_unavailable', status: 409 },
    );
  }
  assert.equal(sendCount, 0);
  const uploadedFiles = await readdir(uploadDir).catch(() => []);
  assert.deepEqual(uploadedFiles, []);

  // 2. Steer both sessions, flush both transcripts, flip DB to IDLE, then call lookup() & list() directly without read().
  await adapter.send(lookupSessionId, 'steer for lookup', undefined, undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: 'turn-0' },
  });
  await adapter.send(listSessionId, 'steer for list', undefined, undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: 'turn-0' },
  });

  await writeFile(
    lookupTranscript,
    [
      userStep(2, 'steer for lookup', '2026-12-26T14:00:15Z'),
      modelStep(3, 'Done lookup steer', '2026-12-26T14:00:18Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  await writeFile(
    listTranscript,
    [
      userStep(2, 'steer for list', '2026-12-26T14:00:15Z'),
      modelStep(3, 'Done list steer', '2026-12-26T14:00:18Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  lookupStatus = 'CASCADE_RUN_STATUS_IDLE';
  listStatus = 'CASCADE_RUN_STATUS_IDLE';
  writeDb();

  // Without calling read(), lookup() settles lookupSessionId immediately to idle (never stuck 60s).
  const lookedUp = await adapter.lookup(lookupSessionId);
  assert.equal(lookedUp.activity?.state, 'idle');

  // Without calling read(), list() settles listSessionId immediately to idle.
  const listed = await adapter.list();
  assert.equal(listed.find((s) => s.nativeId === listSessionId)?.activity?.state, 'idle');
});

test('createAppOverlay requires matching uploaded image for mixed text+image pending turns and keeps sourceless adjacent images separate', () => {
  const fakeNow = 6_000_000;
  const overlay = createAppOverlay('/tmp/fake-profile', { now: () => fakeNow });

  // 1. Mixed text+image pending turn must NOT be consumed by text-only or wrong-image messages with identical text.
  const mixedId = 'sess-mixed-guard';
  overlay.enqueuePendingTurn(mixedId, {
    baseTurnCount: 0,
    baseMessageCount: 0,
    turnId: 'pending-mixed',
    requestId: 'req-mixed-guard',
    text: 'inspect this',
    uploadedImages: [
      {
        path: '/tmp/uploads/expected-shot.png',
        name: 'expected-shot.png',
        mediaType: 'image/png',
      },
    ],
    startedAt: '2026-12-26T14:10:00Z',
  });

  const externalSameTextOnly = overlay.applyOverlay(
    mixedId,
    {
      revision: 'rev-1',
      bytes: 120,
      messages: [
        {
          id: 'turn-0/step-0',
          turnId: 'turn-0',
          sourceMessageId: 'step-0',
          nativeType: 'userMessage',
          role: 'user',
          text: 'inspect this',
          at: '2026-12-26T14:10:01Z',
        },
        {
          id: 'turn-1/step-1',
          turnId: 'turn-1',
          sourceMessageId: 'step-1',
          nativeType: 'userMessage',
          role: 'user',
          text: 'inspect this',
          at: '2026-12-26T14:10:02Z',
        },
        {
          id: 'turn-1/step-1/img',
          turnId: 'turn-1',
          sourceMessageId: 'step-1',
          nativeType: 'userImage',
          role: 'user',
          text: 'wrong-shot.png',
          at: '2026-12-26T14:10:02Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'wrong-shot.png',
            imageKey: 'k-wrong',
            imageSource: 'input',
          },
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 1,
          status: 'completed',
          revision: 'r0',
          previousRevision: '',
        },
        {
          id: 'turn-1',
          start: 1,
          end: 3,
          status: 'completed',
          revision: 'r1',
          previousRevision: 'r0',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(externalSameTextOnly.messages[0].sourceMessageId, 'step-0');
  assert.equal(externalSameTextOnly.messages[1].sourceMessageId, 'step-1');
  assert.equal(externalSameTextOnly.messages.filter((m) => m.provisional).length, 2);

  // Once the real text + expected-shot.png lands, it settles cleanly onto turn-2 only.
  const matchedMixed = overlay.applyOverlay(
    mixedId,
    {
      revision: 'rev-2',
      bytes: 240,
      messages: [
        ...externalSameTextOnly.messages.filter((m) => !m.provisional),
        {
          id: 'turn-2/step-2',
          turnId: 'turn-2',
          sourceMessageId: 'step-2',
          nativeType: 'userMessage',
          role: 'user',
          text: 'inspect this',
          at: '2026-12-26T14:10:03Z',
        },
        {
          id: 'turn-2/step-2/img',
          turnId: 'turn-2',
          sourceMessageId: 'step-2',
          nativeType: 'userImage',
          role: 'user',
          text: 'expected-shot.png',
          at: '2026-12-26T14:10:03Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'expected-shot.png',
            imageKey: 'k-expected',
            imageSource: 'input',
          },
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 1,
          status: 'completed',
          revision: 'r0',
          previousRevision: '',
        },
        {
          id: 'turn-1',
          start: 1,
          end: 3,
          status: 'completed',
          revision: 'r1',
          previousRevision: 'r0',
        },
        {
          id: 'turn-2',
          start: 3,
          end: 5,
          status: 'completed',
          revision: 'r2',
          previousRevision: 'r1',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: false },
  );
  assert.equal(matchedMixed.messages.filter((m) => m.provisional).length, 0);
  assert.equal(matchedMixed.messages[0].sourceMessageId, 'step-0');
  assert.equal(matchedMixed.messages[1].sourceMessageId, 'step-1');
  assert.equal(matchedMixed.messages[3].sourceMessageId, 'req-mixed-guard');
  assert.equal(matchedMixed.messages[4].sourceMessageId, 'req-mixed-guard');

  // 2. Two adjacent image-only messages lacking sourceMessageId must NOT be merged into one group.
  const imgSplitId = 'sess-sourceless-images';
  overlay.enqueuePendingTurn(imgSplitId, {
    baseTurnCount: 0,
    baseMessageCount: 0,
    turnId: 'pending-img-a',
    requestId: 'req-img-a',
    text: '',
    uploadedImages: [{ path: '/tmp/uploads/a.png', name: 'a.png', mediaType: 'image/png' }],
    startedAt: '2026-12-26T14:11:00Z',
  });
  overlay.enqueuePendingTurn(imgSplitId, {
    baseTurnCount: 0,
    baseMessageCount: 0,
    turnId: 'pending-img-b',
    requestId: 'req-img-b',
    text: '',
    uploadedImages: [{ path: '/tmp/uploads/b.png', name: 'b.png', mediaType: 'image/png' }],
    startedAt: '2026-12-26T14:11:01Z',
  });

  const settledSplit = overlay.applyOverlay(
    imgSplitId,
    {
      revision: 'rev-split',
      bytes: 160,
      messages: [
        {
          id: 'disk-img-a',
          turnId: 'turn-0',
          nativeType: 'userImage',
          role: 'user',
          text: 'a.png',
          at: '2026-12-26T14:11:02Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'a.png',
            imageKey: 'k-a',
            imageSource: 'input',
          },
        },
        {
          id: 'disk-img-b',
          turnId: 'turn-0',
          nativeType: 'userImage',
          role: 'user',
          text: 'b.png',
          at: '2026-12-26T14:11:03Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'b.png',
            imageKey: 'k-b',
            imageSource: 'input',
          },
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 2,
          status: 'completed',
          revision: 'r0',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: false },
  );
  assert.equal(settledSplit.messages.filter((m) => m.provisional).length, 0);
  assert.equal(settledSplit.messages[0].sourceMessageId, 'req-img-a');
  assert.equal(settledSplit.messages[1].sourceMessageId, 'req-img-b');
});

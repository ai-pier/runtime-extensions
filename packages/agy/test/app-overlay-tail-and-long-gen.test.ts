import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import {
  DEFAULT_ACTIVE_PENDING_TTL_MS,
  DEFAULT_IDLE_PENDING_GRACE_MS,
  DEFAULT_MAX_ACTIVE_PENDING_TTL_MS,
  createAppOverlay,
} from '../src/app-overlay.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import {
  clearUndeliveredInboxCache,
  hasNativeUndeliveredUserMessages,
} from '../src/app-undelivered-inbox.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { clearInputBindingCache, loadSessionInputBindings } from '../src/input-binding/index.ts';
import { clearAgyTailCache, readTranscriptTailWindow } from '../src/transcript-tail-reader.ts';
import { seedAppDb } from './app-fixture.ts';

function userStep(stepIndex: number, text: string, createdAt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function modelStep(stepIndex: number, text: string, createdAt: string, status = 'DONE'): string {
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

function createFakeBridge(conversationId: string): AgyAppBridge {
  return {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send() {
      return { conversationId };
    },
    async create() {
      return { conversationId };
    },
  };
}

/**
 * Write a > 2 MiB transcript with exact turn IDs `turn-0 .. turn-9` so
 * `readTranscriptTailWindow` (minFileBytes = 2 MiB) genuinely engages with `hasEarlier: true`.
 */
async function seedLargeTenTurnTranscript(
  profile: string,
  nativeId: string,
): Promise<{ transcriptPath: string }> {
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  const filler = 'x'.repeat(230 * 1024);
  const lines: string[] = [];
  for (let i = 0; i <= 9; i++) {
    const ts = `2026-12-31T13:50:${String(i).padStart(2, '0')}Z`;
    lines.push(userStep(i, `seed-turn-${i}`, ts));
    lines.push(modelStep(i, `reply-${i}:${filler}`, ts, i === 9 ? 'RUNNING' : 'DONE'));
  }
  await writeFile(transcriptPath, lines.join('\n') + '\n', 'utf8');
  return { transcriptPath };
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

async function waitForBindingState(
  profile: string,
  nativeId: string,
  requestId: string,
  expectedState: string,
): Promise<Awaited<ReturnType<typeof loadSessionInputBindings>>[number]> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const records = await loadSessionInputBindings(profile, nativeId);
    const match = records.find((item) => item.requestId === requestId);
    if (match?.state === expectedState) return match;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const records = await loadSessionInputBindings(profile, nativeId);
  const match = records.find((item) => item.requestId === requestId);
  assert.equal(
    match?.state,
    expectedState,
    `expected persisted binding ${requestId} to reach state=${expectedState}`,
  );
  return match!;
}

test('canOverlayOnTail enforces firstTailTurnNumber <= earliestPendingAnchorTurnNumber across pendingTurns and stagedBindings', () => {
  const overlay = createAppOverlay('/tmp/fake-tail-anchor-profile', { now: () => 1_000_000 });
  const id = 'sess-anchor-bounds';

  // No unsettled items -> tail overlay is always allowed.
  assert.equal(overlay.earliestPendingAnchorTurnNumber(id), undefined);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-14'), true);

  // Pending turns anchored at turn-9 and turn-10.
  overlay.enqueuePendingTurn(id, {
    baseTurnCount: 10,
    baseAnchor: { lastTurnId: 'turn-9', lastTurnNumber: 9 },
    turnId: 'pending-a',
    requestId: 'req-a',
    text: 'first',
    uploadedImages: [],
    startedAt: '2026-12-31T14:00:00Z',
  });
  overlay.enqueuePendingTurn(id, {
    baseTurnCount: 11,
    baseAnchor: { lastTurnId: 'turn-10', lastTurnNumber: 10 },
    turnId: 'pending-b',
    requestId: 'req-b',
    text: 'second',
    uploadedImages: [],
    startedAt: '2026-12-31T14:00:01Z',
  });
  assert.equal(overlay.earliestPendingAnchorTurnNumber(id), 9);
  assert.equal(overlay.canOverlayOnTail(id, false, 'turn-14'), true);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-8'), true);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-9'), true);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-10'), false);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-11'), false);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-14'), false);
  assert.equal(overlay.canOverlayOnTail(id, true, undefined), false);
  assert.equal(overlay.canOverlayOnTail(id, true, 'pending-a'), false);

  // Earlier staged binding lowers minAnchorNum to 8.
  overlay.registerStagedBinding(id, {
    requestId: 'req-staged',
    state: 'delivery_unknown',
    baseTurnCount: 9,
    baseAnchor: { lastTurnId: 'turn-8', lastTurnNumber: 8 },
    text: 'staged-earlier',
    uploadedImages: [],
  });
  assert.equal(overlay.earliestPendingAnchorTurnNumber(id), 8);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-8'), true);
  assert.equal(overlay.canOverlayOnTail(id, true, 'turn-9'), false);

  // Zero-indexed turn-0 anchor must not trip falsy checks.
  const zeroId = 'sess-zero-anchor';
  overlay.enqueuePendingTurn(zeroId, {
    baseTurnCount: 1,
    baseAnchor: { lastTurnId: 'turn-0', lastTurnNumber: 0 },
    turnId: 'pending-z',
    requestId: 'req-z',
    text: 'after zero',
    uploadedImages: [],
    startedAt: '2026-12-31T14:00:00Z',
  });
  assert.equal(overlay.earliestPendingAnchorTurnNumber(zeroId), 0);
  assert.equal(overlay.canOverlayOnTail(zeroId, true, 'turn-0'), true);
  assert.equal(overlay.canOverlayOnTail(zeroId, true, 'turn-1'), false);

  // Missing numeric anchor (even with baseTurnCount === 0) must fail closed when hasEarlier === true.
  const unanchoredId = 'sess-unanchored';
  overlay.enqueuePendingTurn(unanchoredId, {
    baseTurnCount: 0,
    turnId: 'pending-u',
    requestId: 'req-u',
    text: 'no anchor',
    uploadedImages: [],
    startedAt: '2026-12-31T14:00:00Z',
  });
  assert.equal(overlay.earliestPendingAnchorTurnNumber(unanchoredId), undefined);
  assert.equal(overlay.canOverlayOnTail(unanchoredId, true, 'turn-0'), false);
  assert.equal(overlay.canOverlayOnTail(unanchoredId, false, 'turn-0'), true);
});

test('Boundary 1 E2E: batch flushing 5 turns (turn-10..14) with recentTurns=1, recentTurns=4, readObserved, lookup(), and turnObserver falls back to full read and reconciles 100% of pending turns with 0 duplicates', async (t) => {
  clearAgyTailCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'agy-app-tail-anchor-e2e-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const batchMsgs = ['msg-10', 'msg-11', 'msg-12', 'msg-13', 'msg-14'];
  const appendFiveTurns = async (transcriptPath: string) => {
    const batchLines: string[] = [];
    for (let i = 0; i < batchMsgs.length; i++) {
      const step = 10 + i;
      const ts = `2026-12-31T14:16:${String(20 + i).padStart(2, '0')}Z`;
      batchLines.push(userStep(step, batchMsgs[i], ts));
      if (step === 14) {
        batchLines.push(modelStep(15, 'All 5 queued inputs handled.', '2026-12-31T14:16:29Z'));
      }
    }
    await appendFile(transcriptPath, batchLines.join('\n') + '\n', 'utf8');
  };

  // Run identical 5-turn batch-flush scenario across:
  // (a) read({ recentTurns: 1 }), (b) read({ recentTurns: 4 }),
  // (c) readObserved(), and (d) lookup() / settlePendingOverlay.
  for (const mode of ['recent-1', 'recent-4', 'observe', 'lookup'] as const) {
    const nativeId = randomUUID();
    let status = 'CASCADE_RUN_STATUS_RUNNING';
    const writeDb = () =>
      seedAppDb(profile, [
        {
          id: nativeId,
          cwd: work,
          title: `Batch Flush ${mode}`,
          updatedAt: '2026-12-31 14:00:00+00:00',
          status,
          notFullyIdle: status === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
          appDataDir: basename(profile),
        },
      ]);
    writeDb();
    const { transcriptPath } = await seedLargeTenTurnTranscript(profile, nativeId);

    let fakeNow = Date.parse('2026-12-31T14:00:00Z');
    const adapter = createAgyAppAdapter({
      profile,
      bridge: createFakeBridge(nativeId),
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
      now: () => fakeNow,
    });
    t.after(() => adapter.close?.());

    // Prime steer context / observed inventory on turn-0..9.
    const initial =
      mode === 'observe'
        ? (
            await adapter.readObserved!(nativeId, {
              checkpoint: [],
              changedTurns: [],
              rewritten: false,
            })
          ).detail
        : await adapter.read(nativeId, { recentTurns: 4 });
    assert.equal(initial.turns?.at(-1)?.id, 'turn-9');

    // Enqueue 5 queued steers while session is stalled on turn-9 (all anchored at turn-9).
    const reqIds: string[] = [];
    for (const text of batchMsgs) {
      const reqId = randomUUID();
      reqIds.push(reqId);
      fakeNow += 1_000;
      await adapter.send(nativeId, text, undefined, undefined, {
        requestId: reqId,
        delivery: { mode: 'steer', turnId: 'turn-9' },
      });
    }

    // Batch-flush 5 turns (turn-10..14) onto disk and transition session to IDLE.
    await appendFiveTurns(transcriptPath);
    status = 'CASCADE_RUN_STATUS_IDLE';
    writeDb();

    // Confirm cold tail windows genuinely cut off turn-10 (firstTailTurn > 9) with hasEarlier=true.
    clearAgyTailCache();
    const tail1 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 1 });
    assert.ok(tail1 && tail1.hasEarlier, 'recentTurns=1 must engage tail window with hasEarlier');
    assert.equal(tail1.snapshot.ranges[0]?.id, 'turn-14');
    clearAgyTailCache();
    const tail4 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
    assert.ok(tail4 && tail4.hasEarlier, 'recentTurns=4 must engage tail window with hasEarlier');
    assert.equal(tail4.snapshot.ranges[0]?.id, 'turn-11');
    // Clear tail cache so the adapter under test genuinely reads the truncated cold tail
    // window (`turn-14` for recent-1, `turn-11..14` for recent-4/lookup) and must fall back!
    clearAgyTailCache();

    if (mode === 'recent-1') {
      const detail = await adapter.read(nativeId, { recentTurns: 1 });
      assert.equal(
        detail.messages.filter((m) => m.provisional).length,
        0,
        'recentTurns=1 must fall back to full read and leave 0 provisional duplicates',
      );
      assert.equal(detail.session.activity?.state, 'idle');
      assert.equal(detail.messages.find((m) => m.text === 'msg-14')?.sourceMessageId, reqIds[4]);
    } else if (mode === 'recent-4') {
      const detail = await adapter.read(nativeId, { recentTurns: 4 });
      assert.equal(
        detail.messages.filter((m) => m.provisional).length,
        0,
        'recentTurns=4 must fall back to full read and leave 0 provisional duplicates',
      );
      assert.equal(detail.session.activity?.state, 'idle');
      for (let i = 1; i < batchMsgs.length; i++) {
        const matches = detail.messages.filter((m) => m.text === batchMsgs[i]);
        assert.equal(matches.length, 1, `msg-${10 + i} must not duplicate`);
        assert.equal(matches[0].sourceMessageId, reqIds[i]);
      }
    } else if (mode === 'observe') {
      const observed = await adapter.readObserved!(nativeId, {
        checkpoint: initial.turns!.map((turn) => ({ id: turn.id, revision: 'stale' })),
        changedTurns: [],
        rewritten: false,
      });
      assert.equal(
        observed.detail.messages.filter((m) => m.provisional).length,
        0,
        'readObserved must reject truncated observeTail and settle all 5 pending turns',
      );
      assert.equal(observed.detail.session.activity?.state, 'idle');
    } else {
      // lookup() exercises settlePendingOverlay directly without calling read().
      const looked = await adapter.lookup(nativeId);
      assert.equal(
        looked.activity?.state,
        'idle',
        'lookup()/settlePendingOverlay must fall back past 4-turn tail and settle all 5 turns',
      );
    }

    // Full read after the triggering call confirms ALL 5 turns (turn-10..14) are bound with 0 duplicates.
    const full = await adapter.read(nativeId);
    assert.equal(full.messages.filter((m) => m.provisional).length, 0);
    for (let i = 0; i < batchMsgs.length; i++) {
      const matches = full.messages.filter((m) => m.text === batchMsgs[i]);
      assert.equal(matches.length, 1, `[${mode}] ${batchMsgs[i]} must appear exactly once`);
      assert.equal(matches[0].sourceMessageId, reqIds[i], `[${mode}] ${batchMsgs[i]} bound`);
      assert.equal(matches[0].provisional, undefined);
      await waitForBindingState(profile, nativeId, reqIds[i], 'bound');
    }
  }

  // (e) Verify createAppTurnObserver falls back when tail firstTurnNum > Math.min(watermark, minAnchorNum),
  // even when watermark (12) is ahead of minAnchorNum (9).
  const obsId = randomUUID();
  const { transcriptPath: obsTranscript } = await seedLargeTenTurnTranscript(profile, obsId);
  const obsOverlay = createAppOverlay(profile, { now: () => Date.parse('2026-12-31T14:00:00Z') });
  const obsReqIds = batchMsgs.map((text, i) => {
    const reqId = randomUUID();
    obsOverlay.enqueuePendingTurn(obsId, {
      baseTurnCount: 10,
      baseAnchor: { lastTurnId: 'turn-9', lastTurnNumber: 9 },
      turnId: `pending-obs-${i}`,
      requestId: reqId,
      text,
      uploadedImages: [],
      startedAt: '2026-12-31T14:00:01Z',
    });
    return reqId;
  });
  await appendFiveTurns(obsTranscript);
  clearAgyTailCache();
  const observer = createAppTurnObserver({
    profile,
    coalesceMessagesMs: 0,
    hasListeners: () => true,
    isClosed: () => false,
    publish: () => undefined,
    lookupSession: async (id) => ({
      nativeId: id,
      title: 'Observer Anchor Fallback',
      cwd: work,
      updatedAt: '2026-12-31T14:16:30Z',
      nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: false,
    }),
    checkWriters: async () => new Set([obsId]),
    waitingForSession: async () => [],
    hydrateOverlay: (id) => obsOverlay.hydrateOverlay(id),
    hasActivePendingTurn: (id, running) => obsOverlay.hasActivePendingTurn(id, running),
    earliestPendingAnchorTurnNumber: (id) => obsOverlay.earliestPendingAnchorTurnNumber(id),
    canOverlayOnTail: (id, hasEarlier, firstTailTurnId) =>
      obsOverlay.canOverlayOnTail(id, hasEarlier, firstTailTurnId),
    applyOverlay: (id, snap, opts) => obsOverlay.applyOverlay(id, snap, opts),
    activityFor: (sess, writers, waiting) => obsOverlay.activityFor(sess, writers, waiting),
  });
  t.after(() => observer.clear());

  // Seed watermark at turn-12 (higher than minAnchorNum=9) so watermark alone would NOT trigger fallback
  // on a 4-turn tail starting at turn-11, proving minAnchorNum=9 forces full fallback!
  observer.prepareSendBaseline(
    obsId,
    {
      messages: [],
      ranges: [
        {
          id: 'turn-12',
          start: 0,
          end: 0,
          status: 'completed',
          completedAt: '2026-12-31T14:16:22Z',
          revision: 'r12',
          previousRevision: '',
        },
      ],
    },
    false,
  );
  await observer.reconcileNow(obsId);
  assert.equal(
    obsOverlay.getOverlay(obsId).pendingTurns.length,
    0,
    'turnObserver must fall back to full read using Math.min(watermark, minAnchorNum) and reconcile turn-10..14',
  );
  assert.equal(
    new Set(obsOverlay.getOverlay(obsId).submittedRequests.values()).size,
    obsReqIds.length,
  );
});

test('Boundary 2 E2E: long generation >10m with native undelivered user message defers active_ttl_expired across reads & restarts, binds cleanly on flush, and cleans up at 60m ceiling or after idleGraceMs', async (t) => {
  clearUndeliveredInboxCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'agy-app-long-gen-ttl-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  let status = 'CASCADE_RUN_STATUS_RUNNING';
  const writeDb = () =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Long Generation Chat',
        updatedAt: '2026-12-31 13:56:58+00:00',
        status,
        notFullyIdle: status === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
        appDataDir: basename(profile),
      },
    ]);
  writeDb();

  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    transcriptPath,
    [
      userStep(0, 'Start deep analysis', '2026-12-31T13:56:00Z'),
      modelStep(1, 'Thinking deeply...', '2026-12-31T13:56:58Z', 'RUNNING'),
    ].join('\n') + '\n',
    'utf8',
  );

  let fakeNow = Date.parse('2026-12-31T13:59:00Z');
  const makeAdapter = () =>
    createAgyAppAdapter({
      profile,
      bridge: createFakeBridge(nativeId),
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
      now: () => fakeNow,
    });

  const adapter1 = makeAdapter();
  t.after(() => adapter1.close?.());

  // 1. Send two identical-text queued steers ("continue") during a 17-minute generation stall.
  //    Historically, expiring the first at 10m caused ambiguous cascade for both.
  const req1 = randomUUID();
  const req2 = randomUUID();
  await adapter1.send(nativeId, 'continue', undefined, undefined, {
    requestId: req1,
    delivery: { mode: 'steer', turnId: 'turn-0' },
  });
  fakeNow += 60_000; // +1m
  await adapter1.send(nativeId, 'continue', undefined, undefined, {
    requestId: req2,
    delivery: { mode: 'steer', turnId: 'turn-0' },
  });

  // Native inbox holds unconsumed user messages on disk.
  const msg1 = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm1',
    recipient: nativeId,
    sender: 'user',
    priority: 'MESSAGE_PRIORITY_HIGH',
    timestamp: '2026-12-31T13:59:00Z',
    stepPayload: 'opaque',
  });
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), true);

  // 2. Advance past 10 minutes (to +15m from req1) while still running -> must NOT mark ambiguous.
  fakeNow = Date.parse('2026-12-31T13:59:00Z') + 15 * 60_000;
  const at15m = await adapter1.read(nativeId);
  assert.deepEqual(
    at15m.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [req1, req2],
  );
  assert.equal(at15m.session.activity?.state, 'running');
  const bindingsAt15m = await loadSessionInputBindings(profile, nativeId);
  assert.equal(bindingsAt15m.find((b) => b.requestId === req1)?.state, 'accepted');
  assert.equal(bindingsAt15m.find((b) => b.requestId === req1)?.pendingText, 'continue');
  assert.equal(bindingsAt15m.find((b) => b.requestId === req2)?.state, 'accepted');

  // 3. Fresh adapter instance (simulating daemon restart at +16m) must hydrate both accepted turns!
  fakeNow = Date.parse('2026-12-31T13:59:00Z') + 16 * 60_000;
  const adapter2 = makeAdapter();
  t.after(() => adapter2.close?.());
  const afterRestart = await adapter2.read(nativeId);
  assert.deepEqual(
    afterRestart.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [req1, req2],
  );

  // 4. At +17m, Antigravity consumes `undelivered/` (unlinks sentinel) and flushes both turns to disk,
  //    then transitions to IDLE. Both must bind cleanly with 0 ambiguous cascade and 0 duplicates!
  fakeNow = Date.parse('2026-12-31T13:59:00Z') + 17 * 60_000;
  await unlink(msg1.sentinelPath);
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), false);
  await appendFile(
    transcriptPath,
    [
      userStep(2, 'continue', '2026-12-31T14:16:00Z'),
      userStep(3, 'continue', '2026-12-31T14:16:01Z'),
      modelStep(4, 'Resumed and completed both.', '2026-12-31T14:16:05Z'),
    ].join('\n') + '\n',
    'utf8',
  );
  status = 'CASCADE_RUN_STATUS_IDLE';
  writeDb();

  const afterFlush = await adapter2.read(nativeId);
  assert.equal(afterFlush.messages.filter((m) => m.provisional).length, 0);
  assert.equal(afterFlush.session.activity?.state, 'idle');
  const flushedContinues = afterFlush.messages.filter((m) => m.text === 'continue');
  assert.equal(flushedContinues.length, 2);
  assert.deepEqual(
    flushedContinues.map((m) => m.sourceMessageId),
    [req1, req2],
  );
  await waitForBindingState(profile, nativeId, req1, 'bound');
  await waitForBindingState(profile, nativeId, req2, 'bound');

  // 5. Hard 60-minute ceiling expires even while running with undelivered user message still on disk.
  status = 'CASCADE_RUN_STATUS_RUNNING';
  writeDb();
  const capStart = fakeNow + 10_000;
  fakeNow = capStart;
  const reqCap = randomUUID();
  await adapter2.send(nativeId, 'very long stall', undefined, undefined, {
    requestId: reqCap,
    delivery: { mode: 'steer', turnId: 'turn-3' },
  });
  const msgCap = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'm-cap',
    recipient: nativeId,
    sender: 'user',
    priority: 'MESSAGE_PRIORITY_HIGH',
    timestamp: new Date(capStart).toISOString(),
  });

  fakeNow = capStart + DEFAULT_MAX_ACTIVE_PENDING_TTL_MS - 1_000;
  const beforeHardCap = await adapter2.read(nativeId);
  assert.deepEqual(
    beforeHardCap.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [reqCap],
  );

  fakeNow = capStart + DEFAULT_MAX_ACTIVE_PENDING_TTL_MS;
  const atHardCap = await adapter2.read(nativeId);
  assert.equal(atHardCap.messages.filter((m) => m.provisional).length, 0);
  const capBinding = await waitForBindingState(profile, nativeId, reqCap, 'ambiguous');
  assert.equal(capBinding.ambiguityReason, 'active_ttl_expired');

  // Fresh instance at >= 60m must not re-hydrate it either.
  const overlayAfterCap = createAppOverlay(profile, { now: () => fakeNow });
  await overlayAfterCap.hydrateOverlay(nativeId);
  assert.equal(overlayAfterCap.getOverlay(nativeId).pendingTurns.length, 0);

  // 6. Session turning IDLE past idleGraceMs cleans up >10m deferred pending turn even if stale sentinel remains.
  const idleStart = fakeNow + 10_000;
  fakeNow = idleStart;
  const reqIdle = randomUUID();
  await adapter2.send(nativeId, 'idle after stall', undefined, undefined, {
    requestId: reqIdle,
    delivery: { mode: 'steer', turnId: 'turn-3' },
  });

  // Alive at +15m while running.
  fakeNow = idleStart + 15 * 60_000;
  const runningAt15m = await adapter2.read(nativeId);
  assert.deepEqual(
    runningAt15m.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [reqIdle],
  );

  // Flip session to IDLE without flushing transcript -> kept during grace, expired after idleGraceMs.
  status = 'CASCADE_RUN_STATUS_IDLE';
  writeDb();
  const firstIdleRead = await adapter2.read(nativeId);
  assert.equal(firstIdleRead.messages.filter((m) => m.provisional).length, 1);

  fakeNow += DEFAULT_IDLE_PENDING_GRACE_MS - 1_000;
  const insideGrace = await adapter2.read(nativeId);
  assert.equal(insideGrace.messages.filter((m) => m.provisional).length, 1);

  fakeNow += 1_000;
  const pastGrace = await adapter2.read(nativeId);
  assert.equal(pastGrace.messages.filter((m) => m.provisional).length, 0);
  assert.equal(pastGrace.session.activity?.state, 'idle');
  const idleBinding = await waitForBindingState(profile, nativeId, reqIdle, 'ambiguous');
  assert.equal(idleBinding.ambiguityReason, 'idle_grace_expired');
  await unlink(msgCap.sentinelPath);
});

test('undelivered inbox reader ignores non-user notices, task receipts, and symlinks, and expires >10m pending turns once user queue empties', async (t) => {
  clearUndeliveredInboxCache();
  const root = await mkdtemp(join(tmpdir(), 'agy-app-undelivered-safety-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  await mkdir(profile, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // System low-priority force-cancel notice, background task receipt, and parent-agent message must NOT count as user input.
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'sys-1',
    recipient: nativeId,
    sender: 'system',
    priority: 'MESSAGE_PRIORITY_LOW',
    content: '[Notice] All your subagents and background tasks have been stopped.',
  });
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'task-1',
    recipient: nativeId,
    sender: `${nativeId}/task-23922`,
    priority: 'MESSAGE_PRIORITY_HIGH',
    content: 'Task finished',
  });
  await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'parent-1',
    recipient: nativeId,
    sender: randomUUID(),
    priority: 'MESSAGE_PRIORITY_HIGH',
    content: 'Message from Parent Agent',
  });
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), false);

  // Symlinked JSON target or symlinked sentinel must be refused (sandbox safety).
  const outsideFile = join(root, 'outside-user.json');
  await writeFile(outsideFile, JSON.stringify({ sender: 'user' }), 'utf8');
  const messagesDir = join(profile, 'brain', nativeId, '.system_generated', 'messages');
  const undeliveredDir = join(messagesDir, 'undelivered');
  const symId = randomUUID();
  await symlink(outsideFile, join(messagesDir, `${symId}.json`));
  await writeFile(join(undeliveredDir, symId), '', 'utf8');
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), false);

  // Path-traversal nativeId must fail closed.
  assert.equal(hasNativeUndeliveredUserMessages(profile, '../escape'), false);

  // With only non-user messages on disk, >10m pending turn expires normally on active_ttl_expired.
  let fakeNow = 1_000_000;
  const overlay = createAppOverlay(profile, { now: () => fakeNow });
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 1,
    baseAnchor: { lastTurnId: 'turn-0', lastTurnNumber: 0 },
    turnId: 'pending-sys-only',
    requestId: 'req-sys-only',
    text: 'hello',
    uploadedImages: [],
    startedAt: '2026-12-31T14:00:00Z',
  });
  fakeNow += DEFAULT_ACTIVE_PENDING_TTL_MS;
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), false);

  // Once a real user message exists, >10m pending turn is deferred; once unlinked, it expires immediately.
  const realUser = await writeUndeliveredMessage(profile, nativeId, randomUUID(), {
    id: 'real-user',
    recipient: nativeId,
    sender: 'user',
    priority: 'MESSAGE_PRIORITY_HIGH',
  });
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), true);

  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 1,
    baseAnchor: { lastTurnId: 'turn-0', lastTurnNumber: 0 },
    turnId: 'pending-real-user',
    requestId: 'req-real-user',
    text: 'queued while generating',
    uploadedImages: [],
    startedAt: '2026-12-31T14:10:00Z',
  });
  fakeNow += DEFAULT_ACTIVE_PENDING_TTL_MS + 5 * 60_000;
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), true);

  await unlink(realUser.sentinelPath);
  assert.equal(hasNativeUndeliveredUserMessages(profile, nativeId), false);
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), false);
});

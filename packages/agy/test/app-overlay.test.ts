import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { PierService } from '@ai-pier/core/service';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import {
  createAppOverlay,
  DEFAULT_ACTIVE_PENDING_TTL_MS,
  DEFAULT_IDLE_PENDING_GRACE_MS,
  DEFAULT_MAX_PENDING_TURNS,
} from '../src/app-overlay.ts';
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

function modelStep(stepIndex: number, text: string, createdAt: string) {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: createdAt,
    model: 'gemini-4-neon-high',
    content: text,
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

test('agy-app pendingTurns preserves back-to-back sends across callback turn and 20s+ compaction, settling one-by-one with zero evaporation or duplicates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-overlay-e2e-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  let sessionStatus = 'CASCADE_RUN_STATUS_RUNNING';
  let writerActive = true;
  const writeDb = () =>
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Busy Compaction Chat',
        updatedAt: '2026-12-25 00:30:00+00:00',
        status: sessionStatus,
        notFullyIdle: sessionStatus === 'CASCADE_RUN_STATUS_RUNNING' ? 1 : 0,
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
      userStep(0, 'Initial request', '2026-12-25T00:30:00Z'),
      modelStep(1, 'Working on it...', '2026-12-25T00:30:02Z'),
    ].join('\n') + '\n',
  );

  let fakeNow = Date.parse('2026-12-25T00:31:00Z');
  const adapter = createAgyAppAdapter({
    profile,
    bridge: createFakeBridge(nativeId),
    watchFiles: false,
    checkWriters: async () => (writerActive ? new Set([nativeId]) : new Set()),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  const publicId = `${service.sourceAgents[0].prefix}.${nativeId}`;

  const req1 = randomUUID();
  const req2 = randomUUID();

  // 1. Send 2 messages back-to-back while session is running / compacting.
  const send1 = await service.prepareSend(publicId, 'First follow-up', undefined, undefined, req1);
  await send1.deliver();
  fakeNow += 1_000;
  const send2 = await service.prepareSend(publicId, 'Second follow-up', undefined, undefined, req2);
  await send2.deliver();

  // Both messages must be projected in order as provisional: true with their exact requestIds.
  const afterBoth = await service.read(publicId);
  assert.equal(afterBoth.session.activity.state, 'running');
  const provisionalAfterBoth = afterBoth.messages.filter((m) => m.provisional);
  assert.equal(provisionalAfterBoth.length, 2);
  assert.deepEqual(
    provisionalAfterBoth.map((m) => ({
      role: m.role,
      text: m.text,
      sourceMessageId: m.sourceMessageId,
      provisional: m.provisional,
    })),
    [
      { role: 'user', text: 'First follow-up', sourceMessageId: req1, provisional: true },
      { role: 'user', text: 'Second follow-up', sourceMessageId: req2, provisional: true },
    ],
  );

  // 2. An unrelated callback turn lands on disk during compaction; neither pending turn may be cleared or mis-tagged.
  await writeFile(
    transcriptPath,
    [
      userStep(
        2,
        '<pier-matter-events>child task completed</pier-matter-events>',
        '2026-12-25T00:31:10Z',
      ),
      modelStep(3, 'Acknowledged event', '2026-12-25T00:31:12Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );

  // 3. Advance clock by 25s (past old 15s TTL) and then another 30s (55s total compaction).
  fakeNow += 25_000;
  const midCompaction = await service.read(publicId);
  const callbackMsg = midCompaction.messages.find((m) => m.text.includes('<pier-matter-events>'));
  assert.ok(callbackMsg, 'callback turn should be visible on disk');
  assert.notEqual(callbackMsg.sourceMessageId, req1);
  assert.notEqual(callbackMsg.sourceMessageId, req2);
  assert.deepEqual(
    midCompaction.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [req1, req2],
  );

  fakeNow += 30_000;
  const lateCompaction = await service.read(publicId);
  assert.deepEqual(
    lateCompaction.messages.filter((m) => m.provisional).map((m) => m.sourceMessageId),
    [req1, req2],
  );

  // 4. First follow-up flushes to disk -> settles req1 onto real turn with 0 duplicates; req2 stays provisional.
  await writeFile(
    transcriptPath,
    [
      userStep(4, 'First follow-up', '2026-12-25T00:32:00Z'),
      modelStep(5, 'Handled first follow-up', '2026-12-25T00:32:05Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );

  const afterFirstFlush = await service.read(publicId);
  const firstMatches = afterFirstFlush.messages.filter((m) => m.text === 'First follow-up');
  assert.equal(firstMatches.length, 1, 'First follow-up must not render twice');
  assert.equal(firstMatches[0].sourceMessageId, req1);
  assert.equal(firstMatches[0].provisional, undefined);

  const remainingProvisional = afterFirstFlush.messages.filter((m) => m.provisional);
  assert.equal(remainingProvisional.length, 1);
  assert.equal(remainingProvisional[0].text, 'Second follow-up');
  assert.equal(remainingProvisional[0].sourceMessageId, req2);

  // 5. Second follow-up flushes to disk -> settles req2 cleanly; 0 provisional messages remain.
  await writeFile(
    transcriptPath,
    [
      userStep(6, 'Second follow-up', '2026-12-25T00:32:10Z'),
      modelStep(7, 'Handled second follow-up', '2026-12-25T00:32:15Z'),
    ].join('\n') + '\n',
    { flag: 'a' },
  );

  const afterSecondFlush = await service.read(publicId);
  assert.equal(afterSecondFlush.messages.filter((m) => m.provisional).length, 0);
  const secondMatches = afterSecondFlush.messages.filter((m) => m.text === 'Second follow-up');
  assert.equal(secondMatches.length, 1, 'Second follow-up must not render twice');
  assert.equal(secondMatches[0].sourceMessageId, req2);
  assert.equal(secondMatches[0].provisional, undefined);

  // Also verify first message kept its reconciled sourceMessageId on subsequent reads.
  const firstAfterAll = afterSecondFlush.messages.filter((m) => m.text === 'First follow-up');
  assert.equal(firstAfterAll.length, 1);
  assert.equal(firstAfterAll[0].sourceMessageId, req1);

  // 6. Verify idle grace cleanup when a hung pending turn never lands after returning to idle.
  const hungReq = randomUUID();
  const hungSend = await service.prepareSend(
    publicId,
    'Never lands',
    undefined,
    undefined,
    hungReq,
  );
  await hungSend.deliver();

  // Session returns to IDLE in DB while the Antigravity App daemon remains alive (writerActive stays true).
  sessionStatus = 'CASCADE_RUN_STATUS_IDLE';
  writerActive = true;
  writeDb();

  // First idle read starts the grace timer -> still visible during grace period.
  const idleStart = await service.read(publicId);
  assert.equal(idleStart.messages.filter((m) => m.provisional).length, 1);

  fakeNow += DEFAULT_IDLE_PENDING_GRACE_MS - 1_000;
  const withinGrace = await service.read(publicId);
  assert.equal(withinGrace.messages.filter((m) => m.provisional).length, 1);

  fakeNow += 2_000;
  const afterGrace = await service.read(publicId);
  assert.equal(afterGrace.messages.filter((m) => m.provisional).length, 0);
  assert.equal(afterGrace.session.activity.state, 'idle');
});

test('createAppOverlay deduplicates by requestId, enforces queue cap, settles identical texts sequentially, and enforces active TTL', () => {
  let fakeNow = 1_000_000;
  const overlay = createAppOverlay('/tmp/fake-profile', { now: () => fakeNow });
  const nativeId = 'sess-1';

  // Identical text sent twice with distinct requestIds settles strictly one-by-one.
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'p-1',
    requestId: 'req-a',
    text: 'continue',
    uploadedImages: [],
    startedAt: '2026-12-25T00:00:00Z',
  });
  // Duplicate requestId is idempotent.
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'p-1-dup',
    requestId: 'req-a',
    text: 'continue',
    uploadedImages: [],
    startedAt: '2026-12-25T00:00:00Z',
  });
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'p-2',
    requestId: 'req-b',
    text: 'continue',
    uploadedImages: [],
    startedAt: '2026-12-25T00:00:01Z',
  });
  assert.equal(overlay.getOverlay(nativeId).pendingTurns.length, 2);

  // Only first "continue" lands on disk -> req-a settles, req-b stays provisional.
  const oneOnDisk = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-1',
      bytes: 100,
      messages: [
        {
          id: 'disk-0',
          turnId: 'turn-0',
          nativeType: 'userMessage',
          role: 'user',
          text: 'continue',
          at: '2026-12-25T00:00:02Z',
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 1,
          status: 'running',
          startedAt: '2026-12-25T00:00:02Z',
          revision: 'r0',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(oneOnDisk.messages.length, 2);
  assert.equal(oneOnDisk.messages[0].sourceMessageId, 'req-a');
  assert.equal(oneOnDisk.messages[0].provisional, undefined);
  assert.equal(oneOnDisk.messages[1].sourceMessageId, 'req-b');
  assert.equal(oneOnDisk.messages[1].provisional, true);

  // Active TTL safety cap clears even while running after 10 minutes.
  fakeNow += DEFAULT_ACTIVE_PENDING_TTL_MS - 1_000;
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), true);
  fakeNow += 1_000;
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), false);

  // Queue cap bounds pendingTurns at DEFAULT_MAX_PENDING_TURNS (32).
  const capId = 'sess-cap';
  for (let i = 0; i < DEFAULT_MAX_PENDING_TURNS + 5; i++) {
    overlay.enqueuePendingTurn(capId, {
      baseTurnCount: 0,
      turnId: `p-${i}`,
      requestId: `req-${i}`,
      text: `msg-${i}`,
      uploadedImages: [],
      startedAt: '2026-12-25T00:00:00Z',
    });
  }
  const queued = overlay.getOverlay(capId).pendingTurns;
  assert.equal(queued.length, DEFAULT_MAX_PENDING_TURNS);
  assert.equal(queued[0].requestId, 'req-5');
  assert.equal(queued.at(-1)?.requestId, `req-${DEFAULT_MAX_PENDING_TURNS + 4}`);
});

test('createAppOverlay matches pure-image pending turns by uploaded basename and settles mixed text+image turns without false consumption', () => {
  const fakeNow = 2_000_000;
  const overlay = createAppOverlay('/tmp/fake-profile', { now: () => fakeNow });
  const nativeId = 'sess-img';

  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'p-img-only',
    requestId: 'req-img-only',
    text: '',
    uploadedImages: [
      {
        path: '/tmp/uploads/pier-1-0-aaaa1111.png',
        name: 'pier-1-0-aaaa1111.png',
        mediaType: 'image/png',
      },
    ],
    startedAt: '2026-12-25T00:00:00Z',
  });
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'p-mixed',
    requestId: 'req-mixed',
    text: 'check this screenshot',
    uploadedImages: [
      {
        path: '/tmp/uploads/pier-2-0-bbbb2222.png',
        name: 'pier-2-0-bbbb2222.png',
        mediaType: 'image/png',
      },
    ],
    startedAt: '2026-12-25T00:00:01Z',
  });

  // Unrelated image turn on disk must NOT consume req-img-only.
  const withUnrelatedImg = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-1',
      bytes: 100,
      messages: [
        {
          id: 'disk-img-other',
          turnId: 'turn-0',
          nativeType: 'userImage',
          role: 'user',
          text: 'unrelated-image.png',
          at: '2026-12-25T00:00:02Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'unrelated-image.png',
            imageKey: 'k-other',
            imageSource: 'input',
          },
        },
      ],
      ranges: [
        {
          id: 'turn-0',
          start: 0,
          end: 1,
          status: 'running',
          startedAt: '2026-12-25T00:00:02Z',
          revision: 'r0',
          previousRevision: '',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(withUnrelatedImg.messages.filter((m) => m.provisional).length, 3);
  assert.notEqual(withUnrelatedImg.messages[0].sourceMessageId, 'req-img-only');

  // Matching image basename lands on turn-1, mixed text+image lands on turn-2 -> both settle cleanly.
  const settled = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-2',
      bytes: 300,
      messages: [
        {
          id: 'disk-img-other',
          turnId: 'turn-0',
          nativeType: 'userImage',
          role: 'user',
          text: 'unrelated-image.png',
          at: '2026-12-25T00:00:02Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'unrelated-image.png',
            imageKey: 'k-other',
            imageSource: 'input',
          },
        },
        {
          id: 'disk-img-target',
          turnId: 'turn-1',
          nativeType: 'userImage',
          role: 'user',
          text: 'pier-1-0-aaaa1111.png',
          at: '2026-12-25T00:00:03Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'pier-1-0-aaaa1111.png',
            imageKey: 'k-target',
            imageSource: 'input',
          },
        },
        {
          id: 'disk-mixed-text',
          turnId: 'turn-2',
          nativeType: 'userMessage',
          role: 'user',
          text: 'check this screenshot',
          at: '2026-12-25T00:00:04Z',
        },
        {
          id: 'disk-mixed-img',
          turnId: 'turn-2',
          nativeType: 'userImage',
          role: 'user',
          text: 'pier-2-0-bbbb2222.png',
          at: '2026-12-25T00:00:04Z',
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'pier-2-0-bbbb2222.png',
            imageKey: 'k-mixed',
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
          startedAt: '2026-12-25T00:00:02Z',
          revision: 'r0',
          previousRevision: '',
        },
        {
          id: 'turn-1',
          start: 1,
          end: 2,
          status: 'completed',
          startedAt: '2026-12-25T00:00:03Z',
          revision: 'r1',
          previousRevision: 'r0',
        },
        {
          id: 'turn-2',
          start: 2,
          end: 4,
          status: 'running',
          startedAt: '2026-12-25T00:00:04Z',
          revision: 'r2',
          previousRevision: 'r1',
        },
      ],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  assert.equal(settled.messages.filter((m) => m.provisional).length, 0);
  assert.notEqual(settled.messages[0].sourceMessageId, 'req-img-only');
  assert.equal(settled.messages[1].sourceMessageId, 'req-img-only');
  assert.equal(settled.messages[2].sourceMessageId, 'req-mixed');
  assert.equal(settled.messages[3].sourceMessageId, 'req-mixed');
});

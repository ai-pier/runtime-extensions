import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { PierError, type NativeChange } from '@ai-pier/core';
import { createAppOverlay } from '../src/app-overlay.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import {
  clearImageAssetIndexCache,
  clearInputBindingCache,
  commitUploadedImageAssets,
  loadSessionInputBindings,
  readSessionImageByKey,
  stageInputBinding,
} from '../src/input-binding/index.ts';
import { createSessionWorkCoalescer, probeFileContentSignature } from '../src/observation/index.ts';
import { readTranscriptSnapshot } from '../src/store.ts';
import { getAgyTranscriptCacheStats } from '../src/transcript-reader.ts';
import { observeAgyFiles, type AgyWatchFactory } from '../src/watch.ts';
import { seedAppDb } from './app-fixture.ts';

class SyntheticWatcher extends EventEmitter {
  closeCount = 0;
  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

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

function modelStep(stepIndex: number, text: string, createdAt: string): string {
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

function makePng(tag: number): Buffer {
  return Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    tag & 0xff,
  ]);
}

test('L1 noise immunity: stat-only, chmod, utimes, identical rewrite, and internal self-reads emit 0 transcript.changed hints', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wave8-l1-noise-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const initialContent =
    [
      userStep(0, 'hello noise test', '2026-12-30T05:00:00Z'),
      modelStep(1, 'steady response', '2026-12-30T05:00:01Z'),
    ].join('\n') + '\n';
  await writeFile(transcriptPath, initialContent);

  const watcher = new SyntheticWatcher();
  const factory = (() => watcher) as unknown as AgyWatchFactory;
  const changes: NativeChange[] = [];

  const observePromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
  });
  watcher.emit('ready');
  const stop = await observePromise;
  t.after(() => stop());

  // 1. Pure duplicate stat notification with no file change.
  watcher.emit('all', 'change', transcriptPath);
  // 2. ctime-only metadata change via chmod.
  await chmod(transcriptPath, 0o644);
  watcher.emit('all', 'change', transcriptPath);
  // 3. mtime-only touch with identical file bytes.
  const future = new Date(Date.now() + 10_000);
  await utimes(transcriptPath, future, future);
  watcher.emit('all', 'change', transcriptPath);
  // 4. Identical-content rewrite (same bytes, new mtime).
  await writeFile(transcriptPath, initialContent);
  watcher.emit('all', 'change', transcriptPath);
  // 5. Internal snapshot read self-triggering check.
  await readTranscriptSnapshot(profile, nativeId);
  watcher.emit('all', 'change', transcriptPath);

  assert.equal(
    changes.length,
    0,
    `Expected 0 hints on no-op stat/chmod/utimes/identical-rewrite/self-read, got ${JSON.stringify(changes)}`,
  );

  // 6. A genuine content append DOES emit immediately on the leading edge.
  await appendFile(transcriptPath, userStep(2, 'real update', '2026-12-30T05:00:10Z') + '\n');
  watcher.emit('all', 'change', transcriptPath);
  assert.deepEqual(changes, [{ nativeId, scope: 'messages' }]);
});

test('L1 675 hints/min burst coalescing: sustained 60s burst collapses to <= 60 messages hints/min per session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await mkdtemp(join(tmpdir(), 'wave8-l1-burst-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const convDir = join(profile, 'conversations');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  const walPath = join(convDir, `${nativeId}.db-wal`);
  await mkdir(logsDir, { recursive: true });
  await mkdir(convDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(transcriptPath, userStep(0, 'burst start', '2026-12-30T06:00:00Z') + '\n');
  await writeFile(walPath, Buffer.from('wal-0'));

  let virtualNow = 1_700_000_000_000;
  const watcher = new SyntheticWatcher();
  const factory = (() => watcher) as unknown as AgyWatchFactory;
  const changes: NativeChange[] = [];

  const observePromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
    now: () => virtualNow,
  });
  watcher.emit('ready');
  const stop = await observePromise;
  t.after(() => stop());

  // Drive exactly 675 file-change hints over 60 virtual seconds (~88.9ms each),
  // mixing real transcript appends, duplicate events, and concurrent .db-wal writes.
  const totalHints = 675;
  const stepMs = 60_000 / totalHints;
  let elapsed = 0;
  for (let i = 0; i < totalHints; i++) {
    const nextElapsed = Math.floor((i + 1) * stepMs);
    const delta = nextElapsed - elapsed;
    if (delta > 0) {
      virtualNow += delta;
      t.mock.timers.tick(delta);
      elapsed = nextElapsed;
    }
    if (i % 3 === 0) {
      await appendFile(
        transcriptPath,
        modelStep(i + 1, `chunk-${i}`, '2026-12-30T06:00:01Z') + '\n',
      );
      watcher.emit('all', 'change', transcriptPath);
    } else if (i % 3 === 1) {
      // Duplicate notification for same transcript revision (filtered as unchanged).
      watcher.emit('all', 'change', transcriptPath);
    } else {
      await appendFile(walPath, Buffer.from(`w${i}`));
      watcher.emit('all', 'change', walPath);
    }
  }
  // Flush final trailing coalesced hint.
  virtualNow += 1_000;
  t.mock.timers.tick(1_000);

  const messageHints = changes.filter((c) => c.scope === 'messages');
  assert.ok(
    messageHints.length <= 60,
    `Expected <= 60 coalesced messages hints/min, got ${messageHints.length}`,
  );
  assert.ok(
    messageHints.length >= 50,
    `Expected steady-state trailing delivery (~55-60 hints/min), got ${messageHints.length}`,
  );
});

test('A4 single-flight mid-read coalescing & presence state-change gating suppress redundant observer reads and session publishes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wave8-a4-observer-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(
    transcriptPath,
    [
      userStep(0, 'observer check', '2026-12-30T07:00:00Z'),
      modelStep(1, 'initial answer', '2026-12-30T07:00:01Z'),
    ].join('\n') + '\n',
  );

  let status = 'CASCADE_RUN_STATUS_IDLE';
  let writerHeld = false;
  let lookupCalls = 0;
  let releaseFirstLookup: (() => void) | undefined;
  const firstLookupEntered = new Promise<void>((resolve) => {
    releaseFirstLookup = resolve;
  });
  let gateFirstLookup = true;
  let unblockLookup: (() => void) | undefined;

  const published: NativeChange[] = [];
  const overlay = createAppOverlay(profile);

  const observer = createAppTurnObserver({
    profile,
    coalesceMessagesMs: 0,
    hasListeners: () => true,
    isClosed: () => false,
    publish: (change) => published.push(change),
    lookupSession: async (id) => {
      lookupCalls += 1;
      if (gateFirstLookup) {
        gateFirstLookup = false;
        releaseFirstLookup?.();
        await new Promise<void>((resolve) => {
          unblockLookup = resolve;
        });
      }
      return {
        nativeId: id,
        title: 'Observer Test',
        cwd: work,
        updatedAt: '2026-12-30T07:00:01Z',
        nativeStatus: status,
        notFullyIdle: status === 'CASCADE_RUN_STATUS_RUNNING',
      };
    },
    checkWriters: async () => (writerHeld ? new Set([nativeId]) : new Set()),
    waitingForSession: async () => [],
    hydrateOverlay: (id) => overlay.hydrateOverlay(id),
    hasActivePendingTurn: (id, running) => overlay.hasActivePendingTurn(id, running),
    applyOverlay: (id, snap, opts) => overlay.applyOverlay(id, snap, opts),
    activityFor: (sess, writers, waiting) => overlay.activityFor(sess, writers, waiting),
  });
  t.after(() => observer.clear());

  // 1. Trigger a reconcile, pause it in-flight, and fire 10 rapid changes mid-read.
  const firstRun = observer.reconcileNow(nativeId);
  await firstLookupEntered;
  for (let i = 0; i < 10; i++) {
    observer.scheduleReconcile(nativeId);
  }
  unblockLookup?.();
  await firstRun;
  // Let any coalesced follow-up settle.
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(
    lookupCalls,
    2,
    `10 mid-flight changes must coalesce into at most 1 follow-up pass (total 2), got ${lookupCalls}`,
  );

  // 2. Presence/session gating: 10 repeated no-op lock notifications publish 0 redundant `session` events!
  published.length = 0;
  for (let i = 0; i < 10; i++) {
    observer.handleObservedFileChange({ nativeId, scope: 'session' });
    await observer.reconcileNow(nativeId);
  }
  assert.equal(
    published.filter((c) => c.scope === 'session').length,
    0,
    'Unchanged session/writer state must emit 0 redundant session notifications',
  );

  // 3. Real state transition (idle -> running) publishes exactly 1 `session` notification, then stays silent again.
  status = 'CASCADE_RUN_STATUS_RUNNING';
  writerHeld = true;
  observer.handleObservedFileChange({ nativeId, scope: 'session' });
  await observer.reconcileNow(nativeId);
  assert.equal(published.filter((c) => c.scope === 'session').length, 1);

  for (let i = 0; i < 5; i++) {
    observer.handleObservedFileChange({ nativeId, scope: 'session' });
    await observer.reconcileNow(nativeId);
  }
  assert.equal(
    published.filter((c) => c.scope === 'session').length,
    1,
    'Subsequent no-op presence touches in running state must emit 0 extra session notifications',
  );

  // 4. Verify CLI `createSessionWorkCoalescer` single-flight collapses 12 concurrent triggers into 2 runs with latest payload.
  const observedPayloads: number[] = [];
  let releaseWorker: (() => void) | undefined;
  const workerEntered = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  let unblockWorker: (() => void) | undefined;
  let holdFirst = true;

  const workCoalescer = createSessionWorkCoalescer<number>({
    merge: (_prev, next) => next,
    run: async (_id, payload) => {
      observedPayloads.push(payload);
      if (holdFirst) {
        holdFirst = false;
        releaseWorker?.();
        await new Promise<void>((resolve) => {
          unblockWorker = resolve;
        });
      }
    },
  });
  const p = workCoalescer.schedule(nativeId, 1);
  await workerEntered;
  for (let n = 2; n <= 12; n++) {
    void workCoalescer.schedule(nativeId, n);
  }
  unblockWorker?.();
  await p;
  assert.deepEqual(observedPayloads, [1, 12]);
});

test('A4 append vs transient 0-byte truncation vs full rewrite: suppresses transient empty, invalidates caches, emits historyRewritten without fake replays', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wave8-a4-rewrite-'));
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
      title: 'Rewrite Safety',
      updatedAt: '2026-12-30 08:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  await writeFile(
    transcriptPath,
    [
      userStep(0, 'turn 0', '2026-12-30T08:00:00Z'),
      modelStep(1, 'reply 0', '2026-12-30T08:00:01Z'),
      userStep(2, 'turn 1', '2026-12-30T08:00:02Z'),
      modelStep(3, 'reply 1', '2026-12-30T08:00:03Z'),
    ].join('\n') + '\n',
  );

  // Populate transcript cache so we can verify rewrite invalidates it.
  await readTranscriptSnapshot(profile, nativeId);
  assert.equal(getAgyTranscriptCacheStats().hasSnapshot(transcriptPath), true);

  const watcher = new SyntheticWatcher();
  const factory = (() => watcher) as unknown as AgyWatchFactory;
  const watchChanges: NativeChange[] = [];

  const observePromise = observeAgyFiles(profile, (change) => watchChanges.push(change), {
    watchFactory: factory,
    coalesceMessagesMs: 0,
  });
  watcher.emit('ready');
  const stop = await observePromise;
  t.after(() => stop());

  // 1. Normal append -> emits messages WITHOUT historyRewritten.
  await appendFile(
    transcriptPath,
    [
      userStep(4, 'turn 2', '2026-12-30T08:00:04Z'),
      modelStep(5, 'reply 2', '2026-12-30T08:00:05Z'),
    ].join('\n') + '\n',
  );
  watcher.emit('all', 'change', transcriptPath);
  assert.deepEqual(watchChanges, [{ nativeId, scope: 'messages' }]);

  // 2. Transient 0-byte truncation mid-rewrite -> MUST emit 0 premature events!
  watchChanges.length = 0;
  await truncate(transcriptPath, 0);
  watcher.emit('all', 'change', transcriptPath);
  assert.equal(
    watchChanges.length,
    0,
    'Transient 0-byte truncation window must not emit empty-file event',
  );

  // 3. Rewritten shorter content lands (or atomic rename replaces inode) -> invalidates caches & emits historyRewritten: true!
  const tempRewrite = join(logsDir, 'transcript_full.jsonl.tmp');
  await writeFile(
    tempRewrite,
    [
      userStep(0, 'compacted summary turn', '2026-12-30T08:01:00Z'),
      modelStep(1, 'compacted reply', '2026-12-30T08:01:01Z'),
    ].join('\n') + '\n',
  );
  await rename(tempRewrite, transcriptPath);
  watcher.emit('all', 'change', transcriptPath);

  assert.deepEqual(watchChanges, [{ nativeId, scope: 'messages', historyRewritten: true }]);
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'Rewrite must invalidate stale transcript snapshot cache',
  );

  // 4. Verify app-turn-observer absorbs historyRewritten without fabricating historical turn.completed replays.
  const published: NativeChange[] = [];
  const overlay = createAppOverlay(profile);
  const observer = createAppTurnObserver({
    profile,
    coalesceMessagesMs: 0,
    hasListeners: () => true,
    isClosed: () => false,
    publish: (change) => published.push(change),
    lookupSession: async (id) => ({
      nativeId: id,
      title: 'Rewrite Safety',
      cwd: work,
      updatedAt: '2026-12-30T08:01:01Z',
      nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: false,
    }),
    checkWriters: async () => new Set(),
    waitingForSession: async () => [],
    hydrateOverlay: (id) => overlay.hydrateOverlay(id),
    hasActivePendingTurn: (id, running) => overlay.hasActivePendingTurn(id, running),
    applyOverlay: (id, snap, opts) => overlay.applyOverlay(id, snap, opts),
    activityFor: (sess, writers, waiting) => overlay.activityFor(sess, writers, waiting),
  });
  t.after(() => observer.clear());

  await observer.seedColdStart([
    {
      nativeId,
      title: 'Rewrite Safety',
      cwd: work,
      updatedAt: '2026-12-30T08:00:05Z',
      nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: false,
    },
  ]);
  observer.handleObservedFileChange({ nativeId, scope: 'messages', historyRewritten: true });
  await observer.reconcileNow(nativeId);

  const forgedReplays = published.filter(
    (change) => change.transition && change.transition.type !== 'turn.started',
  );
  assert.equal(
    forgedReplays.length,
    0,
    `historyRewritten must not fabricate historical terminal turn transitions, got ${JSON.stringify(forgedReplays)}`,
  );

  // Sanity-check probeFileContentSignature directly on unchanged vs append vs rewrite.
  const sig1 = probeFileContentSignature(transcriptPath);
  assert.equal(sig1.exists, true);
  assert.equal(sig1.kind, 'created');
  const sig2 = probeFileContentSignature(transcriptPath, sig1.signature);
  assert.equal(sig2.kind, 'unchanged');
});

test('A4 profile isolation: CLI and App profiles hosting identical nativeId maintain 100% isolated watchers, coalescers, image indexes, and input bindings', async (t) => {
  clearImageAssetIndexCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'wave8-profile-iso-'));
  const cliProfile = join(root, 'cli-profile');
  const appProfile = join(root, 'app-profile');
  const sharedNativeId = randomUUID();

  const cliLogs = join(cliProfile, 'brain', sharedNativeId, '.system_generated', 'logs');
  const appLogs = join(appProfile, 'brain', sharedNativeId, '.system_generated', 'logs');
  const cliUploads = join(cliProfile, 'brain', sharedNativeId, '.user_uploaded');
  const appUploads = join(appProfile, 'brain', sharedNativeId, '.user_uploaded');
  await mkdir(cliLogs, { recursive: true });
  await mkdir(appLogs, { recursive: true });
  await mkdir(cliUploads, { recursive: true });
  await mkdir(appUploads, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const cliTranscript = join(cliLogs, 'transcript_full.jsonl');
  const appTranscript = join(appLogs, 'transcript_full.jsonl');
  await writeFile(cliTranscript, userStep(0, 'cli init', '2026-12-30T09:00:00Z') + '\n');
  await writeFile(appTranscript, userStep(0, 'app init', '2026-12-30T09:00:00Z') + '\n');

  const cliWatcher = new SyntheticWatcher();
  const appWatcher = new SyntheticWatcher();
  const cliChanges: NativeChange[] = [];
  const appChanges: NativeChange[] = [];
  let virtualNow = 1_700_000_000_000;

  const stopCliP = observeAgyFiles(cliProfile, (c) => cliChanges.push(c), {
    watchFactory: (() => cliWatcher) as unknown as AgyWatchFactory,
    coalesceMessagesMs: 1_000,
    now: () => virtualNow,
  });
  const stopAppP = observeAgyFiles(appProfile, (c) => appChanges.push(c), {
    watchFactory: (() => appWatcher) as unknown as AgyWatchFactory,
    coalesceMessagesMs: 1_000,
    now: () => virtualNow,
  });
  cliWatcher.emit('ready');
  appWatcher.emit('ready');
  const [stopCli, stopApp] = await Promise.all([stopCliP, stopAppP]);
  t.after(() => {
    stopCli();
    stopApp();
  });

  // 1. Watcher + coalescer isolation: an event on cliProfile does NOT throttle appProfile for the same nativeId!
  await appendFile(cliTranscript, modelStep(1, 'cli delta', '2026-12-30T09:00:01Z') + '\n');
  cliWatcher.emit('all', 'change', cliTranscript);
  await appendFile(appTranscript, modelStep(1, 'app delta', '2026-12-30T09:00:01Z') + '\n');
  appWatcher.emit('all', 'change', appTranscript);

  assert.equal(cliChanges.length, 1);
  assert.equal(appChanges.length, 1);

  // 2. Image asset index isolation: same filename & bytes in two profiles get distinct profile-scoped assetIds and never cross-read.
  const sharedBytes = makePng(0x44);
  const cliImg = join(cliUploads, 'same.png');
  const appImg = join(appUploads, 'same.png');
  await writeFile(cliImg, sharedBytes);
  await writeFile(appImg, sharedBytes);

  const [cliAsset] = await commitUploadedImageAssets({
    profile: cliProfile,
    nativeId: sharedNativeId,
    uploads: [
      { path: cliImg, name: 'same.png', mediaType: 'image/png', uploadId: 'u1', ordinal: 0 },
    ],
  });
  const [appAsset] = await commitUploadedImageAssets({
    profile: appProfile,
    nativeId: sharedNativeId,
    uploads: [
      { path: appImg, name: 'same.png', mediaType: 'image/png', uploadId: 'u1', ordinal: 0 },
    ],
  });
  assert.ok(cliAsset?.assetId && appAsset?.assetId);
  assert.notEqual(
    cliAsset.assetId,
    appAsset.assetId,
    'AssetIds must be bound to source/profile so two profiles never collide',
  );
  await assert.rejects(
    () =>
      readSessionImageByKey({
        profile: appProfile,
        nativeId: sharedNativeId,
        key: cliAsset.assetId!,
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'image_unavailable' && err.status === 404,
  );

  // 3. InputBinding store isolation: staging a requestId in cliProfile is invisible in appProfile.
  const reqIso = randomUUID();
  await stageInputBinding({
    profile: cliProfile,
    nativeId: sharedNativeId,
    requestId: reqIso,
    pendingTurnId: 'pending-cli',
    baseTurnCount: 1,
    text: 'cli only',
    uploadedImages: [],
    startedAt: '2026-12-30T09:00:05Z',
  });
  assert.equal((await loadSessionInputBindings(cliProfile, sharedNativeId)).length, 1);
  assert.equal((await loadSessionInputBindings(appProfile, sharedNativeId)).length, 0);
});

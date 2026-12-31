import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import type { NativeChange } from '@ai-pier/core';
import { createAppOverlay } from '../src/app-overlay.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import { createForkSnapshotCaches } from '../src/fork-snapshot-cache.ts';
import { createSessionRegistry, type ActiveTurn } from '../src/session.ts';
import type { StoredSession } from '../src/store.ts';
import {
  estimateSnapshotMemoryBytes,
  estimateStringBytes,
  estimateUnknownBytes,
} from '../src/transcript-memory.ts';
import { createAgyWaitReader } from '../src/wait-reader.ts';
import { observeAgyFiles, type AgyWatchFactory } from '../src/watch.ts';

function makeSnapshot(payloadText: string, imageBase64?: string): TranscriptSnapshot {
  const images = new Map();
  if (imageBase64 !== undefined) {
    images.set('img-1', {
      key: 'img-1',
      name: 'screenshot.png',
      mediaType: 'image/png',
      base64: imageBase64,
    });
  }
  return {
    revision: 'rev-1',
    bytes: payloadText.length,
    messages: [
      {
        id: 'turn-0/m-0',
        turnId: 'turn-0',
        sourceMessageId: 'step-0',
        nativeType: 'agentMessage',
        role: 'assistant',
        text: payloadText,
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
    ],
    toolBodies: new Map(),
    images,
  };
}

test('estimateSnapshotMemoryBytes accurately accounts for base64 images, UTF-16 CJK strings, and depth >= 4 payloads', () => {
  // 1. Multi-MiB inline base64 image must NOT be underestimated as 256 bytes.
  const twoMiBBase64 = 'A'.repeat(2 * 1024 * 1024);
  const withImage = makeSnapshot('ok', twoMiBBase64);
  const withoutImage = makeSnapshot('ok');
  const imageDelta =
    estimateSnapshotMemoryBytes(withImage) - estimateSnapshotMemoryBytes(withoutImage);
  assert.ok(
    imageDelta >= 2 * 1024 * 1024,
    `expected image delta >= 2 MiB, got ${imageDelta} bytes`,
  );

  // 2. Chinese UTF-16 string occupies ~2x V8 heap compared to same-length ASCII string.
  const asciiBytes = estimateStringBytes('a'.repeat(10_000));
  const cjkBytes = estimateStringBytes('中'.repeat(10_000));
  assert.ok(asciiBytes >= 10_000 && asciiBytes < 11_000);
  assert.ok(cjkBytes >= 20_000 && cjkBytes < 21_000);
  assert.ok(cjkBytes > asciiBytes * 1.9);

  // 3. Deeply nested tool payload at depth >= 4 (depth 6) must NOT collapse to 64 bytes.
  const deepPayload = {
    l1: { l2: { l3: { l4: { l5: { blob: 'x'.repeat(256 * 1024) } } } } },
  };
  const deepBytes = estimateUnknownBytes(deepPayload);
  assert.ok(deepBytes >= 256 * 1024, `expected deep payload >= 256 KiB, got ${deepBytes} bytes`);

  // 4. Cyclic objects terminate cleanly without throwing.
  const cyclic: Record<string, unknown> = { label: 'cycle' };
  cyclic.self = cyclic;
  assert.ok(estimateUnknownBytes(cyclic) > 0);
});

test('createSessionRegistry prunes stale unloaded managed sessions by TTL and capacity while preserving active/approval entries', async () => {
  let nowMs = 1_000_000;
  const registry = createSessionRegistry({
    managedIdleTtlMs: 5_000,
    maxManagedSessions: 3,
    now: () => nowMs,
  });

  const s1 = registry.getOrCreateManaged({
    nativeId: 'sess-1',
    cwd: '/tmp',
    title: 'One',
    updatedAt: '2026-12-31T00:00:00Z',
  });
  const s2 = registry.getOrCreateManaged({
    nativeId: 'sess-2',
    cwd: '/tmp',
    title: 'Two',
    updatedAt: '2026-12-31T00:00:01Z',
  });
  // Keep s2 busy with an active turn so it must NEVER be evicted.
  s2.activeTurn = { turnId: 'turn-live' } as ActiveTurn;

  const s3 = registry.getOrCreateManaged({
    nativeId: 'sess-3',
    cwd: '/tmp',
    title: 'Three',
    updatedAt: '2026-12-31T00:00:02Z',
  });
  s3.loaded = true;

  // Inserting s4 exceeds maxManagedSessions (3): idle unloaded s1 is evicted, active s2 & loaded s3 survive.
  const s4 = registry.getOrCreateManaged({
    nativeId: 'sess-4',
    cwd: '/tmp',
    title: 'Four',
    updatedAt: '2026-12-31T00:00:03Z',
  });
  assert.equal(registry.managed.has(s1.nativeId), false);
  assert.equal(registry.managed.has(s2.nativeId), true);
  assert.equal(registry.managed.has(s3.nativeId), true);
  assert.equal(registry.managed.has(s4.nativeId), true);

  // Advance clock past TTL; unloading s3 triggers stale prune for s4 while keeping s3 (just unloaded) and active s2.
  nowMs += 6_000;
  await registry.unloadSession(s3);
  assert.equal(registry.managed.has(s4.nativeId), false);
  assert.equal(registry.managed.has(s3.nativeId), true);
  assert.equal(registry.managed.has(s2.nativeId), true);

  // Advance past TTL again; s3 is now stale and evicted, active s2 remains protected.
  nowMs += 6_000;
  registry.pruneStaleManaged();
  assert.equal(registry.managed.has(s3.nativeId), false);
  assert.equal(registry.managed.has(s2.nativeId), true);
  registry.clear();
  assert.equal(registry.managed.size, 0);
});

test('createForkSnapshotCaches enforces maxSize eviction, oversized skip, and TTL expiry for preForkReplays and inheritedPrefixes', async () => {
  const caches = createForkSnapshotCaches({
    maxInheritedPrefixBytes: 32 * 1024,
    maxPreForkReplayBytes: 32 * 1024,
    ttlMs: 40,
  });

  const snapA = makeSnapshot('a'.repeat(14 * 1024));
  const snapB = makeSnapshot('b'.repeat(14 * 1024));
  const snapC = makeSnapshot('c'.repeat(14 * 1024));
  const huge = makeSnapshot('h'.repeat(40 * 1024));

  caches.setInheritedPrefix('p1', snapA);
  caches.setInheritedPrefix('p2', snapB);
  assert.ok(caches.stats().inheritedPrefixBytes <= 32 * 1024);

  // Adding p3 exceeds 32 KiB budget -> evicts oldest (p1).
  caches.setInheritedPrefix('p3', snapC);
  assert.equal(caches.getInheritedPrefix('p1', true), undefined);
  assert.ok(caches.getInheritedPrefix('p3', true));
  assert.ok(caches.stats().inheritedPrefixBytes <= 32 * 1024);

  // Oversized single snapshot is refused and never pinned.
  caches.setInheritedPrefix('p-huge', huge);
  assert.equal(caches.getInheritedPrefix('p-huge', true), undefined);

  // Same budget enforcement for preForkReplays.
  caches.rememberPreForkReplay('/p', 's1', snapA);
  caches.rememberPreForkReplay('/p', 's2', snapB);
  caches.rememberPreForkReplay('/p', 's3', snapC);
  assert.equal(caches.getPreForkReplay('/p', 's1'), undefined);
  assert.ok(caches.getPreForkReplay('/p', 's3'));
  assert.ok(caches.stats().preForkReplayBytes <= 32 * 1024);

  // After TTL expires, cached fork snapshots are released.
  await delay(60);
  assert.equal(caches.getInheritedPrefix('p3'), undefined);
  assert.equal(caches.getPreForkReplay('/p', 's3'), undefined);
});

test('createAgyWaitReader enforces maxBytes eviction and TTL expiry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-wait-bounds-'));
  const profile = join(root, 'antigravity');
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeSession = async (id: string, padChars: number) => {
    const logs = join(profile, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    // Unterminated trailing row + pending raw hint exercises entry byte sizing.
    const row1 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-31T00:00:00.000Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'x'.repeat(padChars) } }],
    });
    const row2 = JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-31T00:00:01.000Z',
      content: `Tool is running as a background task with task id: ${id}/task-1\nTask Description: build`,
    });
    await writeFile(join(logs, 'transcript_full.jsonl'), `${row1}\n${row2}`);
  };

  const idA = randomUUID();
  const idB = randomUUID();
  const idC = randomUUID();
  await writeSession(idA, 3_000);
  await writeSession(idB, 3_000);
  await writeSession(idC, 3_000);

  const reader = createAgyWaitReader({ maxBytes: 9_000, ttlMs: 40 });
  const now = Date.parse('2026-12-31T00:00:02.000Z');
  assert.equal((await reader.readTranscriptWaitItems(profile, idA, now)).length, 1);
  assert.equal((await reader.readTranscriptWaitItems(profile, idB, now)).length, 1);
  assert.equal((await reader.readTranscriptWaitItems(profile, idC, now)).length, 1);
  assert.ok(
    reader.stats().bytes <= 9_000,
    `expected cache bytes <= 9000, got ${reader.stats().bytes}`,
  );
  assert.ok(reader.stats().entries < 3, 'maxBytes budget must evict older entries');

  // After TTL expires, entry is purged on next access/check.
  await delay(60);
  const itemsAfterTtl = await reader.readTranscriptWaitItems(profile, idC, now);
  assert.equal(itemsAfterTtl.length, 1);
});

test('agy-app observer emits 0 session.updated hints across repeated 20s cycles over 181 stationary historical sessions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-20s-volley-'));
  const profile = join(root, 'antigravity');
  const convDir = join(profile, 'conversations');
  await mkdir(convDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sessions = new Map<string, StoredSession>();
  const sessionList: StoredSession[] = [];
  for (let i = 0; i < 181; i++) {
    const id = `hist-${String(i).padStart(4, '0')}`;
    const row: StoredSession = {
      nativeId: id,
      title: `Historical Chat ${i}`,
      cwd: root,
      updatedAt: '2026-12-16T00:24:44.000Z',
      nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: false,
    };
    sessions.set(id, row);
    sessionList.push(row);
  }

  let virtualNow = Date.parse('2026-12-31T07:59:10.000Z');
  let daemonWriterAlive = true;
  const published: NativeChange[] = [];
  const overlay = createAppOverlay(profile);
  const observer = createAppTurnObserver({
    profile,
    now: () => virtualNow,
    coalesceMessagesMs: 0,
    hasListeners: () => true,
    isClosed: () => false,
    publish: (change) => published.push(change),
    lookupSession: async (id) => sessions.get(id),
    checkWriters: async (_profile, ids) => (daemonWriterAlive ? new Set(ids) : new Set()),
    waitingForSession: async () => [],
    hasActivePendingTurn: () => false,
    applyOverlay: (id, snap, opts) => overlay.applyOverlay(id, snap, opts),
    activityFor: (sess, writers, waiting) => overlay.activityFor(sess, writers, waiting),
  });
  t.after(() => observer.clear());

  await observer.seedColdStart(sessionList);

  // Wire observeAgyFiles -> observer.handleObservedFileChange with a synthetic watcher.
  class MockWatcher extends EventEmitter {
    async close(): Promise<void> {}
  }
  const watcher = new MockWatcher();
  const stopP = observeAgyFiles(profile, observer.handleObservedFileChange, {
    watchFactory: (() => watcher) as unknown as AgyWatchFactory,
    coalesceMessagesMs: 0,
    now: () => virtualNow,
  });
  watcher.emit('ready');
  const stopWatch = await stopP;
  t.after(() => stopWatch());

  // Drive 3 consecutive 20s polling cycles (07:59:10, 07:59:30, 07:59:50):
  // - 0-byte .db-wal add/unlink across sample sessions via watch.ts
  // - Direct scope: 'session' fan-out across all 181 stationary historical sessions
  // - Host daemon writerHeld flapping true <-> false between cycles
  for (let cycle = 0; cycle < 3; cycle++) {
    virtualNow += cycle === 0 ? 0 : 20_000;
    daemonWriterAlive = cycle % 2 === 0;

    // 0-byte .db-wal churn through watch.ts must produce 0 events.
    const walPath = join(convDir, `${sessionList[cycle].nativeId}.db-wal`);
    await writeFile(walPath, Buffer.alloc(0));
    watcher.emit('all', 'add', walPath);
    await unlink(walPath);
    watcher.emit('all', 'unlink', walPath);

    // Direct session-scope sweep across all 181 idle historical sessions (including initial cold-start pass).
    for (const row of sessionList) {
      observer.handleObservedFileChange({ nativeId: row.nativeId, scope: 'session' });
    }
    await Promise.all(sessionList.map((row) => observer.reconcileNow(row.nativeId)));
  }

  assert.equal(
    published.filter((c) => c.scope === 'session').length,
    0,
    `Expected 0 session.updated hints across 3x181 stationary 20s cycles, got ${published.length}`,
  );

  // A genuine metadata change on 1 session emits exact 1 session hint, then goes silent again.
  const target = sessionList[42];
  sessions.set(target.nativeId, { ...target, title: 'Renamed Historical Chat 42' });
  observer.handleObservedFileChange({ nativeId: target.nativeId, scope: 'session' });
  await observer.reconcileNow(target.nativeId);
  assert.deepEqual(
    published.filter((c) => c.scope === 'session'),
    [{ nativeId: target.nativeId, scope: 'session' }],
  );

  // Next 20s cycle after rename emits 0 extra session hints.
  virtualNow += 20_000;
  observer.handleObservedFileChange({ nativeId: target.nativeId, scope: 'session' });
  await observer.reconcileNow(target.nativeId);
  assert.equal(published.filter((c) => c.scope === 'session').length, 1);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError, type NativeChange } from '@ai-pier/core';
import {
  createPresenceSnapshotStore,
  invalidatePresence,
  PRESENCE_SNAPSHOT_TTL_MS,
  queryPresenceWriters,
  resetPresenceSnapshotStore,
} from '../src/presence-snapshot.ts';
import { createAgyAdapter, createAgyAppAdapter, type AgyRpc } from '../src/index.ts';
import { observeAgyFiles, type AgyWatchFactory } from '../src/watch.ts';
import { seedSummaryDb } from './cli-fixture.ts';

class SyntheticWatcher extends EventEmitter {
  async close(): Promise<void> {
    return undefined;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('single-ID miss does not poison profile snapshot, followed by held ID probe and cached list', async () => {
  let clock = 1_000;
  let probeCalls = 0;
  const probedBatches: string[][] = [];

  const store = createPresenceSnapshotStore({
    now: () => clock,
    listCandidates: async () => new Set(['locked-1', 'idle-1']),
    probeCandidates: async (_profile, candidates) => {
      probeCalls += 1;
      probedBatches.push([...candidates].sort());
      return new Set(['locked-1']);
    },
  });

  // 1) Request ID not in candidates -> 0 probes, must NOT cache empty snapshot for the profile.
  const miss = await store.query('/tmp/profile-a', ['non-candidate']);
  assert.equal(miss.size, 0);
  assert.equal(probeCalls, 0);

  // 2) Request held ID -> probes full candidate set and caches snapshot.
  const hit = await store.query('/tmp/profile-a', ['locked-1']);
  assert.deepEqual([...hit], ['locked-1']);
  assert.equal(probeCalls, 1);
  assert.deepEqual(probedBatches[0], ['idle-1', 'locked-1']);

  // Mutating returned Set must not pollute cached snapshot.
  hit.clear();

  // 3) List query within TTL -> hits cache, 0 extra probes.
  clock += 500;
  const listRes = await store.query('/tmp/profile-a', ['non-candidate', 'idle-1', 'locked-1']);
  assert.deepEqual([...listRes], ['locked-1']);
  assert.equal(probeCalls, 1);

  // 4) Cache hit does NOT extend TTL: after 1500ms from probe finish, next query refreshes.
  clock += PRESENCE_SNAPSHOT_TTL_MS - 499;
  const refreshed = await store.query('/tmp/profile-a', ['locked-1']);
  assert.deepEqual([...refreshed], ['locked-1']);
  assert.equal(probeCalls, 2);
});

test('in-flight single-flight coalescing, generation invalidation, and identity-checked finally', async () => {
  let clock = 10_000;
  let probeCalls = 0;
  const gate1 = deferred<Set<string>>();
  const gate2 = deferred<Set<string>>();

  const store = createPresenceSnapshotStore({
    now: () => clock,
    listCandidates: async () => new Set(['s1', 's2']),
    probeCandidates: async () => {
      probeCalls += 1;
      return probeCalls === 1 ? gate1.promise : gate2.promise;
    },
  });

  // Concurrent callers coalesce onto probe #1.
  const p1 = store.query('/tmp/profile-sf', ['s1']);
  const p2 = store.query('/tmp/profile-sf', ['s2']);
  const p3 = store.query('/tmp/profile-sf', ['s1', 's2']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probeCalls, 1);

  // Invalidate while probe #1 is still in flight.
  store.invalidate('/tmp/profile-sf');

  // New caller starts probe #2 (new generation).
  const p4 = store.query('/tmp/profile-sf', ['s1', 's2']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probeCalls, 2);

  // Resolve stale probe #1 first: it must NOT backfill snapshot or clear probe #2's inFlight.
  gate1.resolve(new Set(['s1']));
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual([...r1], ['s1']);
  assert.deepEqual([...r2], []);
  assert.deepEqual([...r3], ['s1']);

  // Another caller while probe #2 is still in flight must coalesce onto probe #2 (NOT start #3).
  const p5 = store.query('/tmp/profile-sf', ['s2']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probeCalls, 2);

  gate2.resolve(new Set(['s2']));
  const [r4, r5] = await Promise.all([p4, p5]);
  assert.deepEqual([...r4], ['s2']);
  assert.deepEqual([...r5], ['s2']);

  // Subsequent read sees generation #2's snapshot, not stale #1.
  clock += 100;
  const cached = await store.query('/tmp/profile-sf', ['s1', 's2']);
  assert.deepEqual([...cached], ['s2']);
  assert.equal(probeCalls, 2);
});

test('strict write admission fails closed when probe errors and isolates profiles', async () => {
  const store = createPresenceSnapshotStore({
    listCandidates: async () => new Set(['s1']),
    probeCandidates: async (profile) => {
      if (profile.endsWith('bad')) throw new Error('probe failed');
      return new Set(['s1']);
    },
  });

  // Read path degrades gracefully without caching an empty snapshot.
  const readRes = await store.query('/tmp/profile-bad', ['s1']);
  assert.equal(readRes.size, 0);

  // Strict write path fails closed with PierError.
  await assert.rejects(
    () => store.query('/tmp/profile-bad', ['s1'], { fresh: true, strict: true }),
    (error: unknown) => error instanceof PierError && error.code === 'presence_lock_unavailable',
  );

  // Separate profile is unaffected.
  const goodRes = await store.query('/tmp/profile-good', ['s1']);
  assert.deepEqual([...goodRes], ['s1']);
});

test('releasePresenceProfile cleans up state and aborts in-flight probes on last owner close', async () => {
  let aborted = false;
  const gate = deferred<Set<string>>();
  const store = createPresenceSnapshotStore({
    listCandidates: async () => new Set(['s1']),
    probeCandidates: async (_profile, _candidates, signal) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        gate.reject(new Error('aborted'));
      });
      return gate.promise;
    },
  });

  const release1 = store.acquire('/tmp/profile-ref');
  const release2 = store.acquire('/tmp/profile-ref');
  const pending = store.query('/tmp/profile-ref', ['s1']);
  await new Promise((r) => setTimeout(r, 10));

  // First release keeps profile active.
  release1();
  assert.equal(aborted, false);
  assert.equal(store.hasProfile('/tmp/profile-ref'), true);

  // Last release aborts in-flight probe and removes profile state.
  release2();
  assert.equal(aborted, true);
  assert.equal(store.hasProfile('/tmp/profile-ref'), false);

  const res = await pending;
  assert.equal(res.size, 0);
});

test('watch.ts invalidates presence snapshot even when lock file metadata is unchanged', async (t) => {
  resetPresenceSnapshotStore();
  t.after(() => resetPresenceSnapshotStore());

  const profile = await mkdtemp(join(tmpdir(), 'agy-watch-presence-'));
  const presenceDir = join(profile, 'presence');
  await mkdir(presenceDir, { recursive: true });
  const sid = 'sess-watch-1';
  const lockPath = join(presenceDir, `${sid}.lock`);
  await writeFile(lockPath, '');
  t.after(() => rm(profile, { recursive: true, force: true }));

  const watcher = new SyntheticWatcher();
  const factory = (() => watcher) as unknown as AgyWatchFactory;
  const changes: NativeChange[] = [];

  const watchPromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
  });
  watcher.emit('ready');
  const stop = await watchPromise;
  t.after(() => stop());

  // Repeated change events on identical 0-byte lock file must not be swallowed.
  watcher.emit('all', 'change', lockPath);
  watcher.emit('all', 'change', lockPath);
  watcher.emit('all', 'unlink', lockPath);

  assert.equal(changes.length, 3);
  assert.deepEqual(changes, [
    { nativeId: sid, scope: 'session' },
    { nativeId: sid, scope: 'session' },
    { nativeId: sid, scope: 'session' },
  ]);
});

test('CLI and App adapters share per-profile snapshot and invalidate on local turn lifecycle', async (t) => {
  resetPresenceSnapshotStore();
  t.after(() => resetPresenceSnapshotStore());

  const profile = await mkdtemp(join(tmpdir(), 'agy-shared-snapshot-'));
  const work = join(profile, 'work');
  await mkdir(work, { recursive: true });
  const sid = '11111111-1111-1111-1111-111111111111';
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Shared Session', updatedAt: '2026-12-30T01:00:00Z' },
  ]);
  t.after(() => rm(profile, { recursive: true, force: true }));

  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  let resolvePrompt: ((value: unknown) => void) | undefined;
  const rpc: AgyRpc = {
    async request(method, params = {}) {
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: String(params.sessionId ?? sid) };
      }
      if (method === 'session/prompt') {
        return new Promise((resolve) => {
          resolvePrompt = resolve;
        });
      }
      return {};
    },
    notify() {},
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const cliAdapter = createAgyAdapter({ profile, rpc, watchFiles: false });
  const appAdapter = createAgyAppAdapter({ profile, watchFiles: false });
  t.after(async () => {
    await cliAdapter.close?.();
    await appAdapter.close?.();
  });

  // Warm shared snapshot via both adapters.
  const cliList = await cliAdapter.list();
  const appList = await appAdapter.list();
  assert.equal(cliList.length, 1);
  assert.equal(appList.length, 1);

  // Send a turn -> launchPromptTurn invalidates presence before publishing.
  await cliAdapter.send!(sid, 'hello');
  const during = await queryPresenceWriters(profile, [sid]);
  assert.equal(during.size, 0);

  // Finish turn -> finishPromptTurn invalidates presence cleanly.
  resolvePrompt?.({ stopReason: 'end_turn' });
  await new Promise((r) => setTimeout(r, 20));
  invalidatePresence(profile);
});

test('partial OPEN_ERR/FLOCK_ERR or unknownFailure fails closed on strict write path and is never cached', async () => {
  let probeCalls = 0;
  let mode: 'failed-s1' | 'unknown' | 'clean' = 'failed-s1';
  const store = createPresenceSnapshotStore({
    ttlMs: 1_500,
    listCandidates: async () => new Set(['s1', 's2']),
    probeCandidates: async () => {
      probeCalls += 1;
      if (mode === 'failed-s1') {
        return { held: new Set(['s2']), failedIds: new Set(['s1']), unknownFailure: false };
      }
      if (mode === 'unknown') {
        return { held: new Set(), failedIds: new Set(), unknownFailure: true };
      }
      return { held: new Set(['s1']), failedIds: new Set(), unknownFailure: false };
    },
  });

  // Strict check on failed target s1 MUST reject with 503 presence_lock_unavailable.
  await assert.rejects(
    () => store.query('/tmp/profile-partial', ['s1'], { fresh: true, strict: true }),
    (error: unknown) => error instanceof PierError && error.code === 'presence_lock_unavailable',
  );
  // Strict check on unaffected s2 still succeeds AND did not serve a stale cached incomplete snapshot.
  const s2Held = await store.query('/tmp/profile-partial', ['s2'], { strict: true });
  assert.deepEqual([...s2Held], ['s2']);
  assert.equal(probeCalls, 2, 'incomplete snapshot must NOT be cached');

  // Unknown stderr failure rejects strict check for ANY requested ID and is never cached.
  mode = 'unknown';
  await assert.rejects(
    () => store.query('/tmp/profile-partial', ['s2'], { fresh: true, strict: true }),
    (error: unknown) => error instanceof PierError && error.code === 'presence_lock_unavailable',
  );
  assert.equal(probeCalls, 3);

  // Recovery to clean probe returns true held lock immediately without stale negative caching.
  mode = 'clean';
  const recovered = await store.query('/tmp/profile-partial', ['s1'], { strict: true });
  assert.deepEqual([...recovered], ['s1']);
  assert.equal(probeCalls, 4);
});

import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CodexNativeGroupResolver, extractThreadNativeGroups } from '../src/native-groups.ts';
import { summary, thread as threadSchema, type Thread } from '../src/protocol.ts';
import { reconcileListedThreads } from '../src/threads.ts';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'thr_01',
    cwd: '/workspace/demo-repo',
    updatedAt: 1_760_000_000,
    preview: 'Hello Codex',
    status: { type: 'idle' },
    ...overrides,
  };
}

test('protocol thread schema accepts section, projectId, and legacy threads without them', () => {
  const modern = threadSchema.parse({
    id: 'thr_modern',
    cwd: '/workspace/app',
    updatedAt: 1_760_000_100,
    preview: 'Modern thread',
    status: { type: 'idle' },
    section: { id: 'sec_1', name: 'Release Ops', appearance: { color: 'blue' } },
    projectId: 'proj_1',
  });
  assert.equal(modern.section?.id, 'sec_1');
  assert.equal(modern.section?.name, 'Release Ops');
  assert.equal(modern.projectId, 'proj_1');

  const legacy = threadSchema.parse({
    id: 'thr_legacy',
    cwd: '/workspace/app',
    updatedAt: 1_760_000_100,
    preview: 'Legacy thread',
    status: { type: 'notLoaded' },
  });
  assert.equal(legacy.section, undefined);
  assert.equal(legacy.projectId, undefined);

  const nullish = threadSchema.parse({
    id: 'thr_null',
    cwd: '/workspace/app',
    updatedAt: 1_760_000_100,
    preview: 'Null fields',
    status: { type: 'idle' },
    section: null,
    projectId: null,
  });
  assert.equal(nullish.section, null);
  assert.equal(nullish.projectId, null);
});

test('extractThreadNativeGroups extracts section and project without forging folder groups', () => {
  assert.equal(extractThreadNativeGroups(makeThread()), undefined);

  const both = extractThreadNativeGroups(
    makeThread({
      section: { id: 'sec_a', name: '  Backend Refactor  ' },
      projectId: 'proj_x',
      cwd: '/workspace/backend',
    }),
    (id) => (id === 'proj_x' ? 'Core API' : undefined),
  );
  assert.deepEqual(both, [
    { id: 'section:sec_a', name: 'Backend Refactor', kind: 'section' },
    { id: 'project:proj_x', name: 'Core API', kind: 'project' },
  ]);

  const fallback = extractThreadNativeGroups(
    makeThread({
      section: { id: 'sec_empty', name: '   ' },
      projectId: 'proj_missing',
      cwd: '/workspace/my-service/',
    }),
  );
  assert.deepEqual(fallback, [{ id: 'project:proj_missing', name: 'my-service', kind: 'project' }]);

  const rootFallback = extractThreadNativeGroups(
    makeThread({
      projectId: 'proj_root',
      cwd: '/',
    }),
  );
  assert.equal(rootFallback, undefined);
});

test('CodexNativeGroupResolver runs on-demand IN(...) lookup off main thread with bounded TTL cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-groups-'));
  try {
    const dbPath = join(dir, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        position INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    const ins = db.prepare(
      'INSERT INTO projects (id, name, position, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 1, 1)',
    );
    ins.run('proj_1', 'AI Pier Core', 0);
    ins.run('proj_2', 'Billing Service', 1);

    let clock = 10_000;
    const spawns: Array<Record<string, unknown>> = [];
    const onSpawn = (msg: unknown) => {
      if (
        msg &&
        typeof msg === 'object' &&
        (msg as { stage?: string }).stage === 'native-groups-worker-spawn'
      ) {
        spawns.push(msg as Record<string, unknown>);
      }
    };
    subscribe('ai-pier.codex.observation', onSpawn);
    try {
      const resolver = new CodexNativeGroupResolver(dir, { ttlMs: 5_000, now: () => clock });
      const resolverB = new CodexNativeGroupResolver(dir, { ttlMs: 5_000, now: () => clock });
      const t1 = makeThread({
        id: 'thr_1',
        section: { id: 'sec_1', name: 'Matters Import' },
        projectId: 'proj_1',
        cwd: '/workspace/pier',
      });
      const t2 = makeThread({
        id: 'thr_2',
        projectId: 'proj_2',
        cwd: '/workspace/billing',
      });
      const tPlain = makeThread({ id: 'thr_plain', cwd: '/workspace/plain' });

      // P1-6: Concurrent cold-cache lookups across TWO DISTINCT resolver instances coalesce into a single Worker!
      const concurrentBatches = await Promise.all([
        resolver.resolveBatch([t1, t2, tPlain]),
        resolverB.resolveBatch([t1, t2, tPlain]),
        resolver.resolveBatch([t1, t2, tPlain]),
        resolverB.resolveBatch([t1, t2, tPlain]),
      ]);
      assert.equal(spawns.length, 1);
      const batch = concurrentBatches[0];
      assert.deepEqual(concurrentBatches[1].get('thr_1'), batch.get('thr_1'));
      assert.deepEqual(concurrentBatches[1].get('thr_2'), batch.get('thr_2'));
      assert.deepEqual(batch.get('thr_1'), [
        { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
        { id: 'project:proj_1', name: 'AI Pier Core', kind: 'project' },
      ]);
      assert.deepEqual(batch.get('thr_2'), [
        { id: 'project:proj_2', name: 'Billing Service', kind: 'project' },
      ]);
      assert.equal(batch.get('thr_plain'), undefined);

      // Update DB while cache is warm -> cached value remains until TTL expires.
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('AI Pier Renamed', 'proj_1');
      clock += 1_000;
      assert.deepEqual(await resolver.resolve(t1), batch.get('thr_1'));
      assert.equal(spawns.length, 1);

      // After TTL expires -> picks up updated project name.
      clock += 5_000;
      assert.deepEqual(await resolver.resolve(t1), [
        { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
        { id: 'project:proj_1', name: 'AI Pier Renamed', kind: 'project' },
      ]);
      assert.equal(spawns.length, 2);
      db.close();

      const nativeSession = summary(t1, undefined, await resolver.resolve(t1));
      assert.deepEqual(nativeSession.nativeGroups, [
        { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
        { id: 'project:proj_1', name: 'AI Pier Renamed', kind: 'project' },
      ]);
      const plainSession = summary(makeThread());
      assert.equal('nativeGroups' in plainSession, false);
    } finally {
      unsubscribe('ai-pier.codex.observation', onSpawn);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexNativeGroupResolver rejects symlink escape, handles corrupt/missing DB, and emits diagnostic codes', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'codex-outside-'));
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  const observed: Array<Record<string, unknown>> = [];
  const onMsg = (msg: unknown) => {
    if (msg && typeof msg === 'object') observed.push(msg as Record<string, unknown>);
  };
  subscribe('ai-pier.codex.observation', onMsg);
  try {
    const outsideDbPath = join(outside, 'evil.sqlite');
    const outsideDb = new DatabaseSync(outsideDbPath);
    outsideDb.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
    outsideDb.prepare('INSERT INTO projects VALUES (?, ?)').run('proj_1', 'ESCAPED');
    outsideDb.close();
    symlinkSync(outsideDbPath, join(home, 'state_5.sqlite'));

    const resolver = new CodexNativeGroupResolver(home);
    const groups = await resolver.resolve(
      makeThread({ projectId: 'proj_1', cwd: '/work/safe-repo' }),
    );
    assert.deepEqual(groups, [{ id: 'project:proj_1', name: 'safe-repo', kind: 'project' }]);
    assert.ok(
      observed.some(
        (e) =>
          e.stage === 'native-groups-db' &&
          (e.code === 'symlink_rejected' || e.code === 'path_escape_rejected'),
      ),
    );

    const badHome = mkdtempSync(join(tmpdir(), 'codex-bad-home-'));
    try {
      writeFileSync(join(badHome, 'state_5.sqlite'), 'not a sqlite database');
      const badResolver = new CodexNativeGroupResolver(badHome);
      assert.deepEqual(
        await badResolver.resolve(makeThread({ projectId: 'proj_2', cwd: '/work/fallback-dir' })),
        [{ id: 'project:proj_2', name: 'fallback-dir', kind: 'project' }],
      );
      assert.ok(observed.some((e) => e.stage === 'native-groups-db' && e.code === 'query_failed'));
    } finally {
      rmSync(badHome, { recursive: true, force: true });
    }
  } finally {
    unsubscribe('ai-pier.codex.observation', onMsg);
    rmSync(outside, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('reconcileListedThreads preserves undefined backfill while honoring explicit null and isolating conflicting paths', async () => {
  const withGroups = makeThread({
    id: 'thr_dup',
    path: '/rollouts/a.jsonl',
    updatedAt: 1_760_000_100,
    section: { id: 'sec_9', name: 'Pinned' },
    projectId: 'proj_9',
  });
  const withoutGroupsOtherPath = makeThread({
    id: 'thr_dup',
    path: '/rollouts/b.jsonl',
    updatedAt: 1_760_000_120,
  });

  // Case 1: authoritative omits fields (undefined) and matches same path -> backfill from matched.
  const reconciledMatch = await reconcileListedThreads(
    [withGroups, withoutGroupsOtherPath],
    async () =>
      makeThread({
        id: 'thr_dup',
        path: '/rollouts/a.jsonl',
        updatedAt: 1_760_000_150,
      }),
  );
  assert.equal(reconciledMatch.length, 1);
  assert.deepEqual(reconciledMatch[0].section, { id: 'sec_9', name: 'Pinned' });
  assert.equal(reconciledMatch[0].projectId, 'proj_9');

  // Case 2: authoritative explicitly cleared section/projectId (null) -> MUST stay null!
  const reconciledCleared = await reconcileListedThreads(
    [withGroups, withoutGroupsOtherPath],
    async () =>
      makeThread({
        id: 'thr_dup',
        path: '/rollouts/a.jsonl',
        updatedAt: 1_760_000_200,
        section: null,
        projectId: null,
      }),
  );
  assert.equal(reconciledCleared.length, 1);
  assert.equal(reconciledCleared[0].section, null);
  assert.equal(reconciledCleared[0].projectId, null);

  // Case 3: authoritative has a DIFFERENT path with no matched candidate -> MUST NOT pull groups from stale candidate!
  const reconciledDifferentPath = await reconcileListedThreads(
    [withGroups, withoutGroupsOtherPath],
    async () =>
      makeThread({
        id: 'thr_dup',
        path: '/rollouts/c-new.jsonl',
        updatedAt: 1_760_000_250,
      }),
  );
  assert.equal(reconciledDifferentPath.length, 1);
  assert.equal(reconciledDifferentPath[0].section, undefined);
  assert.equal(reconciledDifferentPath[0].projectId, undefined);

  // Case 4: same-path duplicate where newer candidate explicitly sets section=null -> MUST stay null!
  const olderGrouped = makeThread({
    id: 'thr_same',
    path: '/rollouts/same.jsonl',
    updatedAt: 1_760_000_100,
    section: { id: 'sec_2', name: 'Sprint' },
    projectId: 'proj_2',
  });
  const newerCleared = makeThread({
    id: 'thr_same',
    path: '/rollouts/same.jsonl',
    updatedAt: 1_760_000_200,
    section: null,
    projectId: null,
  });
  const reconciledSamePathCleared = await reconcileListedThreads(
    [olderGrouped, newerCleared],
    async () => undefined,
  );
  assert.equal(reconciledSamePathCleared.length, 1);
  assert.equal(reconciledSamePathCleared[0].section, null);
  assert.equal(reconciledSamePathCleared[0].projectId, null);

  // Case 5 (P2-1): same-path, IDENTICAL updatedAt where later observation explicitly sets null -> later null wins!
  const sameTsGrouped = makeThread({
    id: 'thr_same_ts',
    path: '/rollouts/same-ts.jsonl',
    updatedAt: 1_760_000_300,
    section: { id: 'sec_3', name: 'Old Section' },
    projectId: 'proj_3',
  });
  const sameTsCleared = makeThread({
    id: 'thr_same_ts',
    path: '/rollouts/same-ts.jsonl',
    updatedAt: 1_760_000_300,
    section: null,
    projectId: null,
  });
  const reconciledSameTsCleared = await reconcileListedThreads(
    [sameTsGrouped, sameTsCleared],
    async () => undefined,
  );
  assert.equal(reconciledSameTsCleared.length, 1);
  assert.equal(reconciledSameTsCleared[0].section, null);
  assert.equal(reconciledSameTsCleared[0].projectId, null);

  // Case 6 (P2-1): three same-path snapshots (older grouped < newer null < newest undefined) ->
  // newer explicit `null` MUST block older grouped snapshot from backfilling!
  const snapOlderGrouped = makeThread({
    id: 'thr_three',
    path: '/rollouts/three.jsonl',
    updatedAt: 1_760_000_100,
    section: { id: 'sec_old', name: 'Old Group' },
    projectId: 'proj_old',
  });
  const snapNewerCleared = makeThread({
    id: 'thr_three',
    path: '/rollouts/three.jsonl',
    updatedAt: 1_760_000_200,
    section: null,
    projectId: null,
  });
  const snapNewestOmitted = makeThread({
    id: 'thr_three',
    path: '/rollouts/three.jsonl',
    updatedAt: 1_760_000_300,
  });
  const reconciledThree = await reconcileListedThreads(
    [snapOlderGrouped, snapNewerCleared, snapNewestOmitted],
    async () => undefined,
  );
  assert.equal(reconciledThree.length, 1);
  assert.equal(reconciledThree[0].updatedAt, 1_760_000_300);
  assert.equal(reconciledThree[0].section, null);
  assert.equal(reconciledThree[0].projectId, null);
});

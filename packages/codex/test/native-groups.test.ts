import assert from 'node:assert/strict';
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

  // Blank section name is ignored; project falls back to basename(cwd) when lookup misses.
  const fallback = extractThreadNativeGroups(
    makeThread({
      section: { id: 'sec_empty', name: '   ' },
      projectId: 'proj_missing',
      cwd: '/workspace/my-service/',
    }),
  );
  assert.deepEqual(fallback, [{ id: 'project:proj_missing', name: 'my-service', kind: 'project' }]);

  // Root cwd cannot produce a meaningful project fallback name.
  const rootFallback = extractThreadNativeGroups(
    makeThread({
      projectId: 'proj_root',
      cwd: '/',
    }),
  );
  assert.equal(rootFallback, undefined);
});

test('CodexNativeGroupResolver reads state_5.sqlite projects read-only with TTL cache and safe fallbacks', () => {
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
    db.prepare(
      'INSERT INTO projects (id, name, position, created_at_ms, updated_at_ms) VALUES (?, ?, 0, 1, 1)',
    ).run('proj_1', 'AI Pier Core');

    let clock = 10_000;
    const resolver = new CodexNativeGroupResolver(dir, { ttlMs: 5_000, now: () => clock });
    const t = makeThread({
      section: { id: 'sec_1', name: 'Matters Import' },
      projectId: 'proj_1',
      cwd: '/workspace/pier',
    });

    const first = resolver.resolve(t);
    assert.deepEqual(first, [
      { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
      { id: 'project:proj_1', name: 'AI Pier Core', kind: 'project' },
    ]);

    // Update DB while cache is still warm -> cached value remains until TTL expires.
    db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('AI Pier Renamed', 'proj_1');
    clock += 1_000;
    assert.deepEqual(resolver.resolve(t), first);

    // After TTL expires -> picks up new project name.
    clock += 5_000;
    assert.deepEqual(resolver.resolve(t), [
      { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
      { id: 'project:proj_1', name: 'AI Pier Renamed', kind: 'project' },
    ]);
    db.close();

    // Summary attaches nativeGroups only when present.
    const nativeSession = summary(t, undefined, resolver.resolve(t));
    assert.deepEqual(nativeSession.nativeGroups, [
      { id: 'section:sec_1', name: 'Matters Import', kind: 'section' },
      { id: 'project:proj_1', name: 'AI Pier Renamed', kind: 'project' },
    ]);
    const plainSession = summary(makeThread());
    assert.equal('nativeGroups' in plainSession, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexNativeGroupResolver rejects symlink escape and missing tables without throwing', () => {
  const outside = mkdtempSync(join(tmpdir(), 'codex-outside-'));
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  try {
    const outsideDbPath = join(outside, 'evil.sqlite');
    const outsideDb = new DatabaseSync(outsideDbPath);
    outsideDb.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
    outsideDb.prepare('INSERT INTO projects VALUES (?, ?)').run('proj_1', 'ESCAPED');
    outsideDb.close();
    symlinkSync(outsideDbPath, join(home, 'state_5.sqlite'));

    const resolver = new CodexNativeGroupResolver(home);
    const groups = resolver.resolve(makeThread({ projectId: 'proj_1', cwd: '/work/safe-repo' }));
    // Must NOT read the escaped symlink DB; gracefully falls back to basename(cwd).
    assert.deepEqual(groups, [{ id: 'project:proj_1', name: 'safe-repo', kind: 'project' }]);

    // Corrupted / non-sqlite file degrades gracefully too.
    const badHome = mkdtempSync(join(tmpdir(), 'codex-bad-home-'));
    try {
      writeFileSync(join(badHome, 'state_5.sqlite'), 'not a sqlite database');
      const badResolver = new CodexNativeGroupResolver(badHome);
      assert.deepEqual(
        badResolver.resolve(makeThread({ projectId: 'proj_2', cwd: '/work/fallback-dir' })),
        [{ id: 'project:proj_2', name: 'fallback-dir', kind: 'project' }],
      );
    } finally {
      rmSync(badHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('reconcileListedThreads preserves section and projectId across duplicate and authoritative merges', async () => {
  const withGroups = makeThread({
    id: 'thr_dup',
    path: '/rollouts/a.jsonl',
    updatedAt: 1_760_000_100,
    section: { id: 'sec_9', name: 'Pinned' },
    projectId: 'proj_9',
  });
  const withoutGroupsPathConflict = makeThread({
    id: 'thr_dup',
    path: '/rollouts/b.jsonl',
    updatedAt: 1_760_000_120,
  });

  // Case 1: authoritative thread/read omits section/projectId while list candidate carries them.
  const reconciledConflict = await reconcileListedThreads(
    [withGroups, withoutGroupsPathConflict],
    async () =>
      makeThread({
        id: 'thr_dup',
        path: '/rollouts/a.jsonl',
        updatedAt: 1_760_000_150,
      }),
  );
  assert.equal(reconciledConflict.length, 1);
  assert.deepEqual(reconciledConflict[0].section, { id: 'sec_9', name: 'Pinned' });
  assert.equal(reconciledConflict[0].projectId, 'proj_9');

  // Case 2: same path pagination overlap where newer candidate omits section/projectId.
  const newerSamePath = makeThread({
    id: 'thr_same',
    path: '/rollouts/same.jsonl',
    updatedAt: 1_760_000_200,
  });
  const olderSamePath = makeThread({
    id: 'thr_same',
    path: '/rollouts/same.jsonl',
    updatedAt: 1_760_000_100,
    section: { id: 'sec_2', name: 'Sprint' },
    projectId: 'proj_2',
  });
  const reconciledSamePath = await reconcileListedThreads(
    [olderSamePath, newerSamePath],
    async () => undefined,
  );
  assert.equal(reconciledSamePath.length, 1);
  assert.equal(reconciledSamePath[0].updatedAt, 1_760_000_200);
  assert.deepEqual(reconciledSamePath[0].section, { id: 'sec_2', name: 'Sprint' });
  assert.equal(reconciledSamePath[0].projectId, 'proj_2');
});

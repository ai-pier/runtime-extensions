import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ReplyModels } from '@ai-pier/core';
import {
  createReplyModelReader,
  DEFAULT_MODEL_CATALOG_FRESH_TTL_MS,
  DEFAULT_MODEL_CATALOG_STALE_TTL_MS,
} from '../src/reply-models.ts';

function catalog(modelId: string): ReplyModels {
  return {
    controls: { model: true, effort: true },
    models: [{ id: modelId, name: modelId, efforts: [] }],
  };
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

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

test('default TTL constants match 10m fresh and 60m stale windows', () => {
  assert.equal(DEFAULT_MODEL_CATALOG_FRESH_TTL_MS, 600_000);
  assert.equal(DEFAULT_MODEL_CATALOG_STALE_TTL_MS, 3_600_000);
});

test('fresh cache hits probe once and deduplicate concurrent cold starts', async () => {
  let now = 1_000;
  let probes = 0;
  const gate = deferred<ReplyModels>();
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async () => {
        probes += 1;
        return gate.promise;
      },
    },
  );

  const p1 = reader('/repo/a');
  const p2 = reader('/repo/a');
  assert.equal(probes, 1);

  gate.resolve(catalog('claude-sonnet-4'));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.models[0].id, 'claude-sonnet-4');
  assert.equal(r2.models[0].id, 'claude-sonnet-4');

  // Within 10m fresh window: zero additional probes.
  now += DEFAULT_MODEL_CATALOG_FRESH_TTL_MS - 1;
  const r3 = await reader('/repo/a');
  assert.equal(r3.models[0].id, 'claude-sonnet-4');
  assert.equal(probes, 1);
});

test('stale cache returns immediately and triggers a single deduplicated background refresh', async () => {
  let now = 10_000;
  let probes = 0;
  const second = deferred<ReplyModels>();
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async () => {
        probes += 1;
        if (probes === 1) return catalog('v1');
        return second.promise;
      },
    },
  );

  assert.equal((await reader('/repo/a')).models[0].id, 'v1');
  assert.equal(probes, 1);

  // Move into stale window (10m..60m): instant stale return + deduped background probe.
  now += DEFAULT_MODEL_CATALOG_FRESH_TTL_MS;
  const [stale1, stale2] = await Promise.all([reader('/repo/a'), reader('/repo/a')]);
  assert.equal(stale1.models[0].id, 'v1');
  assert.equal(stale2.models[0].id, 'v1');
  assert.equal(probes, 2);

  // Background refresh completes and refreshes the entry.
  now += 500;
  second.resolve(catalog('v2'));
  await flushMicrotasks();

  const fresh = await reader('/repo/a');
  assert.equal(fresh.models[0].id, 'v2');
  assert.equal(probes, 2);
});

test('failed background refresh preserves stale snapshot and allows retry on next cycle', async () => {
  let now = 20_000;
  let probes = 0;
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async () => {
        probes += 1;
        if (probes === 1) return catalog('v1');
        if (probes === 2) throw new Error('transient discovery failure');
        return catalog('v3');
      },
    },
  );

  assert.equal((await reader('/repo/a')).models[0].id, 'v1');

  // First stale read triggers failing background probe.
  now += DEFAULT_MODEL_CATALOG_FRESH_TTL_MS + 1_000;
  const duringFailure = await reader('/repo/a');
  assert.equal(duringFailure.models[0].id, 'v1');
  await flushMicrotasks();
  assert.equal(probes, 2);

  // Stale snapshot is still preserved and the next read retries background refresh.
  now += 1_000;
  const retryRead = await reader('/repo/a');
  assert.equal(retryRead.models[0].id, 'v1');
  await flushMicrotasks();
  assert.equal(probes, 3);

  const recovered = await reader('/repo/a');
  assert.equal(recovered.models[0].id, 'v3');
  assert.equal(probes, 3);
});

test('cold-start failures are never cached and expired entries block for a fresh probe', async () => {
  let now = 30_000;
  let probes = 0;
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async () => {
        probes += 1;
        if (probes === 1) throw new Error('cold failure');
        if (probes === 2) return catalog('v1');
        return catalog('v2');
      },
    },
  );

  await assert.rejects(() => reader('/repo/a'), /cold failure/);
  assert.equal((await reader('/repo/a')).models[0].id, 'v1');
  assert.equal(probes, 2);

  // Beyond 60m stale TTL: must synchronously wait for fresh probe.
  now += DEFAULT_MODEL_CATALOG_STALE_TTL_MS;
  assert.equal((await reader('/repo/a')).models[0].id, 'v2');
  assert.equal(probes, 3);
});

test('new cwd reuses recent snapshot immediately and warms target cwd in background with dedup', async () => {
  let now = 40_000;
  const calls: string[] = [];
  const cwdBProbe = deferred<ReplyModels>();
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async (cwd) => {
        calls.push(cwd);
        if (cwd === '/repo/a') return catalog('model-from-a');
        return cwdBProbe.promise;
      },
    },
  );

  // Initial cold start waits synchronously for /repo/a.
  assert.equal((await reader('/repo/a')).models[0].id, 'model-from-a');
  assert.deepEqual(calls, ['/repo/a']);

  // Switching to /repo/b immediately returns /repo/a's snapshot while warming /repo/b once.
  now += 5_000;
  const [b1, b2] = await Promise.all([reader('/repo/b'), reader('/repo/b')]);
  assert.equal(b1.models[0].id, 'model-from-a');
  assert.equal(b2.models[0].id, 'model-from-a');
  assert.deepEqual(calls, ['/repo/a', '/repo/b']);

  // Once /repo/b finishes warming, subsequent reads serve /repo/b's own snapshot.
  cwdBProbe.resolve(catalog('model-from-b'));
  await flushMicrotasks();

  assert.equal((await reader('/repo/b')).models[0].id, 'model-from-b');
  assert.deepEqual(calls, ['/repo/a', '/repo/b']);
});

test('new cwd does not reuse snapshots older than stale TTL', async () => {
  let now = 50_000;
  const calls: string[] = [];
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async (cwd) => {
        calls.push(cwd);
        return catalog(`model:${cwd}`);
      },
    },
  );

  assert.equal((await reader('/repo/a')).models[0].id, 'model:/repo/a');

  now += DEFAULT_MODEL_CATALOG_STALE_TTL_MS;
  assert.equal((await reader('/repo/b')).models[0].id, 'model:/repo/b');
  assert.deepEqual(calls, ['/repo/a', '/repo/b']);
});

test('refresh option bypasses fresh cache and cross-cwd reuse without corrupting prior snapshot on failure', async () => {
  let now = 60_000;
  let probes = 0;
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async (cwd) => {
        probes += 1;
        if (cwd === '/repo/a' && probes === 1) return catalog('a-v1');
        if (cwd === '/repo/a' && probes === 2) throw new Error('forced refresh failed');
        if (cwd === '/repo/a') return catalog('a-v2');
        return catalog('b-fresh');
      },
    },
  );

  assert.equal((await reader('/repo/a')).models[0].id, 'a-v1');

  // Forced refresh fails -> propagates error, preserves cached a-v1.
  await assert.rejects(() => reader('/repo/a', { refresh: true }), /forced refresh failed/);
  assert.equal((await reader('/repo/a')).models[0].id, 'a-v1');

  // Forced refresh on fresh entry succeeds -> updates to a-v2.
  assert.equal((await reader('/repo/a', { refresh: true })).models[0].id, 'a-v2');

  // Forced refresh on a new cwd bypasses cross-cwd reuse and waits for /repo/b.
  assert.equal((await reader('/repo/b', { refresh: true })).models[0].id, 'b-fresh');
  assert.equal(probes, 4);
});

test('slow background SWR finishing after an explicit refresh: true never overwrites the fresher catalog', async () => {
  let now = 70_000;
  let probes = 0;
  const slowSwr = deferred<ReplyModels>();
  const fastRefresh = deferred<ReplyModels>();
  const reader = createReplyModelReader(
    'claude',
    {},
    {
      now: () => now,
      discover: async () => {
        probes += 1;
        if (probes === 1) return catalog('v1-initial');
        if (probes === 2) return slowSwr.promise;
        return fastRefresh.promise;
      },
    },
  );

  // Seed initial catalog, then enter stale window to trigger a slow background SWR.
  assert.equal((await reader('/repo/a')).models[0].id, 'v1-initial');
  now += DEFAULT_MODEL_CATALOG_FRESH_TTL_MS;
  assert.equal((await reader('/repo/a')).models[0].id, 'v1-initial');
  assert.equal(probes, 2);

  // Explicit refresh starts after slowSwr and finishes first with fresh data.
  const refreshPromise = reader('/repo/a', { refresh: true });
  assert.equal(probes, 3);
  fastRefresh.resolve(catalog('v3-explicit-refresh'));
  assert.equal((await refreshPromise).models[0].id, 'v3-explicit-refresh');

  // Slow background SWR resolves later with older data -> must NOT overwrite v3-explicit-refresh.
  slowSwr.resolve(catalog('v2-stale-swr'));
  await flushMicrotasks();
  assert.equal((await reader('/repo/a')).models[0].id, 'v3-explicit-refresh');
});

test('--help flag parsing never caches empty output, invalidates on executable (mtimeMs, size) change, and honors refresh: true', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-help-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'fake-claude.mjs');
  const statePath = join(dir, 'help-state.txt');
  const countPath = join(dir, 'help-count.txt');

  const writeCli = async (versionBanner: string) => {
    await writeFile(
      binPath,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const countPath = ${JSON.stringify(countPath)};
if (process.argv.includes('--help')) {
  const n = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) + 1 : 1;
  writeFileSync(countPath, String(n));
  const mode = readFileSync(statePath, 'utf8').trim();
  if (mode === 'empty') {
    process.stdout.write(${JSON.stringify(versionBanner)} + '\\n');
  } else if (mode === 'model-only') {
    process.stdout.write(${JSON.stringify(versionBanner)} + '\\n  --model <model>  Model name\\n');
  } else {
    process.stdout.write(${JSON.stringify(versionBanner)} + '\\n  --model <model>  Model name\\n  --effort <level>  Effort\\n');
  }
  process.exit(0);
}
// Non---help invocation (SDK control handshake) exits quickly with error so we only verify --help cache behavior.
process.exit(1);
`,
      { mode: 0o755 },
    );
  };

  await writeCli('v1');
  const reader = createReplyModelReader(binPath, { PATH: process.env.PATH ?? '' });

  // 1. Truncated/empty --help output returns empty controls and is NOT persisted in cache.
  await writeFile(statePath, 'empty');
  const first = await reader(dir);
  assert.deepEqual(first, { controls: { model: false, effort: false }, models: [] });
  assert.equal(Number(await readFile(countPath, 'utf8')), 1);

  // Immediately re-reading after --help recovers (same mtime/size!) re-runs --help instead of sticking on empty.
  await writeFile(statePath, 'model-only');
  await assert.rejects(() => reader(dir), { code: 'model_catalog_unavailable' });
  assert.equal(Number(await readFile(countPath, 'utf8')), 2);

  // 2. Non-empty --help result IS cached for the same executable (mtimeMs, size).
  await assert.rejects(() => reader(dir), { code: 'model_catalog_unavailable' });
  assert.equal(Number(await readFile(countPath, 'utf8')), 2);

  // 3. Explicit refresh: true bypasses the --help cache and re-runs --help.
  await assert.rejects(() => reader(dir, { refresh: true }), { code: 'model_catalog_unavailable' });
  assert.equal(Number(await readFile(countPath, 'utf8')), 3);

  // 4. In-place binary upgrade changes (mtimeMs, size) -> invalidates --help cache automatically without refresh: true.
  await writeFile(statePath, 'model-and-effort');
  await writeCli('v2-upgraded-with-different-file-size');
  const future = new Date(Date.now() + 5_000);
  await utimes(binPath, future, future);
  await assert.rejects(() => reader(dir), { code: 'model_catalog_unavailable' });
  assert.equal(Number(await readFile(countPath, 'utf8')), 4);
});

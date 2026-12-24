import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import {
  createCodexModelCache,
  DEFAULT_CODEX_MODEL_FRESH_TTL_MS,
  DEFAULT_CODEX_MODEL_STALE_TTL_MS,
  fetchCodexModelCatalog,
} from '../src/model-cache.ts';

function nativeEntry(model: string, opts: { hidden?: boolean; image?: boolean } = {}) {
  return {
    model,
    displayName: model.toUpperCase(),
    hidden: opts.hidden ?? false,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast' },
      { reasoningEffort: 'high', description: 'Deep' },
    ],
    inputModalities: opts.image === false ? ['text'] : ['text', 'image'],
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

function makeModelRpc(
  handler: (params: Record<string, unknown> | undefined) => Promise<unknown> | unknown,
): CodexRpc {
  return {
    async request(method, params) {
      assert.equal(method, 'model/list');
      return handler(params as Record<string, unknown> | undefined);
    },
  };
}

test('Codex default TTL constants match 10m fresh and 60m stale windows', () => {
  assert.equal(DEFAULT_CODEX_MODEL_FRESH_TTL_MS, 600_000);
  assert.equal(DEFAULT_CODEX_MODEL_STALE_TTL_MS, 3_600_000);
});

test('fetchCodexModelCatalog paginates, filters hidden entries, deduplicates, and preserves image support', async () => {
  const cursors: Array<unknown> = [];
  const rpc = makeModelRpc((params) => {
    cursors.push(params?.cursor ?? null);
    if (!params?.cursor) {
      return {
        data: [nativeEntry('gpt-5.4'), nativeEntry('hidden-model', { hidden: true })],
        nextCursor: 'page-2',
      };
    }
    return {
      data: [nativeEntry('gpt-5.4'), nativeEntry('text-only', { image: false })],
      nextCursor: null,
    };
  });

  const catalog = await fetchCodexModelCatalog(rpc);
  assert.deepEqual(cursors, [null, 'page-2']);
  assert.deepEqual(
    catalog.models.map((m) => ({ id: m.id, acceptsImages: m.acceptsImages })),
    [
      { id: 'gpt-5.4', acceptsImages: true },
      { id: 'text-only', acceptsImages: false },
    ],
  );
});

test('Codex model cache serves fresh hits, revalidates stale hits with dedup, and preserves stale catalog on failure', async () => {
  let now = 1_000;
  let calls = 0;
  const secondRefresh = deferred<{ data: unknown[]; nextCursor: null }>();
  const rpc = makeModelRpc(() => {
    calls += 1;
    if (calls === 1) return { data: [nativeEntry('gpt-5.4')], nextCursor: null };
    if (calls === 2) return Promise.reject(new Error('rpc transient error'));
    return secondRefresh.promise;
  });

  const cache = createCodexModelCache({ now: () => now });

  // Cold start + fresh hits only call model/list once.
  const first = await cache.read(rpc);
  assert.equal(first.models[0].id, 'gpt-5.4');
  now += DEFAULT_CODEX_MODEL_FRESH_TTL_MS - 1;
  assert.equal((await cache.read(rpc)).models[0].id, 'gpt-5.4');
  assert.equal(calls, 1);

  // Stale hit triggers background refresh; failure preserves stale snapshot.
  now += 1;
  assert.equal((await cache.read(rpc)).models[0].id, 'gpt-5.4');
  await flushMicrotasks();
  assert.equal(calls, 2);

  // Next stale reads deduplicate retry in background.
  const [s1, s2] = await Promise.all([cache.read(rpc), cache.read(rpc)]);
  assert.equal(s1.models[0].id, 'gpt-5.4');
  assert.equal(s2.models[0].id, 'gpt-5.4');
  assert.equal(calls, 3);

  secondRefresh.resolve({ data: [nativeEntry('gpt-5.5')], nextCursor: null });
  await flushMicrotasks();
  assert.equal((await cache.read(rpc)).models[0].id, 'gpt-5.5');
  assert.equal(calls, 3);
});

test('Codex model cache isolates entries by RPC instance and providerId, and supports refresh and stale expiry', async () => {
  let now = 10_000;
  let callsA = 0;
  let callsB = 0;
  const rpcA = makeModelRpc(() => {
    callsA += 1;
    return { data: [nativeEntry(`rpcA-v${callsA}`)], nextCursor: null };
  });
  const rpcB = makeModelRpc(() => {
    callsB += 1;
    return { data: [nativeEntry(`rpcB-v${callsB}`)], nextCursor: null };
  });

  const cache = createCodexModelCache({ now: () => now });
  assert.equal((await cache.read(rpcA)).models[0].id, 'rpcA-v1');
  assert.equal((await cache.read(rpcB)).models[0].id, 'rpcB-v1');
  assert.equal((await cache.read(rpcA, { providerId: 'proxy-1' })).models[0].id, 'rpcA-v2');
  assert.equal(callsA, 2);
  assert.equal(callsB, 1);

  // Explicit refresh bypasses fresh cache for the targeted slot only.
  assert.equal((await cache.read(rpcA, { refresh: true })).models[0].id, 'rpcA-v3');
  assert.equal((await cache.read(rpcB)).models[0].id, 'rpcB-v1');

  // Past 60m stale TTL: synchronous reload.
  now += DEFAULT_CODEX_MODEL_STALE_TTL_MS;
  assert.equal((await cache.read(rpcB)).models[0].id, 'rpcB-v2');
  assert.equal(callsB, 2);
});

test('Codex adapter caches model/list while keeping per-session current model and effort strictly isolated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-model-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const threads = new Map<string, { id: string; model?: string; reasoningEffort?: string }>([
    ['thread-a', { id: 'thread-a', model: 'gpt-5.4', reasoningEffort: 'high' }],
    ['thread-b', { id: 'thread-b', model: 'o4-mini', reasoningEffort: 'low' }],
    ['thread-c', { id: 'thread-c' }],
  ]);

  let modelListCalls = 0;
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'model/list') {
        modelListCalls += 1;
        return {
          data: [nativeEntry('gpt-5.4'), nativeEntry('o4-mini')],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') {
        return { data: [...threads.keys()], nextCursor: null };
      }
      if (method === 'thread/read') {
        const id = String((params as { threadId: string }).threadId);
        const state = threads.get(id)!;
        return {
          thread: {
            id: state.id,
            cwd: dir,
            preview: state.id,
            createdAt: 1,
            updatedAt: 2,
            status: { type: 'idle' },
            ...(state.model && { model: state.model }),
            ...(state.reasoningEffort && { reasoningEffort: state.reasoningEffort }),
            turns: [],
          },
        };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  const adapter = createCodexAdapter({
    home: dir,
    rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  const createCatalog = await adapter.createModels!(dir);
  assert.equal(createCatalog.current, undefined);
  assert.equal(modelListCalls, 1);

  const aCatalog = await adapter.replyModels!('thread-a');
  assert.deepEqual(aCatalog.current, { model: 'gpt-5.4', effort: 'high' });

  const bCatalog = await adapter.replyModels!('thread-b');
  assert.deepEqual(bCatalog.current, { model: 'o4-mini', effort: 'low' });

  const cCatalog = await adapter.replyModels!('thread-c');
  assert.equal(cCatalog.current, undefined);

  // Real-time update to thread-a is reflected immediately without re-fetching model/list.
  threads.set('thread-a', { id: 'thread-a', model: 'o4-mini', reasoningEffort: 'low' });
  const aUpdated = await adapter.replyModels!('thread-a');
  assert.deepEqual(aUpdated.current, { model: 'o4-mini', effort: 'low' });

  // All 5 calls shared a single model/list RPC.
  assert.equal(modelListCalls, 1);
});

test('Codex model cache never persists empty model lists and preserves prior non-empty snapshots', async () => {
  let now = 5_000;
  let calls = 0;
  const rpc = makeModelRpc(() => {
    calls += 1;
    if (calls === 1) return { data: [], nextCursor: null };
    if (calls === 2) return { data: [nativeEntry('gpt-5.4')], nextCursor: null };
    return { data: [], nextCursor: null };
  });

  const cache = createCodexModelCache({ now: () => now });

  // 1. Cold empty list is returned but NOT cached for 10m; immediate retry re-queries and heals.
  const empty = await cache.read(rpc);
  assert.deepEqual(empty.models, []);
  assert.equal(calls, 1);

  const recovered = await cache.read(rpc);
  assert.equal(recovered.models[0]?.id, 'gpt-5.4');
  assert.equal(calls, 2);

  // 2. Refresh returning an empty list does not overwrite a previously valid non-empty snapshot.
  const emptyRefresh = await cache.read(rpc, { refresh: true });
  assert.deepEqual(emptyRefresh.models, []);
  assert.equal(calls, 3);
  assert.equal((await cache.read(rpc)).models[0]?.id, 'gpt-5.4');
  assert.equal(calls, 3);
});

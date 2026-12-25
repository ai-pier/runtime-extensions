import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ReplyModels } from '@ai-pier/core';
import { createAgyAdapter, createAgyAppAdapter } from '../src/index.ts';
import {
  createAgyModelCache,
  DEFAULT_AGY_MODEL_FRESH_TTL_MS,
  DEFAULT_AGY_MODEL_STALE_TTL_MS,
} from '../src/model-cache.ts';
import { mockRpc } from './mock-rpc.ts';

function catalog(modelId: string, current?: ReplyModels['current']): ReplyModels {
  return {
    controls: { model: true, effort: true },
    ...(current && { current }),
    models: [{ id: modelId, name: modelId, efforts: [], acceptsImages: true }],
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

test('Agy default TTL constants match 10m fresh and 60m stale windows', () => {
  assert.equal(DEFAULT_AGY_MODEL_FRESH_TTL_MS, 600_000);
  assert.equal(DEFAULT_AGY_MODEL_STALE_TTL_MS, 3_600_000);
});

test('Agy model cache serves fresh hits, deduplicates cold calls, and revalidates in background on stale hits', async () => {
  let now = 5_000;
  let loads = 0;
  const first = deferred<ReplyModels>();
  const second = deferred<ReplyModels>();
  const cache = createAgyModelCache({
    now: () => now,
    load: async () => {
      loads += 1;
      return loads === 1 ? first.promise : second.promise;
    },
  });

  // Concurrent cold start shares one load.
  const [p1, p2] = [cache.read(), cache.read()];
  assert.equal(loads, 1);
  first.resolve(catalog('gemini-v1', { model: 'gemini-v1', permissionMode: 'plan' }));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.models[0].id, 'gemini-v1');
  assert.equal(r2.models[0].id, 'gemini-v1');
  // Cached base strips session-specific current.
  assert.equal(r1.current, undefined);

  // Within fresh window (10m): zero reloads.
  now += DEFAULT_AGY_MODEL_FRESH_TTL_MS - 1;
  assert.equal((await cache.read()).models[0].id, 'gemini-v1');
  assert.equal(loads, 1);

  // In stale window (10m..60m): instant stale response + single deduped background reload.
  now += 1;
  const [s1, s2] = await Promise.all([cache.read(), cache.read()]);
  assert.equal(s1.models[0].id, 'gemini-v1');
  assert.equal(s2.models[0].id, 'gemini-v1');
  assert.equal(loads, 2);

  second.resolve(catalog('gemini-v2'));
  await flushMicrotasks();
  assert.equal((await cache.read()).models[0].id, 'gemini-v2');
  assert.equal(loads, 2);
});

test('Agy model cache preserves stale snapshot on background refresh failure and retries on next read', async () => {
  let now = 10_000;
  let loads = 0;
  const refreshErrors: unknown[] = [];
  const cache = createAgyModelCache({
    now: () => now,
    onRefreshError: (error) => refreshErrors.push(error),
    load: async () => {
      loads += 1;
      if (loads === 1) return catalog('gemini-v1');
      if (loads === 2) throw new Error('cli timeout');
      return catalog('gemini-v3');
    },
  });

  assert.equal((await cache.read()).models[0].id, 'gemini-v1');

  now += DEFAULT_AGY_MODEL_FRESH_TTL_MS;
  assert.equal((await cache.read()).models[0].id, 'gemini-v1');
  await flushMicrotasks();
  assert.equal(loads, 2);
  assert.equal(refreshErrors.length, 1);

  // Next stale read retries background refresh and succeeds.
  assert.equal((await cache.read()).models[0].id, 'gemini-v1');
  await flushMicrotasks();
  assert.equal(loads, 3);
  assert.equal((await cache.read()).models[0].id, 'gemini-v3');
});

test('Agy model cache supports refresh bypass, expired synchronous reload, seed isolation, and ignores empty catalogs', async () => {
  let now = 20_000;
  let loads = 0;
  const cache = createAgyModelCache({
    now: () => now,
    load: async () => {
      loads += 1;
      if (loads === 1) return { controls: { model: true, effort: true }, models: [] };
      if (loads === 2) return catalog('gemini-v2');
      return catalog('gemini-v3');
    },
  });

  // Seed strips session current so it cannot leak to other sessions.
  cache.seed(catalog('seeded-model', { model: 'seeded-model', permissionMode: 'plan' }));
  assert.equal(cache.peek()?.current, undefined);
  assert.equal((await cache.read()).models[0].id, 'seeded-model');
  assert.equal(loads, 0);

  // Forced refresh returning empty list does not overwrite the non-empty cached catalog.
  const empty = await cache.read({ refresh: true });
  assert.equal(empty.models.length, 0);
  assert.equal(cache.peek()?.models[0].id, 'seeded-model');

  // Forced refresh with real models replaces cache.
  assert.equal((await cache.read({ refresh: true })).models[0].id, 'gemini-v2');
  assert.equal(loads, 2);

  // Past stale TTL: blocks synchronously for fresh catalog.
  now += DEFAULT_AGY_MODEL_STALE_TTL_MS;
  assert.equal((await cache.read()).models[0].id, 'gemini-v3');
  assert.equal(loads, 3);
});

test('createAgyAdapter and createAgyAppAdapter reuse cached CLI model discovery across repeated calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-model-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const countFile = join(dir, 'count.txt');
  const stubCli = join(dir, 'fake-agy');
  await writeFile(
    stubCli,
    `#!/bin/sh
printf '1\\n' >> "${countFile}"
printf 'gemini-4-neon-high  Gemini 4 Neon (High)\\n'
`,
  );
  await chmod(stubCli, 0o755);

  const cliAdapter = createAgyAdapter({
    profile: join(dir, 'cli-profile'),
    executable: stubCli,
    watchFiles: false,
  });
  t.after(() => cliAdapter.close?.());

  const first = await cliAdapter.createModels!(dir);
  const second = await cliAdapter.createModels!(dir);
  assert.equal(first.models[0].id, 'gemini-4-neon');
  assert.equal(second.models[0].id, 'gemini-4-neon');
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);

  const appAdapter = createAgyAppAdapter({
    profile: join(dir, 'app-profile'),
    executable: stubCli,
    watchFiles: false,
    allowCreate: true,
    bridge: {
      health: async () => ({
        ok: true,
        protocolVersion: 1,
        sidecarId: 'test',
        canSend: true,
        canCreate: true,
        projectCwd: dir,
      }),
      send: async () => ({ conversationId: 'conv-1' }),
      create: async () => ({ conversationId: 'conv-1' }),
    },
  });
  t.after(() => appAdapter.close?.());

  const appFirst = await appAdapter.createModels!(dir);
  const appSecond = await appAdapter.createModels!(dir);
  assert.ok(appFirst.models.some((m) => m.id === 'gemini-4-neon'));
  assert.ok(appSecond.models.some((m) => m.id === 'pro'));
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 2);
});

test('configOptions-only ACP responses and updates do not poison cached model efforts or aliases', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-cache-poison-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stubCli = join(dir, 'fake-agy');
  await writeFile(
    stubCli,
    `#!/bin/sh
printf 'gemini-4-neon-low     Gemini Neon (Low)\\n'
printf 'gemini-4-neon-high    Gemini Neon (High)\\n'
printf 'gemini-4-neon-xhigh   Gemini Neon (XHigh)\\n'
printf 'gemini-helium-medium  Gemini Helium (Medium)\\n'
printf 'gemini-helium-high    Gemini Helium (High)\\n'
`,
  );
  await chmod(stubCli, 0o755);

  const partialConfigOptions = (currentModel: string, currentEffort: string) => [
    {
      id: 'model',
      currentValue: currentModel,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini Neon' },
        { value: 'gemini-helium', name: 'Gemini Helium' },
      ],
    },
    {
      id: 'thought_level',
      currentValue: currentEffort,
      options:
        currentModel === 'gemini-helium'
          ? [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]
          : [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'XHigh' },
            ],
    },
  ];

  const { rpc, emit } = mockRpc((method, params) => {
    if (method === 'session/new') {
      return {
        sessionId: randomUUID(),
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
            { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
            { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
          ],
        },
        modes: { currentModeId: 'default', availableModes: [] },
        configOptions: partialConfigOptions('gemini-4-neon', 'high'),
      };
    }
    if (method === 'session/set_config_option') {
      if (params.configId === 'model' && params.value === 'gemini-helium') {
        return { configOptions: partialConfigOptions('gemini-helium', 'high') };
      }
      return { configOptions: partialConfigOptions('gemini-helium', String(params.value)) };
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    if (method === 'session/list') return { sessions: [] };
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    executable: stubCli,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // Switch model via session/set_config_option returning configOptions without availableModels.
  const first = await adapter.create!(work, 'Start on helium', [], {
    model: 'gemini-helium',
    effort: 'medium',
  });

  // Also emit a live config_option_update notification without availableModels.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: first.nativeId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: partialConfigOptions('gemini-helium', 'high'),
      },
    },
  });

  // Session-local currentSettings still tracks the config_option_update, while the
  // shared model cache keeps full efforts and aliases for non-current model `gemini-4-neon`.
  const replyCatalog = await adapter.replyModels!(first.nativeId);
  assert.equal(replyCatalog.current?.model, 'gemini-helium');
  assert.equal(replyCatalog.current?.effort, 'high');

  const catalog = await adapter.createModels!(work);
  const neon = catalog.models.find((m) => m.id === 'gemini-4-neon');
  assert.deepEqual(
    neon?.efforts.map((e) => e.id),
    ['low', 'high', 'xhigh'],
  );
  assert.ok(neon?.aliases?.includes('gemini-4-neon-xhigh'));

  // Subsequent create on `gemini-4-neon` with `xhigh` must succeed rather than throwing 409.
  await adapter.create!(work, 'Use neon xhigh', [], {
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
});

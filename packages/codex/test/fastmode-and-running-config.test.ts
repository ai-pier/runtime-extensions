import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { synthesizeHybridCodexCatalog } from '../src/model-catalog.ts';
import type {
  ReplyModelWithServiceTiers,
  ReplySettingsWithServiceTier,
} from '../src/service-tier.ts';

type Params = Record<string, unknown>;

test('Codex keeps canConfigureReply and replyModels available during active turn while preserving steer protection', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-running-config-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const steerCalls: Params[] = [];
  const turnStartCalls: Params[] = [];
  let running = true;
  let activeServiceTier: string | null = 'priority';
  const observers = new Set<(frame: unknown) => void>();

  const rpc: CodexRpc = {
    observe(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    async request(method, params) {
      const p = (params ?? {}) as Params;
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.3-astra',
              displayName: 'GPT-6.3-Astra',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Low' },
                { reasoningEffort: 'high', description: 'High' },
              ],
              defaultReasoningEffort: 'low',
              serviceTiers: [
                { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
              ],
              defaultServiceTier: null,
              inputModalities: ['text', 'image'],
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') return { data: ['active-1'] };
      if (method === 'thread/queue/list') return { queuedSubmissions: [] };
      if (method === 'thread/turns/list') {
        return {
          data: [
            {
              id: 'turn-1',
              status: running ? 'inProgress' : 'completed',
              items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
              itemsView: 'full',
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'active-1',
            cwd: home,
            preview: 'running',
            updatedAt: 20,
            status: { type: running ? 'active' : 'idle' },
            historyMode: 'legacy',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'low',
            serviceTier: activeServiceTier,
            turns: [
              {
                id: 'turn-1',
                status: running ? 'inProgress' : 'completed',
                items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
              },
            ],
          },
        };
      }
      if (method === 'turn/steer') {
        steerCalls.push(p);
        return { turnId: 'turn-1' };
      }
      if (method === 'turn/start') {
        turnStartCalls.push(p);
        if (typeof p.serviceTier === 'string') activeServiceTier = p.serviceTier;
        return { turn: { id: 'turn-2' } };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };

  const adapter = createCodexAdapter({ home, rpc });
  t.after(() => adapter.close?.());

  const activeDetail = await adapter.read('active-1');
  assert.equal(activeDetail.access.mode, 'reply');
  assert.equal(activeDetail.canConfigureReply, true);
  assert.equal(activeDetail.steerableTurnId, 'turn-1');
  assert.equal(
    (activeDetail.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    'priority',
  );

  const catalog = await adapter.replyModels!('active-1');
  const model = catalog.models[0] as ReplyModelWithServiceTiers;
  assert.equal(model.serviceTiers?.[0]?.id, 'priority');
  assert.equal(
    (catalog.current as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    'priority',
  );

  await assert.rejects(
    adapter.send('active-1', 'change tier mid-turn', [], {
      serviceTier: 'default',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_unavailable', status: 409 },
  );
  assert.equal(steerCalls.length, 0);

  running = false;
  await adapter.send('active-1', 'next turn standard speed', [], {
    model: 'gpt-6.3-astra',
    effort: 'high',
    serviceTier: 'default',
  } as ReplySettingsWithServiceTier);
  assert.equal(turnStartCalls.length, 1);
  assert.equal(turnStartCalls[0]?.effort, 'high');
  assert.equal(turnStartCalls[0]?.serviceTier, 'default');
  const after = await adapter.read('active-1');
  assert.equal(
    (after.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    'default',
  );

  // Explicit null from authoritative thread/read clears stale in-memory serviceTier
  activeServiceTier = null;
  const afterReset = await adapter.read('active-1');
  assert.equal(
    (afterReset.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    undefined,
  );
});

test('Codex native Fast Mode validates fail-closed and propagates serviceTier across create, resume, fork, and rollout persistence', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-fastmode-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const requests: Array<{ method: string; params: Params }> = [];
  const observers = new Set<(frame: unknown) => void>();
  const rolloutDir = join(home, 'sessions', '2026', '12', '29');
  await mkdir(rolloutDir, { recursive: true });
  const rolloutPath = join(rolloutDir, 'rollout-cold-1.jsonl');
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'cold-1', cwd: home, model_provider: 'openai' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: {
          approval_policy: 'on-request',
          service_tier: 'priority',
        },
      }),
    ].join('\n') + '\n',
  );

  const threads = new Map<
    string,
    {
      id: string;
      loaded: boolean;
      model: string;
      effort?: string;
      serviceTier?: string | null;
      path?: string;
    }
  >([
    [
      'cold-1',
      {
        id: 'cold-1',
        loaded: false,
        model: 'gpt-6.3-astra',
        effort: 'low',
        path: rolloutPath,
      },
    ],
  ]);

  const rpc: CodexRpc = {
    observe(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    async request(method, params) {
      const p = (params ?? {}) as Params;
      requests.push({ method, params: p });
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.3-astra',
              displayName: 'GPT-6.3-Astra',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Low' },
                { reasoningEffort: 'high', description: 'High' },
              ],
              defaultReasoningEffort: 'low',
              serviceTiers: [
                { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
              ],
              defaultServiceTier: 'priority',
              inputModalities: ['text', 'image'],
            },
            {
              model: 'gpt-plain',
              displayName: 'GPT Plain',
              supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
              defaultReasoningEffort: 'medium',
              serviceTiers: [],
              additionalSpeedTiers: ['fast'],
              inputModalities: ['text'],
            },
            {
              model: 'gpt-legacy-speed',
              displayName: 'GPT Legacy Speed',
              supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
              defaultReasoningEffort: 'medium',
              additionalSpeedTiers: ['fast'],
              inputModalities: ['text'],
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') {
        return { data: [...threads.values()].filter((x) => x.loaded).map((x) => x.id) };
      }
      if (method === 'thread/start') {
        threads.set('created-1', {
          id: 'created-1',
          loaded: true,
          model: String(p.model ?? 'gpt-6.3-astra'),
          effort: (p.config as Params | undefined)?.model_reasoning_effort as string | undefined,
          serviceTier: (p.serviceTier as string | null | undefined) ?? null,
        });
        return {
          thread: {
            id: 'created-1',
            cwd: home,
            preview: 'created',
            updatedAt: 10,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: String(p.model ?? 'gpt-6.3-astra'),
          },
          serviceTier: (p.serviceTier as string | null | undefined) ?? null,
        };
      }
      if (method === 'thread/resume') {
        const entry = threads.get(String(p.threadId))!;
        entry.loaded = true;
        if (typeof p.serviceTier === 'string') entry.serviceTier = p.serviceTier;
        return {
          thread: {
            id: entry.id,
            cwd: home,
            path: entry.path,
            preview: 'resumed',
            updatedAt: 15,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: entry.model,
            reasoningEffort: entry.effort,
          },
          serviceTier: entry.serviceTier ?? null,
        };
      }
      if (method === 'thread/fork') {
        threads.set('forked-1', {
          id: 'forked-1',
          loaded: true,
          model: String(p.model ?? 'gpt-6.3-astra'),
          serviceTier: (p.serviceTier as string | null | undefined) ?? null,
        });
        return {
          thread: {
            id: 'forked-1',
            cwd: home,
            preview: 'forked',
            updatedAt: 20,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: String(p.model ?? 'gpt-6.3-astra'),
          },
          serviceTier: (p.serviceTier as string | null | undefined) ?? null,
        };
      }
      if (method === 'turn/start') {
        const threadId = String(p.threadId);
        const turnId = `turn-${requests.length}`;
        for (const observer of observers) {
          observer({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              item: {
                id: `u-${requests.length}`,
                type: 'userMessage',
                content: [{ type: 'text', text: 'hello' }],
              },
            },
          });
        }
        return { threadId, turn: { id: turnId, threadId } };
      }
      if (method === 'config/read') {
        return { config: { model_provider: 'openai' } };
      }
      if (method === 'thread/turns/list') {
        return { data: [], nextCursor: null };
      }
      if (method === 'thread/read') {
        const entry = threads.get(String(p.threadId))!;
        return {
          thread: {
            id: entry.id,
            cwd: home,
            path: entry.path,
            preview: 'read',
            updatedAt: 12,
            status: { type: entry.loaded ? 'idle' : 'notLoaded' },
            historyMode: 'legacy',
            model: entry.model,
            reasoningEffort: entry.effort,
            turns: [],
          },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };

  const adapter = createCodexAdapter({ home, rpc });
  t.after(() => adapter.close?.());

  const models = await adapter.createModels!(home);
  const astra = models.models.find((m) => m.id === 'gpt-6.3-astra') as ReplyModelWithServiceTiers;
  const plain = models.models.find((m) => m.id === 'gpt-plain') as ReplyModelWithServiceTiers;
  const legacySpeed = models.models.find(
    (m) => m.id === 'gpt-legacy-speed',
  ) as ReplyModelWithServiceTiers;
  assert.equal(astra.serviceTiers?.[0]?.id, 'priority');
  assert.equal(astra.defaultServiceTier, 'priority');
  assert.equal(plain.serviceTiers, undefined, 'explicit empty serviceTiers must stay empty');
  assert.equal(legacySpeed.serviceTiers?.[0]?.id, 'fast');

  // Fail closed when model declares no serviceTiers or unknown tier
  await assert.rejects(
    adapter.create!(home, 'hello', [], {
      model: 'gpt-plain',
      serviceTier: 'priority',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  await assert.rejects(
    adapter.create!(home, 'hello', [], {
      model: 'gpt-6.3-astra',
      serviceTier: 'turbo-invalid',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );

  // Cold rollout read reflects persisted service_tier without calling thread/resume
  const coldDetail = await adapter.read('cold-1');
  assert.equal(
    (coldDetail.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    'priority',
  );
  assert.equal(coldDetail.replySelection?.permissionMode, 'ask-user');

  // Create forwards serviceTier to thread/start (+ config.service_tier) and turn/start
  const created = await adapter.create!(home, 'hello', [], {
    model: 'gpt-6.3-astra',
    effort: 'high',
    serviceTier: 'priority',
  } as ReplySettingsWithServiceTier);
  const startReq = requests.find((r) => r.method === 'thread/start');
  const startTurn = requests.find(
    (r) => r.method === 'turn/start' && r.params.threadId === created.nativeId,
  );
  assert.equal(startReq?.params.serviceTier, 'priority');
  assert.equal((startReq?.params.config as Params | undefined)?.service_tier, 'priority');
  assert.equal(startTurn?.params.serviceTier, 'priority');

  // Resume + turn/start forwards serviceTier
  await adapter.send('cold-1', 'hello', [], {
    model: 'gpt-6.3-astra',
    serviceTier: 'default',
  } as ReplySettingsWithServiceTier);
  const resumeReq = requests.find((r) => r.method === 'thread/resume');
  assert.equal(resumeReq?.params.serviceTier, 'default');
  assert.equal((resumeReq?.params.config as Params | undefined)?.service_tier, 'default');

  // Fork forwards serviceTier to thread/fork and turn/start
  await adapter.fork!(created.nativeId, {
    text: 'hello',
    settings: {
      model: 'gpt-6.3-astra',
      serviceTier: 'priority',
    } as ReplySettingsWithServiceTier,
  });
  const forkReq = requests.find((r) => r.method === 'thread/fork');
  assert.equal(forkReq?.params.serviceTier, 'priority');
  assert.equal((forkReq?.params.config as Params | undefined)?.service_tier, 'priority');
});

test('Codex proxy fails closed on undeclared serviceTier and forwards declared serviceTier', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-tier-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const turnStarts: Params[] = [];
  const assigned = new Map<string, string>();
  const proxyObservers = new Set<(frame: unknown) => void>();
  const proxyRpc: CodexRpc = {
    observe(fn) {
      proxyObservers.add(fn);
      return () => proxyObservers.delete(fn);
    },
    async request(method, params) {
      const p = (params ?? {}) as Params;
      if (method === 'thread/start') {
        return {
          thread: {
            id: 'proxy-tier-1',
            cwd: home,
            preview: 'proxy',
            updatedAt: 1,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: String(p.model ?? 'proxy-fast'),
          },
        };
      }
      if (method === 'turn/start') {
        turnStarts.push(p);
        const turnId = `turn-${turnStarts.length}`;
        for (const observer of proxyObservers) {
          observer({
            method: 'item/completed',
            params: {
              threadId: 'proxy-tier-1',
              turnId,
              item: {
                id: `u-${turnStarts.length}`,
                type: 'userMessage',
                content: [{ type: 'text', text: 'hi' }],
              },
            },
          });
        }
        return { threadId: 'proxy-tier-1', turn: { id: turnId, threadId: 'proxy-tier-1' } };
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'proxy-tier-1',
            cwd: home,
            preview: 'proxy',
            updatedAt: 2,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: 'proxy-fast',
            turns: [
              {
                id: 'turn-1',
                status: 'completed',
                items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
              },
            ],
          },
        };
      }
      if (method === 'thread/loaded/list') return { data: ['proxy-tier-1'] };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      throw new Error(`Unexpected method: ${method}`);
    },
  };

  const providers: SessionProviderResolver = {
    assigned: (id) => assigned.get(id),
    list: () => [
      {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast', 'proxy-plain'],
        hasCredentials: true,
      },
    ],
    resolve: async () => ({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast', 'proxy-plain'],
        hasCredentials: true,
      },
      apiKey: 'secret',
    }),
    remember: async (id, providerId) => {
      assigned.set(id, providerId);
    },
    models: async (): Promise<ReplyModels> => ({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'proxy-fast',
          name: 'Proxy Fast',
          isDefault: true,
          efforts: [{ id: 'high', description: 'High' }],
          serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
        } as ReplyModelWithServiceTiers,
        {
          id: 'proxy-plain',
          name: 'Proxy Plain',
          efforts: [],
        },
      ],
    }),
  };

  const adapter = createCodexAdapter({
    home,
    providers,
    rpc: proxyRpc,
    proxyRpc: async () => proxyRpc,
  });
  t.after(() => adapter.close?.());

  const created = await adapter.create!(home, 'hi', [], {
    provider: 'proxy-gw',
    model: 'proxy-fast',
    serviceTier: 'priority',
  } as ReplySettingsWithServiceTier);
  assert.equal(turnStarts[0]?.serviceTier, 'priority');

  // P1-01: explicit undeclared / invalid proxy serviceTier must reject fail-closed without calling turn/start
  await assert.rejects(
    adapter.send(created.nativeId, 'plain with priority', [], {
      model: 'proxy-plain',
      serviceTier: 'priority',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  await assert.rejects(
    adapter.send(created.nativeId, 'malformed tier', [], {
      model: 'proxy-fast',
      serviceTier: '!!',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 400 },
  );
  assert.equal(turnStarts.length, 1, 'rejected proxy serviceTier must never invoke turn/start');

  // Switching to proxy-plain without serviceTier clears native priority via serviceTier: null
  await adapter.send(created.nativeId, 'plain without tier', [], {
    model: 'proxy-plain',
  });
  assert.equal(turnStarts.length, 2);
  assert.equal(turnStarts[1]?.serviceTier, null);
  assert.equal(
    (
      (await adapter.read(created.nativeId)).replySelection as
        | ReplySettingsWithServiceTier
        | undefined
    )?.serviceTier,
    undefined,
  );

  // Even when a persisted rollout still holds old service_tier='priority' on proxy-plain,
  // read().replySelection and replyModels().current both strip unsupported tier consistently (R2 P1-01)
  const rolloutDir = join(home, 'sessions', '2026', '12', '29');
  await mkdir(rolloutDir, { recursive: true });
  const staleRollout = join(rolloutDir, 'rollout-proxy-stale-1.jsonl');
  await writeFile(
    staleRollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'proxy-stale-1', cwd: home, model_provider: 'proxy-gw' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { sandbox_policy: { type: 'read-only' } },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: 'priority' },
        },
      }),
    ].join('\n') + '\n',
  );
  assigned.set('proxy-stale-1', 'proxy-gw');
  const staleTurnStarts: Params[] = [];
  let staleModel = 'proxy-fast';
  const staleRpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Params;
      if (method === 'config/read') {
        return {
          config: {
            model_provider: 'proxy-gw',
            model_providers: {
              'proxy-gw': {
                base_url: 'https://proxy.example.com/v1',
                requires_openai_auth: false,
              },
            },
          },
        };
      }
      if (method === 'thread/loaded/list') return { data: ['proxy-stale-1'] };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'proxy-stale-1',
            cwd: home,
            path: staleRollout,
            preview: 'stale proxy rollout',
            updatedAt: 50,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: staleModel,
            turns: [],
          },
        };
      }
      if (method === 'turn/start') {
        staleTurnStarts.push(p);
        if (typeof p.model === 'string') staleModel = p.model;
        return { turn: { id: `stale-turn-${staleTurnStarts.length}` } };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };
  const staleAdapter = createCodexAdapter({
    home,
    providers,
    rpc: staleRpc,
    proxyRpc: async () => staleRpc,
  });
  t.after(() => staleAdapter.close?.());
  await staleAdapter.send('proxy-stale-1', 'move to tier-less model', [], {
    model: 'proxy-plain',
  });
  assert.equal(staleTurnStarts[0]?.serviceTier, null, 'must explicitly clear stale native tier');

  // Fresh cold instance reading the same stale rollout still trims priority on BOTH read() and replyModels()
  const coldStaleAdapter = createCodexAdapter({
    home,
    providers,
    rpc: staleRpc,
    proxyRpc: async () => staleRpc,
  });
  t.after(() => coldStaleAdapter.close?.());
  const coldDetail = await coldStaleAdapter.read('proxy-stale-1');
  const coldCatalog = await coldStaleAdapter.replyModels!('proxy-stale-1');
  assert.deepEqual(coldDetail.replySelection, {
    model: 'proxy-plain',
    permissionMode: 'read-only',
  });
  assert.deepEqual(coldDetail.replySelection, coldCatalog.current);

  // Proxy catalog lookup failure with explicit serviceTier must fail closed instead of dropping
  const failingAdapter = createCodexAdapter({
    home,
    providers: {
      ...providers,
      models: async () => {
        throw new Error('catalog offline');
      },
    },
    rpc: proxyRpc,
    proxyRpc: async () => proxyRpc,
  });
  t.after(() => failingAdapter.close?.());
  await assert.rejects(
    failingAdapter.send(created.nativeId, 'catalog failed', [], {
      model: 'proxy-fast',
      serviceTier: 'priority',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_unavailable', status: 503 },
  );
  assert.equal(turnStarts.length, 2);
});

test('Codex cold rollout reads real thread_settings_applied events and external reset overrides stale memory (P1-02)', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-rollout-tier-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const rolloutDir = join(home, 'sessions', '2026', '12', '29');
  await mkdir(rolloutDir, { recursive: true });
  const rolloutPath = join(rolloutDir, 'rollout-real-tier-1.jsonl');
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'real-tier-1', cwd: home, model_provider: 'openai' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { approval_policy: 'on-request' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: 'priority' },
        },
      }),
    ].join('\n') + '\n',
  );

  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/loaded/list') return { data: ['real-tier-1'] };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.3-astra',
              displayName: 'GPT-6.3-Astra',
              supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }],
              defaultReasoningEffort: 'low',
              serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
              inputModalities: ['text'],
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'real-tier-1',
            cwd: home,
            path: rolloutPath,
            preview: 'real rollout',
            updatedAt: 30,
            status: { type: 'idle' },
            historyMode: 'legacy',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'low',
            turns: [],
          },
        };
      }
      if (method === 'turn/start') {
        return { turn: { id: 'turn-mem-1' } };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };

  const coldAdapter = createCodexAdapter({ home, rpc });
  t.after(() => coldAdapter.close?.());

  // 1. Fresh instance reads real thread_settings_applied.thread_settings.service_tier='priority'
  const cold = await coldAdapter.read('real-tier-1');
  const coldCatalog = await coldAdapter.replyModels!('real-tier-1');
  assert.deepEqual(cold.replySelection, {
    model: 'gpt-6.3-astra',
    effort: 'low',
    serviceTier: 'priority',
    permissionMode: 'ask-user',
  });
  assert.deepEqual(cold.replySelection, coldCatalog.current);

  // 2. Seed in-memory tier via turn/start, then simulate external client resetting rollout to null
  await coldAdapter.send('real-tier-1', 'run fast', [], {
    model: 'gpt-6.3-astra',
    serviceTier: 'priority',
  } as ReplySettingsWithServiceTier);
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'real-tier-1', cwd: home, model_provider: 'openai' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { approval_policy: 'on-request' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: 'priority' },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: null },
        },
      }),
    ].join('\n') + '\n',
  );
  const afterExternalReset = await coldAdapter.read('real-tier-1');
  assert.equal(
    (afterExternalReset.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    undefined,
    'external rollout reset to null must supersede stale in-memory priority tier',
  );
});

test('Codex hybrid catalog projects serviceTiers for generic models and strips unauthorized bundled speed tiers (P1-03)', () => {
  const bundled = [
    {
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      supported_reasoning_levels: [{ effort: 'low', description: 'Low' }],
      default_reasoning_level: 'low',
      service_tiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
      default_service_tier: 'priority',
      additional_speed_tiers: ['fast'],
    },
  ];
  const blueprint = synthesizeHybridCodexCatalog(bundled, [
    {
      id: 'vendor-custom',
      name: 'Vendor Custom',
      efforts: [{ id: 'high', description: 'High' }],
      defaultEffort: 'high',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Custom fast tier' }],
      defaultServiceTier: 'priority',
    },
    {
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3-Astra',
    },
    {
      id: 'proxy-gpt-6.3-astra',
      name: 'Proxy Astra',
    },
  ]);

  const custom = blueprint.payload.models.find((m) => m.slug === 'vendor-custom');
  assert.deepEqual(custom?.service_tiers, [
    { id: 'priority', name: 'Fast', description: 'Custom fast tier' },
  ]);
  assert.equal(custom?.default_service_tier, 'priority');

  const exactMatch = blueprint.payload.models.find((m) => m.slug === 'gpt-6.3-astra');
  assert.equal(exactMatch?.service_tiers, undefined);
  assert.equal(exactMatch?.default_service_tier, undefined);
  assert.equal(exactMatch?.additional_speed_tiers, undefined);

  const prefixed = blueprint.payload.models.find((m) => m.slug === 'proxy-gpt-6.3-astra');
  assert.equal(prefixed?.service_tiers, undefined);
  assert.equal(prefixed?.default_service_tier, undefined);
  assert.equal(prefixed?.additional_speed_tiers, undefined);
});

test('Codex read().replySelection and replyModels().current stay deeply equal (including permissionMode) across hot-switch, restart/resume, and fresh cold-read (R3 P1-01)', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-selection-parity-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const rolloutDir = join(home, 'sessions', '2026', '12', '29');
  await mkdir(rolloutDir, { recursive: true });
  const proxyRollout = join(rolloutDir, 'rollout-parity-proxy-1.jsonl');
  await writeFile(
    proxyRollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'parity-proxy-1', cwd: home, model_provider: 'proxy-gw' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { approval_policy: 'on-request' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: 'priority' },
        },
      }),
    ].join('\n') + '\n',
  );

  const nativeRollout = join(rolloutDir, 'rollout-parity-native-1.jsonl');
  await writeFile(
    nativeRollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'parity-native-1', cwd: home, model_provider: 'openai' },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { sandbox_policy: { type: 'read-only' } },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { service_tier: 'priority' },
        },
      }),
    ].join('\n') + '\n',
  );

  const assigned = new Map<string, string>([['parity-proxy-1', 'proxy-gw']]);
  let proxyLoaded = true;
  let proxyModel = 'proxy-fast';
  let proxyEffort: string | undefined = 'high';
  let resumeCalls = 0;

  const makeParityRpc = (defaultProvider: 'openai' | 'proxy-gw'): CodexRpc => ({
    async request(method, params) {
      const p = (params ?? {}) as Params;
      if (method === 'config/read') {
        return {
          config: {
            model_provider: defaultProvider,
            model_providers: {
              'proxy-gw': {
                base_url: 'https://proxy.example.com/v1',
                requires_openai_auth: false,
              },
            },
          },
        };
      }
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.3-astra',
              displayName: 'GPT-6.3-Astra',
              supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
              defaultReasoningEffort: 'high',
              serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
              inputModalities: ['text'],
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') {
        return { data: proxyLoaded ? ['parity-proxy-1', 'parity-native-1'] : ['parity-native-1'] };
      }
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') {
        const id = String(p.threadId);
        if (id === 'parity-native-1') {
          return {
            thread: {
              id,
              cwd: home,
              path: nativeRollout,
              preview: 'native parity',
              updatedAt: 40,
              status: { type: 'idle' },
              historyMode: 'legacy',
              model: 'gpt-6.3-astra',
              reasoningEffort: 'high',
              turns: [],
            },
          };
        }
        return {
          thread: {
            id: 'parity-proxy-1',
            cwd: home,
            path: proxyRollout,
            preview: 'proxy parity',
            updatedAt: 50,
            status: proxyLoaded ? { type: 'idle' } : { type: 'notLoaded' },
            historyMode: 'legacy',
            modelProvider: 'proxy-gw',
            model: proxyModel,
            ...(proxyEffort && { reasoningEffort: proxyEffort }),
            turns: [],
          },
        };
      }
      if (method === 'thread/resume') {
        resumeCalls += 1;
        proxyLoaded = true;
        if (typeof p.model === 'string') proxyModel = p.model;
        return {
          thread: {
            id: 'parity-proxy-1',
            cwd: home,
            path: proxyRollout,
            preview: 'proxy parity',
            updatedAt: 51,
            status: { type: 'idle' },
            historyMode: 'legacy',
            modelProvider: 'proxy-gw',
            model: proxyModel,
            ...(proxyEffort && { reasoningEffort: proxyEffort }),
            turns: [],
          },
        };
      }
      if (method === 'turn/start') {
        if (typeof p.model === 'string') proxyModel = p.model;
        if (typeof p.effort === 'string') proxyEffort = p.effort;
        return { turn: { id: `turn-parity-${resumeCalls}` } };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  });
  const nativeParityRpc = makeParityRpc('openai');
  const proxyParityRpc = makeParityRpc('proxy-gw');

  const providers: SessionProviderResolver = {
    assigned: (id) => assigned.get(id),
    list: () => [
      {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast', 'proxy-plain'],
        hasCredentials: true,
      },
    ],
    resolve: async () => ({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast', 'proxy-plain'],
        hasCredentials: true,
      },
      apiKey: 'secret',
    }),
    remember: async (id, providerId) => {
      assigned.set(id, providerId);
    },
    models: async (): Promise<ReplyModels> => ({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'proxy-fast',
          name: 'Proxy Fast',
          isDefault: true,
          efforts: [{ id: 'high', description: 'High' }],
          serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
        } as ReplyModelWithServiceTiers,
        {
          id: 'proxy-plain',
          name: 'Proxy Plain',
          efforts: [],
        },
      ],
    }),
  };

  const adapter = createCodexAdapter({
    home,
    providers,
    rpc: nativeParityRpc,
    proxyRpc: async () => proxyParityRpc,
  });
  t.after(() => adapter.close?.());

  // 1. Hot-switch: set permissionMode to read-only and switch to tier-less / effort-less proxy-plain
  await adapter.setPermissionMode!('parity-proxy-1', 'read-only');
  await adapter.send('parity-proxy-1', 'hot switch to plain', [], { model: 'proxy-plain' });
  const hotDetail = await adapter.read('parity-proxy-1');
  const hotCatalog = await adapter.replyModels!('parity-proxy-1');
  assert.deepEqual(hotDetail.replySelection, {
    model: 'proxy-plain',
    permissionMode: 'read-only',
  });
  assert.deepEqual(hotDetail.replySelection, hotCatalog.current);

  // 2. Restart / resume: unload thread, resume with new model + effort + serviceTier + permissionMode
  proxyLoaded = false;
  await adapter.send('parity-proxy-1', 'resume with fast full-access', [], {
    model: 'proxy-fast',
    effort: 'high',
    serviceTier: 'priority',
    permissionMode: 'full-access',
  } as ReplySettingsWithServiceTier);
  assert.equal(resumeCalls, 1);
  const resumedDetail = await adapter.read('parity-proxy-1');
  const resumedCatalog = await adapter.replyModels!('parity-proxy-1');
  assert.deepEqual(resumedDetail.replySelection, {
    model: 'proxy-fast',
    effort: 'high',
    serviceTier: 'priority',
    permissionMode: 'full-access',
  });
  assert.deepEqual(resumedDetail.replySelection, resumedCatalog.current);

  // 3. Fresh cold-read: brand-new adapter instance with zero memory reads persisted rollout for both native and proxy
  proxyModel = 'proxy-plain';
  proxyEffort = 'high'; // Stale effort on tier-less/effort-less model must be trimmed identically by both APIs
  const coldAdapter = createCodexAdapter({
    home,
    providers,
    rpc: nativeParityRpc,
    proxyRpc: async () => proxyParityRpc,
  });
  t.after(() => coldAdapter.close?.());

  const coldProxyDetail = await coldAdapter.read('parity-proxy-1');
  const coldProxyCatalog = await coldAdapter.replyModels!('parity-proxy-1');
  assert.deepEqual(coldProxyDetail.replySelection, {
    model: 'proxy-plain',
    permissionMode: 'ask-user',
  });
  assert.deepEqual(coldProxyDetail.replySelection, coldProxyCatalog.current);

  const coldNativeDetail = await coldAdapter.read('parity-native-1');
  const coldNativeCatalog = await coldAdapter.replyModels!('parity-native-1');
  assert.deepEqual(coldNativeDetail.replySelection, {
    model: 'gpt-6.3-astra',
    effort: 'high',
    serviceTier: 'priority',
    permissionMode: 'read-only',
  });
  assert.deepEqual(coldNativeDetail.replySelection, coldNativeCatalog.current);
});

test('Codex proxy read().replySelection and replyModels().current stay deeply equal across catalog-less effort/defaultModel and empty-thread catalog default cases (R4 P1-01)', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-parity-r4-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const rolloutDir = join(home, 'sessions', '2026', '12', '29');
  await mkdir(rolloutDir, { recursive: true });

  const writeRollout = async (id: string, lines: unknown[]) => {
    const file = join(rolloutDir, `rollout-${id}.jsonl`);
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    return file;
  };

  // Case 1: catalog-less proxy thread with historical effort='high' and stale service_tier='priority'
  const effortRollout = await writeRollout('proxy-nocat-effort-1', [
    {
      type: 'session_meta',
      payload: { id: 'proxy-nocat-effort-1', cwd: home, model_provider: 'proxy-nocat' },
    },
    { type: 'turn_context', payload: { approval_policy: 'on-request' } },
    {
      type: 'event_msg',
      payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } },
    },
  ]);

  // Case 2: catalog-less proxy thread missing model
  const missingModelRollout = await writeRollout('proxy-nocat-nomodel-1', [
    {
      type: 'session_meta',
      payload: { id: 'proxy-nocat-nomodel-1', cwd: home, model_provider: 'proxy-nocat' },
    },
    { type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } },
  ]);

  // Case 3: catalog-backed proxy thread with model, effort, and serviceTier all empty
  const emptyCatalogRollout = await writeRollout('proxy-cat-empty-1', [
    {
      type: 'session_meta',
      payload: { id: 'proxy-cat-empty-1', cwd: home, model_provider: 'proxy-cat' },
    },
    { type: 'turn_context', payload: { approval_policy: 'on-request' } },
  ]);

  const threads: Record<
    string,
    { path: string; provider: string; model?: string; reasoningEffort?: string }
  > = {
    'proxy-nocat-effort-1': {
      path: effortRollout,
      provider: 'proxy-nocat',
      model: 'proxy-custom',
      reasoningEffort: 'high',
    },
    'proxy-nocat-nomodel-1': {
      path: missingModelRollout,
      provider: 'proxy-nocat',
    },
    'proxy-cat-empty-1': {
      path: emptyCatalogRollout,
      provider: 'proxy-cat',
    },
  };

  const rpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Params;
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/loaded/list') return { data: Object.keys(threads) };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') {
        const id = String(p.threadId);
        const entry = threads[id];
        assert.ok(entry, `unexpected threadId ${id}`);
        return {
          thread: {
            id,
            cwd: home,
            path: entry.path,
            preview: id,
            updatedAt: 100,
            status: { type: 'idle' },
            historyMode: 'legacy',
            modelProvider: entry.provider,
            ...(entry.model && { model: entry.model }),
            ...(entry.reasoningEffort && { reasoningEffort: entry.reasoningEffort }),
            turns: [],
          },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };

  const assigned = new Map<string, string>([
    ['proxy-nocat-effort-1', 'proxy-nocat'],
    ['proxy-nocat-nomodel-1', 'proxy-nocat'],
    ['proxy-cat-empty-1', 'proxy-cat'],
  ]);

  const noCatProfile = {
    id: 'proxy-nocat',
    label: 'Proxy No Catalog',
    mode: 'proxy' as const,
    wireApi: 'openai-responses' as const,
    baseUrl: 'https://proxy-nocat.example.com/v1',
    defaultModel: 'proxy-fallback-default',
    models: ['proxy-fallback-default', 'proxy-custom'],
    hasCredentials: true,
  };
  const catProfile = {
    id: 'proxy-cat',
    label: 'Proxy With Catalog',
    mode: 'proxy' as const,
    wireApi: 'openai-responses' as const,
    baseUrl: 'https://proxy-cat.example.com/v1',
    defaultModel: 'proxy-catalog-default',
    models: ['proxy-catalog-default'],
    hasCredentials: true,
  };

  // --- Cases 1 & 2: catalog-less proxy (providers.models intentionally omitted) ---
  const noCatProviders: SessionProviderResolver = {
    assigned: (id) => assigned.get(id),
    list: () => [noCatProfile],
    resolve: async () => ({ profile: noCatProfile, apiKey: 'secret' }),
    remember: async (id, providerId) => {
      assigned.set(id, providerId);
    },
  };

  const noCatCold = createCodexAdapter({ home, providers: noCatProviders, rpc });
  t.after(() => noCatCold.close?.());

  // Case 1 (cold): strips unverified effort='high' and stale serviceTier='priority' on BOTH APIs
  const c1ColdDetail = await noCatCold.read('proxy-nocat-effort-1');
  const c1ColdCatalog = await noCatCold.replyModels!('proxy-nocat-effort-1');
  assert.deepEqual(c1ColdDetail.replySelection, {
    model: 'proxy-custom',
    permissionMode: 'ask-user',
  });
  assert.deepEqual(c1ColdDetail.replySelection, c1ColdCatalog.current);

  // Case 1 (hot): after setPermissionMode('read-only'), both APIs still match without effort
  await noCatCold.setPermissionMode!('proxy-nocat-effort-1', 'read-only');
  const c1HotDetail = await noCatCold.read('proxy-nocat-effort-1');
  const c1HotCatalog = await noCatCold.replyModels!('proxy-nocat-effort-1');
  assert.deepEqual(c1HotDetail.replySelection, {
    model: 'proxy-custom',
    permissionMode: 'read-only',
  });
  assert.deepEqual(c1HotDetail.replySelection, c1HotCatalog.current);

  // Case 2 (cold): projects profile.defaultModel when thread model is missing on BOTH APIs
  const c2ColdDetail = await noCatCold.read('proxy-nocat-nomodel-1');
  const c2ColdCatalog = await noCatCold.replyModels!('proxy-nocat-nomodel-1');
  assert.deepEqual(c2ColdDetail.replySelection, {
    model: 'proxy-fallback-default',
    permissionMode: 'read-only',
  });
  assert.deepEqual(c2ColdDetail.replySelection, c2ColdCatalog.current);

  // Case 2 (hot): after setPermissionMode('full-access'), both APIs match
  await noCatCold.setPermissionMode!('proxy-nocat-nomodel-1', 'full-access');
  const c2HotDetail = await noCatCold.read('proxy-nocat-nomodel-1');
  const c2HotCatalog = await noCatCold.replyModels!('proxy-nocat-nomodel-1');
  assert.deepEqual(c2HotDetail.replySelection, {
    model: 'proxy-fallback-default',
    permissionMode: 'full-access',
  });
  assert.deepEqual(c2HotDetail.replySelection, c2HotCatalog.current);

  // --- Case 3: catalog-backed proxy with empty model/effort/serviceTier ---
  const catProviders: SessionProviderResolver = {
    assigned: (id) => assigned.get(id),
    list: () => [catProfile],
    resolve: async () => ({ profile: catProfile, apiKey: 'secret' }),
    remember: async (id, providerId) => {
      assigned.set(id, providerId);
    },
    models: async (_providerId, options): Promise<ReplyModels> => ({
      controls: { model: true, effort: true },
      current: { model: options?.currentModel ?? 'proxy-catalog-default' },
      models: [
        {
          id: 'proxy-catalog-default',
          name: 'Proxy Catalog Default',
          isDefault: true,
          efforts: [{ id: 'high', description: 'High' }],
          acceptsImages: true,
        },
      ],
    }),
  };

  const catCold = createCodexAdapter({ home, providers: catProviders, rpc });
  t.after(() => catCold.close?.());

  // Case 3 (cold): projects catalog default model even when thread model/effort/serviceTier are all empty
  const c3ColdDetail = await catCold.read('proxy-cat-empty-1');
  const c3ColdCatalog = await catCold.replyModels!('proxy-cat-empty-1');
  assert.deepEqual(c3ColdDetail.replySelection, {
    model: 'proxy-catalog-default',
    permissionMode: 'ask-user',
  });
  assert.deepEqual(c3ColdDetail.replySelection, c3ColdCatalog.current);

  // Case 3 (hot): after setPermissionMode('full-access'), both APIs still match
  await catCold.setPermissionMode!('proxy-cat-empty-1', 'full-access');
  const c3HotDetail = await catCold.read('proxy-cat-empty-1');
  const c3HotCatalog = await catCold.replyModels!('proxy-cat-empty-1');
  assert.deepEqual(c3HotDetail.replySelection, {
    model: 'proxy-catalog-default',
    permissionMode: 'full-access',
  });
  assert.deepEqual(c3HotDetail.replySelection, c3HotCatalog.current);
});

test('Codex native ultrafast and dynamic serviceTiers propagate across create, fork, resume, and turn/start with accurate controls.serviceTier', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-ultrafast-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const requests: Array<{ method: string; params: Params }> = [];
  const observers = new Set<(frame: unknown) => void>();
  let resumedLoaded = false;

  const rpc: CodexRpc = {
    observe(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    async request(method, rawParams = {}) {
      const params = rawParams as Params;
      requests.push({ method, params });
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.4-ultra',
              displayName: 'GPT-6.4 Ultra',
              supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
              defaultReasoningEffort: 'high',
              serviceTiers: [
                { id: 'fast', name: 'Fast', description: '2x speed' },
                { id: 'ultrafast', name: 'Ultra Fast', description: '4x speed' },
                { id: 'future-speed', name: 'Future Speed', description: 'Dynamic tier' },
              ],
              defaultServiceTier: 'fast',
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/start') {
        return {
          thread: {
            id: 'ultra-created',
            cwd: home,
            preview: 'created',
            updatedAt: 100,
            status: { type: 'idle' },
            model: 'gpt-6.4-ultra',
            serviceTier: String(params.serviceTier ?? ''),
          },
          serviceTier: params.serviceTier ?? null,
        };
      }
      if (method === 'thread/fork') {
        return {
          thread: {
            id: 'ultra-forked',
            cwd: home,
            preview: 'forked',
            updatedAt: 101,
            status: { type: 'idle' },
            model: 'gpt-6.4-ultra',
            serviceTier: String(params.serviceTier ?? ''),
          },
          serviceTier: params.serviceTier ?? null,
        };
      }
      if (method === 'thread/resume') {
        resumedLoaded = true;
        return {
          thread: {
            id: 'ultra-cold',
            cwd: home,
            preview: 'resumed',
            updatedAt: 102,
            status: { type: 'idle' },
            model: 'gpt-6.4-ultra',
            serviceTier: String(params.serviceTier ?? ''),
          },
          serviceTier: params.serviceTier ?? null,
        };
      }
      if (method === 'thread/read') {
        const id = String(params.threadId);
        return {
          thread: {
            id,
            cwd: home,
            ...(id === 'ultra-cold' && { path: join(home, `rollout-${id}.jsonl`) }),
            preview: id,
            updatedAt: 100,
            status: { type: id === 'ultra-cold' && !resumedLoaded ? 'notLoaded' : 'idle' },
            historyMode: 'paginated',
            model: 'gpt-6.4-ultra',
            turns: [],
          },
        };
      }
      if (method === 'thread/loaded/list') {
        return { data: resumedLoaded ? ['ultra-created', 'ultra-cold'] : ['ultra-created'] };
      }
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'turn/start') {
        const threadId = String(params.threadId);
        queueMicrotask(() => {
          for (const listener of observers) {
            listener({
              method: 'item/completed',
              params: {
                threadId,
                turnId: 'turn-ultra-1',
                item: {
                  id: 'u1',
                  type: 'userMessage',
                  content: [{ type: 'text', text: 'hello ultra' }],
                },
              },
            });
          }
        });
        return { turn: { id: 'turn-ultra-1' } };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  const adapter = createCodexAdapter({
    home,
    rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  const models = await adapter.createModels!(home);
  assert.equal(models.controls?.serviceTier, true);

  await adapter.create!(home, 'hello ultra', [], {
    model: 'gpt-6.4-ultra',
    serviceTier: 'ultrafast',
  } as ReplySettingsWithServiceTier);
  assert.equal(requests.find((r) => r.method === 'thread/start')?.params.serviceTier, 'ultrafast');
  assert.equal(requests.find((r) => r.method === 'turn/start')?.params.serviceTier, 'ultrafast');

  await adapter.fork!('ultra-created', {
    text: 'fork with dynamic tier',
    settings: {
      model: 'gpt-6.4-ultra',
      serviceTier: 'future-speed',
    } as ReplySettingsWithServiceTier,
  });
  assert.equal(
    requests.find((r) => r.method === 'thread/fork')?.params.serviceTier,
    'future-speed',
  );
  assert.equal(
    requests.filter((r) => r.method === 'turn/start').at(-1)?.params.serviceTier,
    'future-speed',
  );

  await adapter.send('ultra-cold', 'resume with ultrafast', [], {
    model: 'gpt-6.4-ultra',
    serviceTier: 'ultrafast',
  } as ReplySettingsWithServiceTier);
  assert.equal(requests.find((r) => r.method === 'thread/resume')?.params.serviceTier, 'ultrafast');
  assert.equal(
    requests.filter((r) => r.method === 'turn/start').at(-1)?.params.serviceTier,
    'ultrafast',
  );
});

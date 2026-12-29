import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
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
            serviceTier: 'priority',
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
    connectProxy: async () => proxyRpc,
  });
  t.after(() => adapter.close?.());

  const created = await adapter.create!(home, 'hi', [], {
    provider: 'proxy-gw',
    model: 'proxy-fast',
    serviceTier: 'priority',
  } as ReplySettingsWithServiceTier);
  assert.equal(turnStarts[0]?.serviceTier, 'priority');

  await adapter.send(created.nativeId, 'plain', [], {
    model: 'proxy-plain',
    serviceTier: 'priority',
  } as ReplySettingsWithServiceTier);
  assert.equal(
    turnStarts[1]?.serviceTier,
    undefined,
    'undeclared proxy serviceTier must fail closed',
  );
});

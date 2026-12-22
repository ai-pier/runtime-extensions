import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';

type Params = Record<string, unknown>;

function proxyCatalog(currentModel?: string, currentEffort?: string): ReplyModels {
  const models: ReplyModels['models'] = [
    {
      id: 'proxy-reasoner',
      name: 'Proxy Reasoner',
      isDefault: true,
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: '' },
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
        { id: 'xhigh', description: '' },
      ],
      acceptsImages: true,
    },
    {
      id: 'proxy-plain',
      name: 'Proxy Plain',
      efforts: [],
      acceptsImages: true,
    },
  ];
  const activeModel = currentModel ?? 'proxy-reasoner';
  const entry = models.find((m) => m.id === activeModel);
  const validEffort =
    currentEffort && entry?.efforts.some((e) => e.id === currentEffort) ? currentEffort : undefined;
  return {
    controls: { model: true, effort: true },
    models,
    current: { model: activeModel, ...(validEffort && { effort: validEffort }) },
  };
}

test('Codex proxy replyModels preserves catalog efforts and current.effort while create/send/fork pass valid effort and drop unsupported effort', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-effort-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const turnStarts: Params[] = [];
  const modelCalls: Array<{ providerId: string; options?: Record<string, unknown> }> = [];
  const assigned = new Map<string, string>();
  const threads = new Map<
    string,
    {
      id: string;
      model: string;
      reasoningEffort?: string;
      turns: Array<{
        id: string;
        status: string;
        items: Array<{ id: string; type: string; content: Array<{ type: string; text: string }> }>;
      }>;
    }
  >();

  let nextForkIndex = 1;
  const makeRpc = (): CodexRpc => {
    const observers = new Set<(frame: unknown) => void>();
    const emit = (frame: unknown) => {
      for (const observer of observers) observer(frame);
    };
    return {
      async request(method, params) {
        const p = (params ?? {}) as Params;
        if (method === 'thread/start') {
          const id = 'proxy-thread-1';
          threads.set(id, {
            id,
            model: String(p.model ?? 'proxy-reasoner'),
            turns: [],
          });
          return {
            thread: {
              id,
              cwd: home,
              preview: 'proxy',
              createdAt: 1,
              updatedAt: 2,
              status: { type: 'idle' },
              historyMode: 'paginated',
              model: String(p.model ?? 'proxy-reasoner'),
              turns: [],
            },
          };
        }
        if (method === 'thread/fork') {
          const forkedId = `proxy-fork-${nextForkIndex++}`;
          const model = String(p.model ?? 'proxy-reasoner');
          threads.set(forkedId, { id: forkedId, model, turns: [] });
          return {
            thread: {
              id: forkedId,
              cwd: home,
              preview: 'proxy',
              createdAt: 1,
              updatedAt: 2,
              status: { type: 'idle' },
              historyMode: 'paginated',
              model,
              turns: [],
            },
          };
        }
        if (method === 'turn/start') {
          turnStarts.push(p);
          const threadId = String(p.threadId);
          const record = threads.get(threadId);
          if (record) {
            if (typeof p.model === 'string') record.model = p.model;
            record.reasoningEffort = typeof p.effort === 'string' ? p.effort : undefined;
            const input = Array.isArray(p.input) ? (p.input as Array<{ text?: string }>) : [];
            const text = input[0]?.text ?? '';
            const turnId = `turn-${turnStarts.length}`;
            record.turns.push({
              id: turnId,
              status: 'completed',
              items: [
                {
                  id: `u-${turnStarts.length}`,
                  type: 'userMessage',
                  content: [{ type: 'text', text }],
                },
              ],
            });
            emit({
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: {
                  id: `u-${turnStarts.length}`,
                  type: 'userMessage',
                  content: [{ type: 'text', text }],
                },
              },
            });
          }
          return { threadId, turn: { id: `turn-${turnStarts.length}`, threadId } };
        }
        if (method === 'thread/read') {
          const record = threads.get(String(p.threadId));
          if (!record) throw new Error('missing thread');
          return {
            thread: {
              id: record.id,
              cwd: home,
              preview: 'proxy',
              createdAt: 1,
              updatedAt: 2,
              status: { type: 'idle' },
              historyMode: 'paginated',
              model: record.model,
              ...(record.reasoningEffort && { reasoningEffort: record.reasoningEffort }),
              turns: record.turns.map((turn) => ({ ...turn, itemsView: 'full' })),
            },
          };
        }
        if (method === 'thread/resume') {
          const record = threads.get(String(p.threadId))!;
          return {
            thread: {
              id: record.id,
              cwd: home,
              preview: 'proxy',
              createdAt: 1,
              updatedAt: 2,
              status: { type: 'idle' },
              historyMode: 'paginated',
              model: String(p.model ?? record.model),
              turns: record.turns.map((turn) => ({ ...turn, itemsView: 'full' })),
            },
          };
        }
        if (method === 'thread/loaded/list') return { data: [...threads.keys()] };
        if (method === 'thread/list') return { data: [] };
        return {};
      },
      observe(listener) {
        observers.add(listener);
        return () => {
          observers.delete(listener);
        };
      },
      async close() {},
    };
  };

  const sharedRpc = makeRpc();
  const providers: SessionProviderResolver = {
    list: () => [
      {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'proxy-reasoner',
        hasCredentials: true,
      },
    ],
    assigned: (id) => assigned.get(id),
    remember: (id, p) => {
      assigned.set(id, p);
    },
    resolve: async () => ({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModel: 'proxy-reasoner',
        hasCredentials: true,
      },
      apiKey: 'secret',
    }),
    models: async (providerId, options) => {
      modelCalls.push({ providerId, options });
      return proxyCatalog(options?.currentModel, options?.currentEffort);
    },
  };

  const adapter = createCodexAdapter({
    home,
    rpc: sharedRpc,
    connect: async () => sharedRpc,
    providers,
  });
  t.after(() => adapter.close?.());

  // 1. Create on reasoning model with effort -> RPC receives effort: 'high'
  const created = await adapter.create!(home, 'start reasoning', [], {
    provider: 'proxy-gw',
    model: 'proxy-reasoner',
    effort: 'high',
  });
  assert.equal(turnStarts[0].model, 'proxy-reasoner');
  assert.equal(turnStarts[0].effort, 'high');

  // 2. replyModels preserves controls.effort=true, model efforts, defaultEffort, and current.effort='high'
  const catalog = await adapter.replyModels!(created.nativeId, { refresh: true });
  assert.deepEqual(catalog.controls, { model: true, effort: true });
  assert.deepEqual(catalog.current, { model: 'proxy-reasoner', effort: 'high' });
  assert.deepEqual(
    catalog.models.find((m) => m.id === 'proxy-reasoner')?.efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.equal(
    modelCalls.at(-1)?.options?.refresh,
    true,
    'replyModels should forward refresh to providers.models',
  );

  // 3. Send switching to proxy-plain with stale effort -> effort is stripped from turn/start
  await adapter.send!(created.nativeId, 'switch to plain', [], {
    model: 'proxy-plain',
    effort: 'high',
  });
  assert.equal(turnStarts[1].model, 'proxy-plain');
  assert.equal('effort' in turnStarts[1], false);

  // 4. Send back on proxy-reasoner with xhigh -> effort is passed through
  await adapter.send!(created.nativeId, 'back to reasoner', [], {
    model: 'proxy-reasoner',
    effort: 'xhigh',
  });
  assert.equal(turnStarts[2].model, 'proxy-reasoner');
  assert.equal(turnStarts[2].effort, 'xhigh');

  // 5. Fork onto proxy-reasoner with medium -> effort passed through
  await adapter.fork!(created.nativeId, {
    text: 'fork reasoning',
    settings: { provider: 'proxy-gw', model: 'proxy-reasoner', effort: 'medium' },
  });
  assert.equal(turnStarts[3].model, 'proxy-reasoner');
  assert.equal(turnStarts[3].effort, 'medium');

  // 6. Fork onto proxy-plain with stale effort -> effort omitted
  await adapter.fork!(created.nativeId, {
    text: 'fork plain',
    settings: { provider: 'proxy-gw', model: 'proxy-plain', effort: 'xhigh' },
  });
  assert.equal(turnStarts[4].model, 'proxy-plain');
  assert.equal('effort' in turnStarts[4], false);
});

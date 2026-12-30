import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ReplyModels, ResolvedProvider, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { fetchCodexModelCatalog } from '../src/model-cache.ts';
import {
  collectProxyModelSpecs,
  synthesizeHybridCodexCatalog,
  type CodexBundledModel,
} from '../src/model-catalog.ts';
import type {
  ReplyModelWithServiceTiers,
  ReplySettingsWithServiceTier,
} from '../src/service-tier.ts';

function makeModelRpc(data: unknown[]): CodexRpc {
  return {
    async request(method) {
      assert.equal(method, 'model/list');
      return { data, nextCursor: null };
    },
  };
}

test('D34: native model/list with ultrafast and dynamic tiers sets controls.serviceTier=true and ignores hidden models', async () => {
  const withTiers = await fetchCodexModelCatalog(
    makeModelRpc([
      {
        model: 'gpt-6.4',
        displayName: 'GPT-6.4',
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
        serviceTiers: [
          { id: 'fast', name: 'Fast', description: 'Fast speed' },
          { id: 'ultrafast', name: 'Ultra Fast', description: 'Maximum speed' },
          { id: 'future-speed', name: 'Future Speed', description: 'Dynamic tier' },
        ],
        defaultServiceTier: 'fast',
      },
    ]),
  );
  assert.equal(withTiers.controls?.serviceTier, true);
  const model = withTiers.models[0] as ReplyModelWithServiceTiers;
  assert.deepEqual(
    model.serviceTiers?.map((t) => t.id),
    ['fast', 'ultrafast', 'future-speed'],
  );
  assert.equal(model.defaultServiceTier, 'fast');

  // Hidden model with tiers must not flip controls.serviceTier to true when visible models have none.
  const onlyHiddenHasTiers = await fetchCodexModelCatalog(
    makeModelRpc([
      {
        model: 'visible-plain',
        displayName: 'Visible Plain',
        hidden: false,
        supportedReasoningEfforts: [],
      },
      {
        model: 'hidden-fast',
        displayName: 'Hidden Fast',
        hidden: true,
        supportedReasoningEfforts: [],
        serviceTiers: [{ id: 'ultrafast', name: 'Ultra Fast', description: '' }],
      },
    ]),
  );
  assert.equal(onlyHiddenHasTiers.controls?.serviceTier, false);
  assert.equal(onlyHiddenHasTiers.models.length, 1);
});

test('D35 & D36: legacy additionalSpeedTiers works when serviceTiers is absent, but explicit empty serviceTiers:[] is never resurrected', async () => {
  // D35: legacy additionalSpeedTiers only
  const legacyOnly = await fetchCodexModelCatalog(
    makeModelRpc([
      {
        model: 'legacy-model',
        displayName: 'Legacy Model',
        hidden: false,
        supportedReasoningEfforts: [],
        additionalSpeedTiers: ['fast'],
      },
    ]),
  );
  assert.equal(legacyOnly.controls?.serviceTier, true);
  assert.deepEqual((legacyOnly.models[0] as ReplyModelWithServiceTiers).serviceTiers, [
    { id: 'fast', name: 'Fast', description: '' },
  ]);

  // D36: explicit empty serviceTiers: [] overrides additionalSpeedTiers
  const explicitEmpty = await fetchCodexModelCatalog(
    makeModelRpc([
      {
        model: 'empty-tiers-model',
        displayName: 'Empty Tiers Model',
        hidden: false,
        supportedReasoningEfforts: [],
        serviceTiers: [],
        additionalSpeedTiers: ['fast'],
      },
    ]),
  );
  assert.equal(explicitEmpty.controls?.serviceTier, false);
  assert.equal((explicitEmpty.models[0] as ReplyModelWithServiceTiers).serviceTiers, undefined);
});

test('D37 & D38: proxy catalog projects declared fast/ultrafast/dynamic tiers, strips bundled tiers, and hides all tiers when controls.serviceTier=false', () => {
  const bundled: CodexBundledModel[] = [
    {
      slug: 'gpt-5.4',
      display_name: 'GPT-5.4',
      supported_reasoning_levels: [{ effort: 'high', description: 'High' }],
      service_tiers: [{ id: 'priority', name: 'Fast', description: 'Bundled native fast' }],
      additional_speed_tiers: ['fast'],
      default_service_tier: 'priority',
    },
  ];
  const resolved: ResolvedProvider = {
    profile: {
      id: 'proxy-tier',
      label: 'Proxy Tier',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: 'https://proxy.example.com/v1',
      defaultModel: 'gpt-5.4',
      models: ['gpt-5.4'],
      hasCredentials: true,
    },
    apiKey: 'secret',
  };

  // D37: explicit proxy declaration -> only declared tiers projected
  const declaredCatalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: true },
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4 Proxy',
        efforts: [{ id: 'high', description: 'High' }],
        serviceTiers: [
          { id: 'fast', name: 'Fast', description: '2x' },
          { id: 'ultrafast', name: 'Ultra Fast', description: '4x' },
          { id: 'future-speed', name: 'Future Speed', description: 'Next' },
        ],
        defaultServiceTier: 'ultrafast',
      } as ReplyModelWithServiceTiers,
    ],
  };
  const declaredSpecs = collectProxyModelSpecs(resolved, declaredCatalog);
  const declaredHybrid = synthesizeHybridCodexCatalog(bundled, declaredSpecs);
  const declaredEntry = declaredHybrid.payload.models.find((m) => m.slug === 'gpt-5.4');
  assert.deepEqual(declaredEntry?.service_tiers, [
    { id: 'fast', name: 'Fast', description: '2x' },
    { id: 'ultrafast', name: 'Ultra Fast', description: '4x' },
    { id: 'future-speed', name: 'Future Speed', description: 'Next' },
  ]);
  assert.equal(declaredEntry?.default_service_tier, 'ultrafast');
  assert.equal(declaredEntry?.additional_speed_tiers, undefined);

  // D37b: controls.serviceTier === false suppresses service_tiers even if model carries stale tiers
  const disabledCatalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: false },
    models: declaredCatalog.models,
  };
  const disabledSpecs = collectProxyModelSpecs(resolved, disabledCatalog);
  const disabledHybrid = synthesizeHybridCodexCatalog(bundled, disabledSpecs);
  const disabledEntry = disabledHybrid.payload.models.find((m) => m.slug === 'gpt-5.4');
  assert.equal(disabledEntry?.service_tiers, undefined);
  assert.equal(disabledEntry?.default_service_tier, undefined);
  assert.equal(disabledEntry?.additional_speed_tiers, undefined);

  // D38: proxy omits serviceTiers -> bundled service_tiers & additional_speed_tiers are stripped
  const plainSpecs = collectProxyModelSpecs(resolved, {
    controls: { model: true, effort: true },
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4 Plain', efforts: [] }],
  });
  const plainHybrid = synthesizeHybridCodexCatalog(bundled, plainSpecs);
  const plainEntry = plainHybrid.payload.models.find((m) => m.slug === 'gpt-5.4');
  assert.equal(plainEntry?.service_tiers, undefined);
  assert.equal(plainEntry?.default_service_tier, undefined);
  assert.equal(plainEntry?.additional_speed_tiers, undefined);
});

test('D39 & D40: malformed/undeclared tiers and undeclared proxy default reject with 0 write RPCs, and native null clears stale in-memory tier', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-tier-d39-d40-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const writeRpcs: string[] = [];
  let nativeThreadServiceTier: string | null | undefined = 'ultrafast';

  const nativeRpc: CodexRpc = {
    observe() {
      return () => {};
    },
    async request(method, rawParams = {}) {
      const params = rawParams as Record<string, unknown>;
      if (method === 'model/list') {
        return {
          data: [
            {
              model: 'gpt-6.4',
              displayName: 'GPT-6.4',
              supportedReasoningEfforts: [],
              serviceTiers: [{ id: 'ultrafast', name: 'Ultra Fast', description: '' }],
            },
            {
              model: 'gpt-plain',
              displayName: 'GPT-Plain',
              supportedReasoningEfforts: [],
              serviceTiers: [],
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') return { data: ['t-native'] };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') {
        return {
          thread: {
            id: String(params.threadId),
            cwd: home,
            preview: 'native',
            updatedAt: 100,
            status: { type: 'idle' },
            historyMode: 'paginated',
            model: 'gpt-6.4',
            ...(nativeThreadServiceTier !== undefined && { serviceTier: nativeThreadServiceTier }),
            turns: [],
          },
        };
      }
      if (
        method === 'thread/start' ||
        method === 'thread/fork' ||
        method === 'thread/resume' ||
        method === 'turn/start'
      ) {
        writeRpcs.push(method);
        return method === 'turn/start'
          ? { turn: { id: 'turn-1' } }
          : {
              thread: {
                id: 't-native',
                cwd: home,
                preview: '',
                updatedAt: 1,
                status: { type: 'idle' },
              },
            };
      }
      throw new Error(`Unexpected native RPC: ${method}`);
    },
  };

  const proxyWriteRpcs: string[] = [];
  const proxyRpc: CodexRpc = {
    observe() {
      return () => {};
    },
    async request(method) {
      proxyWriteRpcs.push(method);
      throw new Error(`Unexpected proxy write RPC: ${method}`);
    },
  };

  const assigned = new Map<string, string>([['t-proxy', 'proxy-tier']]);
  const providers: SessionProviderResolver = {
    assigned: (id) => assigned.get(id),
    list: () => [
      {
        id: 'proxy-tier',
        label: 'Proxy Tier',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast'],
        hasCredentials: true,
      },
    ],
    resolve: async () => ({
      profile: {
        id: 'proxy-tier',
        label: 'Proxy Tier',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
        defaultModel: 'proxy-fast',
        models: ['proxy-fast'],
        hasCredentials: true,
      },
      apiKey: 'secret',
    }),
    remember: async (id, providerId) => {
      assigned.set(id, providerId);
    },
    models: async (): Promise<ReplyModels> => ({
      controls: { model: true, effort: false, serviceTier: true },
      models: [
        {
          id: 'proxy-fast',
          name: 'Proxy Fast',
          isDefault: true,
          efforts: [],
          // Explicitly declares ONLY 'fast' (NOT 'default' and NOT 'ultrafast')
          serviceTiers: [{ id: 'fast', name: 'Fast', description: '' }],
        } as ReplyModelWithServiceTiers,
      ],
    }),
  };

  const adapter = createCodexAdapter({
    home,
    rpc: nativeRpc,
    proxyRpc: async () => proxyRpc,
    providers,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  // D39a: malformed ID on native -> 409, 0 write RPCs
  await assert.rejects(
    adapter.create!(home, 'hi', [], {
      model: 'gpt-6.4',
      serviceTier: 'bad tier!',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  // D39b: undeclared tier on plain native model -> 409, 0 write RPCs
  await assert.rejects(
    adapter.create!(home, 'hi', [], {
      model: 'gpt-plain',
      serviceTier: 'ultrafast',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  assert.equal(writeRpcs.length, 0);

  // D39c: malformed ID on proxy -> 400, 0 write RPCs
  await assert.rejects(
    adapter.create!(home, 'hi', [], {
      provider: 'proxy-tier',
      model: 'proxy-fast',
      serviceTier: 'bad tier!',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 400 },
  );
  // D39d: undeclared 'ultrafast' on proxy -> 409, 0 write RPCs
  await assert.rejects(
    adapter.create!(home, 'hi', [], {
      provider: 'proxy-tier',
      model: 'proxy-fast',
      serviceTier: 'ultrafast',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  // D39e: native 'default' special rule must NOT implicitly pass on proxy when 'default' is undeclared!
  await assert.rejects(
    adapter.create!(home, 'hi', [], {
      provider: 'proxy-tier',
      model: 'proxy-fast',
      serviceTier: 'default',
    } as ReplySettingsWithServiceTier),
    { code: 'reply_settings_invalid', status: 409 },
  );
  assert.equal(proxyWriteRpcs.length, 0);

  // D40: native thread explicitly sets serviceTier: 'ultrafast', then clears to null
  await adapter.send('t-native', 'turn with ultrafast', [], {
    model: 'gpt-6.4',
    serviceTier: 'ultrafast',
  } as ReplySettingsWithServiceTier);
  const beforeClear = await adapter.read('t-native');
  assert.equal(
    (beforeClear.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    'ultrafast',
  );

  nativeThreadServiceTier = null;
  const afterClear = await adapter.read('t-native');
  assert.equal(
    (afterClear.replySelection as ReplySettingsWithServiceTier | undefined)?.serviceTier,
    undefined,
  );
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels, ReplySettings } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import {
  applyNativeDefaultCatalog,
  mergeNativeDefaultForCreate,
  resolveNativeSettingsSelection,
} from '../src/native-settings.ts';
import type { AcpSessionInitResult } from '../src/protocol.ts';
import { seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

const multiCatalog: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini Neon',
      aliases: [
        'gemini-4-neon-low',
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
      ],
      defaultEffort: 'high',
      acceptsImages: true,
      efforts: [
        { id: 'low', description: '' },
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
        { id: 'xhigh', description: '' },
      ],
    },
    {
      id: 'gemini-helium',
      name: 'Gemini Helium',
      aliases: ['gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh'],
      defaultEffort: 'high',
      acceptsImages: true,
      efforts: [
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
        { id: 'xhigh', description: '' },
      ],
    },
    {
      id: 'gemini-4-carbon',
      name: 'Gemini Carbon',
      aliases: ['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'],
      defaultEffort: 'high',
      acceptsImages: true,
      efforts: [
        { id: 'low', description: '' },
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
      ],
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      name: 'Orchestrator (Neon)',
      acceptsImages: true,
      efforts: [],
    },
  ],
};

test('resolveNativeSettingsSelection matches display labels, parenthesized names, and slugs', () => {
  assert.deepEqual(resolveNativeSettingsSelection(multiCatalog.models, 'Gemini Neon (XHigh)'), {
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  assert.deepEqual(resolveNativeSettingsSelection(multiCatalog.models, 'Orchestrator (Neon)'), {
    model: 'gemini-pro-orchestrator-neon',
  });
  assert.deepEqual(resolveNativeSettingsSelection(multiCatalog.models, 'gemini-helium-medium'), {
    model: 'gemini-helium',
    effort: 'medium',
  });
  assert.deepEqual(resolveNativeSettingsSelection(multiCatalog.models, 'gemini-4-neon'), {
    model: 'gemini-4-neon',
  });
  // Unsupported effort on a known model drops only the effort.
  assert.deepEqual(resolveNativeSettingsSelection(multiCatalog.models, 'Gemini Carbon (XHigh)'), {
    model: 'gemini-4-carbon',
  });
  // Unknown model fails closed to undefined.
  assert.equal(
    resolveNativeSettingsSelection(multiCatalog.models, 'Unknown Model (High)'),
    undefined,
  );
});

test('applyNativeDefaultCatalog updates current and target model defaultEffort only', () => {
  const updated = applyNativeDefaultCatalog(multiCatalog, 'Gemini Neon (XHigh)');
  assert.deepEqual(updated.current, { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(updated.models.find((m) => m.id === 'gemini-4-neon')?.defaultEffort, 'xhigh');
  assert.equal(updated.models.find((m) => m.id === 'gemini-helium')?.defaultEffort, 'high');

  // Switching to a model with no efforts clears any stale current.effort.
  const orchestrator = applyNativeDefaultCatalog(updated, 'Orchestrator (Neon)');
  assert.deepEqual(orchestrator.current, { model: 'gemini-pro-orchestrator-neon' });
});

test('mergeNativeDefaultForCreate fills omitted fields without overriding explicit choices', () => {
  assert.deepEqual(mergeNativeDefaultForCreate(multiCatalog, undefined, 'Gemini Neon (XHigh)'), {
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  // Explicit model matching native default inherits native effort.
  assert.deepEqual(
    mergeNativeDefaultForCreate(multiCatalog, { model: 'gemini-4-neon' }, 'Gemini Neon (XHigh)'),
    { model: 'gemini-4-neon', effort: 'xhigh' },
  );
  // Explicit model + explicit effort wins over settings.json.
  assert.deepEqual(
    mergeNativeDefaultForCreate(
      multiCatalog,
      { model: 'gemini-4-neon', effort: 'low' },
      'Gemini Neon (XHigh)',
    ),
    { model: 'gemini-4-neon', effort: 'low' },
  );
  // Explicit different model does not inherit another model's effort.
  assert.deepEqual(
    mergeNativeDefaultForCreate(multiCatalog, { model: 'gemini-4-carbon' }, 'Gemini Neon (XHigh)'),
    { model: 'gemini-4-carbon' },
  );
  // Effort-only override keeps native default model if compatible.
  assert.deepEqual(
    mergeNativeDefaultForCreate(multiCatalog, { effort: 'medium' }, 'Gemini Neon (XHigh)'),
    { model: 'gemini-4-neon', effort: 'medium' },
  );
});

test('createModels reflects live settings.json changes and create() applies native default over ACP', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-native-settings-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(profile, 'settings.json'), JSON.stringify({ model: 'Gemini Neon (XHigh)' }));

  const acpInit = (sessionId: string) => ({
    sessionId,
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
        { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
        { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
      ],
    },
    modes: { currentModeId: 'default', availableModes: [] },
    configOptions: [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'gemini-helium', name: 'Gemini Helium' },
          { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
        ],
      },
    ],
  });

  const { rpc, calls } = mockRpc((method, params) => {
    if (method === 'session/new') {
      return acpInit(randomUUID());
    }
    if (method === 'session/fork') {
      return acpInit(randomUUID());
    }
    if (method === 'session/set_config_option') {
      if (params.configId === 'model' && params.value === 'gemini-helium') {
        return {
          configOptions: [
            {
              id: 'model',
              currentValue: 'gemini-helium',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-helium', name: 'Gemini Helium' },
                { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
              ],
            },
            {
              id: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      return {};
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => multiCatalog,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // 1. createModels reads settings.json live.
  const firstCatalog = await adapter.createModels!(work);
  assert.deepEqual(firstCatalog.current, { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(firstCatalog.models.find((m) => m.id === 'gemini-4-neon')?.defaultEffort, 'xhigh');

  // Updating settings.json is reflected immediately on next createModels call.
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ model: 'Gemini Neon (Low)' }));
  const secondCatalog = await adapter.createModels!(work);
  assert.deepEqual(secondCatalog.current, { model: 'gemini-4-neon', effort: 'low' });

  // Restore XHigh for create() tests.
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ model: 'Gemini Neon (XHigh)' }));

  // 2. create() with no explicit settings upgrades ACP's default `high` to `xhigh`.
  calls.length = 0;
  const created1 = await adapter.create!(work, 'Hello native default');
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'xhigh',
    ),
  );
  assert.ok(
    !calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model'),
  );

  // 3. create() with explicit effort wins over settings.json.
  calls.length = 0;
  await adapter.create!(work, 'Explicit low', [], { model: 'gemini-4-neon', effort: 'low' });
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'low',
    ),
  );
  assert.ok(
    !calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'xhigh',
    ),
  );

  // 4. create() when settings.json points to another model + effort switches both.
  await writeFile(
    join(profile, 'settings.json'),
    JSON.stringify({ model: 'Gemini Helium (Medium)' }),
  );
  calls.length = 0;
  await adapter.create!(work, 'Use helium medium');
  const configCalls = calls
    .filter((c) => c.method === 'session/set_config_option')
    .map((c) => [c.params.configId, c.params.value]);
  assert.deepEqual(configCalls, [
    ['model', 'gemini-helium'],
    ['thought_level', 'medium'],
  ]);

  // 5. Fork inherits the source's XHigh even though settings.json now says Helium Medium.
  calls.length = 0;
  await adapter.fork!(created1.nativeId, { text: 'Fork it' });
  assert.deepEqual(configChanges(calls), [['thought_level', 'xhigh']]);
});

function configChanges(calls: ReturnType<typeof mockRpc>['calls']) {
  return calls
    .filter((c) => c.method === 'session/set_config_option')
    .map((c) => [c.params.configId, c.params.value]);
}

const availableModels = [
  { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
  { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
  { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
  { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
  { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
  { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
];

test('transport rotation preserves XHigh across a mid-resume config update', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-rotate-settings-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const first = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId, models: { currentModelId: 'gemini-4-neon-xhigh', availableModels } };
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    throw new Error('Unexpected RPC method: ' + method);
  });
  const second = mockRpc((method, _params, emit) => {
    if (method === 'session/resume') {
      const configOptions = [
        {
          id: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Neon' }],
        },
        { id: 'thought_level', currentValue: 'high' },
      ];
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions } },
      });
      return { sessionId, models: { currentModelId: 'gemini-4-neon-high', availableModels } };
    }
    if (method === 'session/set_config_option') return {};
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    throw new Error('Unexpected RPC method: ' + method);
  });
  const transports = [first.rpc, second.rpc];
  const adapter = createAgyAdapter({
    profile,
    maxSessionsPerTransport: 1,
    connectRpc: async () => transports.shift()!,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await adapter.create!(profile, 'Start with XHigh');
  await adapter.send(sessionId, 'Continue');
  assert.deepEqual(
    second.calls.map((call) => call.method),
    ['session/resume', 'session/set_config_option', 'session/prompt'],
  );
  assert.deepEqual(configChanges(second.calls), [['thought_level', 'xhigh']]);
});

test('cold resume and fork restore transcript settings subject to the live catalog and overrides', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-cold-settings-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await writeFile(
    join(profile, 'settings.json'),
    JSON.stringify({ model: 'Gemini Carbon (High)' }),
  );
  const neon = randomUUID();
  const helium = randomUUID();
  seedSummaryDb(
    profile,
    [neon, helium].map((id) => ({
      id,
      cwd: profile,
      title: 'Source',
      updatedAt: '2026-12-24 06:00:00+00:00',
    })),
  );
  for (const [id, model] of [
    [neon, 'gemini-4-neon-xhigh'],
    [helium, 'gemini-helium-xhigh'],
  ]) {
    const logs = join(profile, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    const rows = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Initial turn' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model, content: 'Reply' },
    ];
    await writeFile(
      join(logs, 'transcript_full.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  }

  const reset = { currentModelId: 'gemini-4-neon-high', availableModels };
  async function check(
    name: string,
    id: string,
    expected: string[][],
    {
      settings,
      fork,
      fullAccess,
      init = { models: reset },
    }: {
      settings?: ReplySettings;
      fork?: boolean;
      fullAccess?: boolean;
      init?: AcpSessionInitResult;
    } = {},
  ) {
    await t.test(name, async (t) => {
      const { rpc, calls } = mockRpc((method) => {
        if (method === (fork ? 'session/fork' : 'session/resume')) {
          return { sessionId: fork ? randomUUID() : id, ...init };
        }
        if (method === 'session/set_config_option' || method === 'session/close') return {};
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        throw new Error('Unexpected RPC method: ' + method);
      });
      const adapter = createAgyAdapter({
        profile,
        rpc,
        watchFiles: false,
        listModels: async () => multiCatalog,
        checkWriters: async () => new Set(),
      });
      t.after(() => adapter.close?.());
      if (fullAccess) await adapter.setPermissionMode!(id, 'full-access');
      if (fork) await adapter.fork!(id, { settings });
      else await adapter.send(id, 'Continue', [], settings);
      assert.deepEqual(configChanges(calls), expected);
    });
  }

  const xhigh = [['thought_level', 'xhigh']];
  const medium = [['thought_level', 'medium']];
  const switchToHelium = [['model', 'gemini-helium']];
  const restoreHelium = [...switchToHelium, ...xhigh];
  await check('Neon XHigh', neon, xhigh);
  await check('permission-only entry', neon, xhigh, { fullAccess: true });
  await check('Helium XHigh', helium, restoreHelium);
  await check('already XHigh', neon, [], {
    init: { models: { ...reset, currentModelId: 'gemini-4-neon-xhigh' } },
  });
  await check('no model information', helium, [], { init: {} });
  const noHelium = availableModels.filter((m) => !m.modelId.startsWith('gemini-helium'));
  await check('retired model', helium, [], {
    init: { models: { ...reset, availableModels: noHelium } },
  });
  const noXhigh = availableModels.filter((m) => m.modelId !== 'gemini-helium-xhigh');
  await check('retired effort', helium, switchToHelium, {
    init: { models: { ...reset, availableModels: noXhigh } },
  });
  await check('same model', neon, xhigh, { settings: { model: 'gemini-4-neon' } });
  for (const model of ['gemini-4-carbon', 'gemini-pro-orchestrator-neon']) {
    await check('switch to ' + model, neon, [['model', model]], { settings: { model } });
  }
  await check('alias', neon, medium, { settings: { model: 'gemini-4-neon-medium' } });
  await check('effort only', helium, [...switchToHelium, ...medium], {
    settings: { effort: 'medium' },
  });
  await check('fork inherits Helium XHigh', helium, restoreHelium, { fork: true });
  await check('fork overrides both', helium, medium, {
    fork: true,
    settings: { model: 'gemini-4-neon', effort: 'medium' },
  });
  const configOptions = [
    {
      id: 'model',
      currentValue: 'gemini-4-neon',
      options: multiCatalog.models.map(({ id, name }) => ({ value: id, name })),
    },
    {
      id: 'thought_level',
      currentValue: 'high',
      options: multiCatalog.models[0].efforts.map(({ id }) => ({ value: id, name: id })),
    },
  ];
  await check('configOptions only retains aliases', neon, medium, {
    init: { configOptions },
    settings: { model: 'gemini-4-neon-medium' },
  });
  await check(
    'configOptions only omits non-current efforts',
    helium,
    [...switchToHelium, ...medium],
    {
      fork: true,
      init: { configOptions },
      settings: { effort: 'medium' },
    },
  );
});

test('configOptions-only resume and fork validate effort against live model-switch options', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-partial-config-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const neon = randomUUID();
  const helium = randomUUID();
  seedSummaryDb(
    profile,
    [neon, helium].map((id) => ({
      id,
      cwd: profile,
      title: 'Partial',
      updatedAt: '2026-12-24 06:00:00+00:00',
    })),
  );
  for (const [id, model] of [
    [neon, 'gemini-4-neon-xhigh'],
    [helium, 'gemini-helium-xhigh'],
  ]) {
    const logs = join(profile, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, 'transcript_full.jsonl'),
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Initial' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model, content: 'Reply' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
  }

  const modelOptions = multiCatalog.models.map(({ id, name }) => ({ value: id, name }));
  const neonConfigOptions = (efforts: string[]) => [
    { id: 'model', currentValue: 'gemini-4-neon', options: modelOptions },
    {
      id: 'thought_level',
      currentValue: 'high',
      options: efforts.map((id) => ({ value: id, name: id })),
    },
  ];
  const heliumConfigOptions = (currentEffort: string, efforts: string[]) => [
    { id: 'model', currentValue: 'gemini-helium', options: modelOptions },
    {
      id: 'thought_level',
      currentValue: currentEffort,
      options: efforts.map((id) => ({ value: id, name: id })),
    },
  ];

  await t.test(
    'cold empty cache restores Helium XHigh from live switch configOptions',
    async (t) => {
      const { rpc, calls } = mockRpc((method, params) => {
        if (method === 'session/resume') {
          return {
            sessionId: helium,
            configOptions: neonConfigOptions(['low', 'medium', 'high', 'xhigh']),
          };
        }
        if (method === 'session/set_config_option') {
          if (params.configId === 'model' && params.value === 'gemini-helium') {
            return { configOptions: heliumConfigOptions('medium', ['medium', 'high', 'xhigh']) };
          }
          return {};
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        throw new Error('Unexpected RPC method: ' + method);
      });
      const adapter = createAgyAdapter({
        profile,
        rpc,
        watchFiles: false,
        checkWriters: async () => new Set(),
      });
      t.after(() => adapter.close?.());
      await adapter.send(helium, 'Continue');
      assert.deepEqual(configChanges(calls), [
        ['model', 'gemini-helium'],
        ['thought_level', 'xhigh'],
      ]);
    },
  );

  await t.test(
    'stale cache skips retired preserved XHigh when live switch only supports High',
    async (t) => {
      for (const fork of [false, true]) {
        const { rpc, calls } = mockRpc((method, params) => {
          if (method === (fork ? 'session/fork' : 'session/resume')) {
            return {
              sessionId: fork ? randomUUID() : helium,
              configOptions: neonConfigOptions(['low', 'medium', 'high', 'xhigh']),
            };
          }
          if (method === 'session/set_config_option') {
            if (params.configId === 'model' && params.value === 'gemini-helium') {
              return { configOptions: heliumConfigOptions('high', ['medium', 'high']) };
            }
            throw new Error('Server rejects unsupported effort');
          }
          if (method === 'session/load') {
            return { sessionId: String(params.sessionId) };
          }
          if (method === 'session/prompt' || method === 'session/close') {
            return { stopReason: 'end_turn' };
          }
          throw new Error('Unexpected RPC method: ' + method);
        });
        const adapter = createAgyAdapter({
          profile,
          rpc,
          watchFiles: false,
          listModels: async () => multiCatalog,
          checkWriters: async () => new Set(),
        });
        t.after(() => adapter.close?.());
        // Prime model cache via createModels
        await adapter.createModels!(profile);
        if (fork) await adapter.fork!(helium, {});
        else await adapter.send(helium, 'Continue');
        assert.deepEqual(configChanges(calls), [['model', 'gemini-helium']]);
      }
    },
  );

  await t.test(
    'explicit retired alias is rejected against live configOptions instead of sent',
    async (t) => {
      const { rpc, calls } = mockRpc((method) => {
        if (method === 'session/resume') {
          return { sessionId: neon, configOptions: neonConfigOptions(['low', 'medium', 'high']) };
        }
        if (method === 'session/set_config_option') {
          throw new Error('Must not send retired effort');
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        throw new Error('Unexpected RPC method: ' + method);
      });
      const adapter = createAgyAdapter({
        profile,
        rpc,
        watchFiles: false,
        listModels: async () => multiCatalog,
        checkWriters: async () => new Set(),
      });
      t.after(() => adapter.close?.());
      await assert.rejects(
        () => adapter.send(neon, 'Use retired alias', [], { model: 'gemini-4-neon-xhigh' }),
        { code: 'reply_settings_invalid', status: 409 },
      );
      assert.deepEqual(configChanges(calls), []);
    },
  );
});

test('restoring a model without efforts clears stale effort so succession create() succeeds', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-no-effort-model-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const orch = randomUUID();
  seedSummaryDb(profile, [
    { id: orch, cwd: profile, title: 'Orchestrator', updatedAt: '2026-12-24 06:00:00+00:00' },
  ]);
  const logs = join(profile, 'brain', orch, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(
    join(logs, 'transcript_full.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Initial' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-pro-orchestrator-neon',
        content: 'Reply',
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  for (const returnConfigOptions of [true, false]) {
    await t.test(
      `set_config_option returns ${returnConfigOptions ? 'configOptions' : 'empty'}`,
      async (t) => {
        const { rpc } = mockRpc((method, params) => {
          if (
            method === 'session/resume' ||
            method === 'session/fork' ||
            method === 'session/new'
          ) {
            return {
              sessionId: method === 'session/resume' ? orch : randomUUID(),
              models: { currentModelId: 'gemini-4-neon-high', availableModels },
            };
          }
          if (method === 'session/set_config_option') {
            if (returnConfigOptions && params.configId === 'model') {
              return {
                configOptions: [
                  {
                    id: 'model',
                    currentValue: String(params.value),
                    options: multiCatalog.models.map(({ id, name }) => ({ value: id, name })),
                  },
                ],
              };
            }
            return {};
          }
          if (method === 'session/load') {
            return { sessionId: String(params.sessionId) };
          }
          if (method === 'session/prompt' || method === 'session/close') {
            return { stopReason: 'end_turn' };
          }
          throw new Error('Unexpected RPC method: ' + method);
        });
        const adapter = createAgyAdapter({
          profile,
          rpc,
          watchFiles: false,
          listModels: async () => multiCatalog,
          checkWriters: async () => new Set(),
        });
        t.after(() => adapter.close?.());

        await adapter.send(orch, 'Continue');
        const detail = await adapter.read(orch);
        assert.equal(detail.replySelection?.model, 'gemini-pro-orchestrator-neon');
        assert.equal(detail.replySelection?.effort, undefined);

        // Inheriting replySelection into create() (as succession does) must pass validation.
        await adapter.create!(profile, 'Handover', [], detail.replySelection);

        // Zero-prompt fork also drops stale effort.
        const forked = await adapter.fork!(orch, {});
        const forkedDetail = await adapter.read(forked.nativeId);
        assert.equal(forkedDetail.replySelection?.model, 'gemini-pro-orchestrator-neon');
        assert.equal(forkedDetail.replySelection?.effort, undefined);
      },
    );
  }
});

test('mid-resume config_option_update with bare session/resume response still restores XHigh', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-bare-resume-notice-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const first = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId, models: { currentModelId: 'gemini-4-neon-xhigh', availableModels } };
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    throw new Error('Unexpected RPC method: ' + method);
  });
  const second = mockRpc((method, _params, emit) => {
    if (method === 'session/resume') {
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Neon' }],
              },
              { id: 'thought_level', currentValue: 'high' },
            ],
          },
        },
      });
      return { sessionId };
    }
    if (method === 'session/set_config_option') return {};
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    throw new Error('Unexpected RPC method: ' + method);
  });
  const transports = [first.rpc, second.rpc];
  const adapter = createAgyAdapter({
    profile,
    maxSessionsPerTransport: 1,
    connectRpc: async () => transports.shift()!,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await adapter.create!(profile, 'Start with XHigh');
  await adapter.send(sessionId, 'Continue');
  assert.deepEqual(configChanges(second.calls), [['thought_level', 'xhigh']]);
});

test('full availableModels fallback survives a partial model-switch configOptions response', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-partial-switch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const helium = randomUUID();
  seedSummaryDb(profile, [
    { id: helium, cwd: profile, title: 'Helium', updatedAt: '2026-12-24 06:00:00+00:00' },
  ]);
  const logs = join(profile, 'brain', helium, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(
    join(logs, 'transcript_full.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Initial' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-helium-xhigh',
        content: 'Reply',
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  for (const fork of [false, true]) {
    await t.test(fork ? 'fork' : 'send', async (t) => {
      const { rpc, calls } = mockRpc((method, params) => {
        if (method === (fork ? 'session/fork' : 'session/resume')) {
          return {
            sessionId: fork ? randomUUID() : helium,
            models: { currentModelId: 'gemini-4-neon-high', availableModels },
          };
        }
        if (method === 'session/set_config_option') {
          if (params.configId === 'model' && params.value === 'gemini-helium') {
            return {
              configOptions: [
                {
                  id: 'model',
                  currentValue: 'gemini-helium',
                  options: multiCatalog.models.map(({ id, name }) => ({ value: id, name })),
                },
                // Live switch response reports currentValue without enumerating effort options.
                { id: 'thought_level', currentValue: 'high' },
              ],
            };
          }
          return {};
        }
        if (method === 'session/prompt' || method === 'session/close') {
          return { stopReason: 'end_turn' };
        }
        throw new Error('Unexpected RPC method: ' + method);
      });
      const adapter = createAgyAdapter({
        profile,
        rpc,
        watchFiles: false,
        checkWriters: async () => new Set(),
      });
      t.after(() => adapter.close?.());
      if (fork) await adapter.fork!(helium, {});
      else await adapter.send(helium, 'Continue');
      assert.deepEqual(configChanges(calls), [
        ['model', 'gemini-helium'],
        ['thought_level', 'xhigh'],
      ]);
    });
  }
});

test('bare session/resume uses live config_option_update options both to skip retired efforts and restore on cold cache', async (t) => {
  await t.test('stale cache skips retired XHigh when notice only offers High', async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'agy-bare-notice-retired-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const sessionId = randomUUID();
    const first = mockRpc((method) => {
      if (method === 'session/new') {
        return { sessionId, models: { currentModelId: 'gemini-4-neon-xhigh', availableModels } };
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      throw new Error('Unexpected RPC method: ' + method);
    });
    const second = mockRpc((method, _params, emit) => {
      if (method === 'session/resume') {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  id: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'thought_level',
                  currentValue: 'high',
                  options: [{ value: 'high', name: 'High' }],
                },
              ],
            },
          },
        });
        return { sessionId };
      }
      if (method === 'session/set_config_option') {
        throw new Error('Must not send retired XHigh');
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      throw new Error('Unexpected RPC method: ' + method);
    });
    const transports = [first.rpc, second.rpc];
    const adapter = createAgyAdapter({
      profile,
      maxSessionsPerTransport: 1,
      connectRpc: async () => transports.shift()!,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());

    await adapter.create!(profile, 'Start with XHigh');
    await adapter.send(sessionId, 'Continue');
    assert.deepEqual(configChanges(second.calls), []);
    assert.ok(second.calls.some((c) => c.method === 'session/prompt'));
  });

  await t.test('empty cache restores XHigh when notice explicitly offers XHigh', async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'agy-bare-notice-cold-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const neon = randomUUID();
    seedSummaryDb(profile, [
      { id: neon, cwd: profile, title: 'Neon', updatedAt: '2026-12-24 06:00:00+00:00' },
    ]);
    const logs = join(profile, 'brain', neon, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, 'transcript_full.jsonl'),
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Initial' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-xhigh',
          content: 'Reply',
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const { rpc, calls } = mockRpc((method, _params, emit) => {
      if (method === 'session/resume') {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: neon,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  id: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'thought_level',
                  currentValue: 'high',
                  options: [
                    { value: 'high', name: 'High' },
                    { value: 'xhigh', name: 'XHigh' },
                  ],
                },
              ],
            },
          },
        });
        return { sessionId: neon };
      }
      if (method === 'session/set_config_option') return {};
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      throw new Error('Unexpected RPC method: ' + method);
    });
    const adapter = createAgyAdapter({
      profile,
      rpc,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());

    await adapter.send(neon, 'Continue');
    assert.deepEqual(configChanges(calls), [['thought_level', 'xhigh']]);
  });
});

test('unloaded send and fork validate effort-only overrides against transcript lastReplyModel', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-unloaded-effort-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const neonSid = randomUUID();
  const carbonSid = randomUUID();
  seedSummaryDb(profile, [
    { id: neonSid, cwd: work, title: 'Neon Chat', updatedAt: '2026-12-24 06:00:00+00:00' },
    { id: carbonSid, cwd: work, title: 'Carbon Chat', updatedAt: '2026-12-24 06:01:00+00:00' },
  ]);

  async function writeTranscript(sid: string, model: string) {
    const logs = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    const rows = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-24T06:00:00Z',
        content: '<USER_REQUEST>\nInitial turn\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T06:00:01Z',
        model,
        content: 'Initial reply',
      },
    ];
    await writeFile(
      join(logs, 'transcript_full.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  }
  await writeTranscript(neonSid, 'gemini-4-neon-high');
  await writeTranscript(carbonSid, 'gemini-4-carbon-high');

  const createTestAdapter = () => {
    const { rpc, calls } = mockRpc((method, params) => {
      if (method === 'session/resume' || method === 'session/fork') {
        const isCarbon = params.sessionId === carbonSid;
        const baseModel = isCarbon ? 'gemini-4-carbon' : 'gemini-4-neon';
        return {
          sessionId: method === 'session/fork' ? randomUUID() : String(params.sessionId),
          models: {
            currentModelId: `${baseModel}-high`,
            availableModels: [
              { modelId: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
              { modelId: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
              { modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
              { modelId: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
              { modelId: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
              { modelId: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
            ],
          },
          modes: { currentModeId: 'default', availableModes: [] },
          configOptions: [
            {
              id: 'model',
              currentValue: baseModel,
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
              ],
            },
            {
              id: 'thought_level',
              currentValue: 'high',
              options: isCarbon
                ? [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ]
                : [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                    { value: 'xhigh', name: 'XHigh' },
                  ],
            },
          ],
        };
      }
      if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      if (method === 'session/close') return {};
      throw new Error('Unexpected RPC method: ' + method);
    });
    const adapter = createAgyAdapter({
      profile,
      rpc,
      watchFiles: false,
      listModels: async () => multiCatalog,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());
    return { adapter, calls };
  };

  // 1. No settings.json + full-access toggled before resume: readDetail preserves transcript model
  // and send() with effort-only `{ effort: 'xhigh' }` validates against neonSid's lastReplyModel.
  {
    const { adapter, calls } = createTestAdapter();
    await adapter.setPermissionMode!(neonSid, 'full-access');
    const detail = await adapter.read(neonSid);
    assert.equal(detail.replySelection?.permissionMode, 'full-access');
    assert.ok(detail.replySelection?.model);

    await adapter.send(neonSid, 'Upgrade to xhigh', [], { effort: 'xhigh' });
    assert.deepEqual(
      calls
        .filter((c) => c.method === 'session/set_config_option')
        .map((c) => [c.params.configId, c.params.value]),
      [['thought_level', 'xhigh']],
    );
  }

  // 2. settings.json points to Gemini Carbon (no xhigh), yet unloaded Neon session still allows
  // effort-only `xhigh` on both send() and fork().
  await writeFile(
    join(profile, 'settings.json'),
    JSON.stringify({ model: 'Gemini Carbon (High)' }),
  );
  {
    const { adapter, calls } = createTestAdapter();
    await adapter.fork!(neonSid, { text: 'Fork with xhigh', settings: { effort: 'xhigh' } });
    assert.deepEqual(
      calls
        .filter((c) => c.method === 'session/set_config_option')
        .map((c) => [c.params.configId, c.params.value]),
      [['thought_level', 'xhigh']],
    );

    calls.length = 0;
    await adapter.send(neonSid, 'Send with xhigh', [], { effort: 'xhigh' });
    assert.deepEqual(
      calls
        .filter((c) => c.method === 'session/set_config_option')
        .map((c) => [c.params.configId, c.params.value]),
      [['thought_level', 'xhigh']],
    );
  }

  // 3. settings.json points to Gemini Neon (XHigh), yet unloaded Carbon session rejects `xhigh`
  // on both send() and fork() instead of falsely validating against settings.json.
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ model: 'Gemini Neon (XHigh)' }));
  {
    const { adapter } = createTestAdapter();
    await assert.rejects(
      () => adapter.send(carbonSid, 'Unsupported xhigh', [], { effort: 'xhigh' }),
      { code: 'reply_settings_invalid', status: 409 },
    );
    await assert.rejects(
      () => adapter.fork!(carbonSid, { text: 'Unsupported fork', settings: { effort: 'xhigh' } }),
      { code: 'reply_settings_invalid', status: 409 },
    );
  }
});

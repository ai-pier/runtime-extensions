import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import {
  applyNativeDefaultCatalog,
  mergeNativeDefaultForCreate,
  resolveNativeSettingsSelection,
} from '../src/native-settings.ts';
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

  // 5. fork() does NOT overwrite the forked session with settings.json.
  calls.length = 0;
  await adapter.fork!(created1.nativeId, { text: 'Fork it' });
  assert.ok(!calls.some((c) => c.method === 'session/set_config_option'));
});

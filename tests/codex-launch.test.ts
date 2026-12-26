import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { inspect } from 'node:util';
import { createCodexLaunchPreset } from '../packages/codex-runtime/launch.js';
import type {
  CodexLaunchSelection,
  CodexLaunchMaterial,
} from '../packages/codex-runtime/launch.d.ts';

const fixtureGateway = {
  mode: 'override',
  model: 'fixture-model',
  providerId: 'fixtureGateway',
  providerName: 'Fixture Gateway',
  baseUrl: 'https://gateway.example/v1',
  wireApi: 'responses',
  apiKeyEnv: 'FIXTURE_API_KEY',
  requiresOpenAiAuth: false,
  supportsWebSockets: false,
  disableFeature: 'shell_snapshot',
  publicHeaders: { 'X-Fixture-Plan': '0', 'x-source': 'integration-fixture' },
} as const;
const native = { mode: 'native' } as const;

test('a host can select native, override and restore its default for successive launches', () => {
  const installed = createCodexLaunchPreset();
  assert.deepEqual(installed.prepare(), { clientArgs: [], childOnlyEnv: {} });
  const preset = createCodexLaunchPreset(fixtureGateway);
  const credentials = { apiKey: 'fixture-key' };
  const chosen = preset.prepare(undefined, credentials);
  // A provider override is passed as an argument vector.
  assert.deepEqual(chosen.clientArgs, [
    '--disable',
    'shell_snapshot',
    '-c',
    'model_provider="fixtureGateway"',
    '-c',
    'model="fixture-model"',
    '-c',
    'model_providers.fixtureGateway.name="Fixture Gateway"',
    '-c',
    'model_providers.fixtureGateway.base_url="https://gateway.example/v1"',
    '-c',
    'model_providers.fixtureGateway.wire_api="responses"',
    '-c',
    'model_providers.fixtureGateway.env_key="FIXTURE_API_KEY"',
    '-c',
    'model_providers.fixtureGateway.requires_openai_auth=false',
    '-c',
    'model_providers.fixtureGateway.supports_websockets=false',
    '-c',
    'model_providers.fixtureGateway.http_headers={ "X-Fixture-Plan" = "0", "x-source" = "integration-fixture" }',
  ]);
  assert.deepEqual(Object.entries(chosen.childOnlyEnv), [['FIXTURE_API_KEY', 'fixture-key']]);
  assert.ok(
    ![JSON.stringify(chosen), inspect(chosen), ...chosen.clientArgs].some((value) =>
      value.includes(credentials.apiKey),
    ),
  );
  assert.deepEqual(preset.prepare(native), installed.prepare());
  assert.deepEqual(preset.prepare(undefined, { apiKey: 'rotated' }).clientArgs, chosen.clientArgs);
  const explicit = installed.prepare(fixtureGateway, credentials);
  assert.deepEqual(explicit.clientArgs, chosen.clientArgs);
  explicit.clientArgs.pop();
  assert.deepEqual(installed.prepare(fixtureGateway, credentials).clientArgs, chosen.clientArgs);
});

test('reject mixed modes, unsupported launcher flags and misplaced credential fields', () => {
  const preset = createCodexLaunchPreset();
  const bad = (value: unknown) => value as CodexLaunchSelection;
  for (const invalid of [
    { mode: 'native', model: 'ignored' },
    { ...fixtureGateway, args: ['--listen', 'stdio://'] },
    { ...fixtureGateway, providerId: 'team.model' },
    { ...fixtureGateway, apiKeyEnv: 'NODE_OPTIONS' },
    { ...fixtureGateway, publicHeaders: { Authorization: 'secret-fixture' } },
    { ...fixtureGateway, baseUrl: 'https://user:secret-fixture@example.com' },
    { ...fixtureGateway, publicHeaders: { Foo: 'a', foo: 'b' } },
    { ...fixtureGateway, requestMaxRetries: -1 },
  ])
    assert.throws(
      () => preset.prepare(bad(invalid), { apiKey: 'secret-fixture' }),
      (error) => error instanceof TypeError && !error.message.includes('secret-fixture'),
    );
  assert.throws(() => preset.prepare(native, { apiKey: 'secret-fixture' }));
  assert.throws(() => preset.prepare(fixtureGateway), /credentials/);
  const custom = preset.prepare(
    {
      ...fixtureGateway,
      modelCatalogUrl: 'http://127.0.0.1/v1/models',
      requestMaxRetries: 0,
      streamMaxRetries: 0,
    },
    { apiKey: 'key' },
  );
  assert.ok(
    custom.clientArgs.includes(
      'model_providers.fixtureGateway.model_catalog_url="http://127.0.0.1/v1/models"',
    ),
  );
  assert.ok(custom.clientArgs.includes('model_providers.fixtureGateway.stream_max_retries=0'));
});

test('disableApps emits -c features.apps=false on override, rejects invalid values, and leaves native untouched', () => {
  const preset = createCodexLaunchPreset();
  const bad = (value: unknown) => value as CodexLaunchSelection;

  const disabled = preset.prepare({ ...fixtureGateway, disableApps: true }, { apiKey: 'key' });
  const flagIndex = disabled.clientArgs.indexOf('features.apps=false');
  assert.ok(flagIndex > 0, 'expected features.apps=false in clientArgs');
  assert.equal(disabled.clientArgs[flagIndex - 1], '-c');
  assert.equal(disabled.clientArgs.includes('apps'), false);

  const explicitFalse = preset.prepare(
    { ...fixtureGateway, disableApps: false },
    { apiKey: 'key' },
  );
  assert.equal(explicitFalse.clientArgs.includes('features.apps=false'), false);

  const omitted = preset.prepare(fixtureGateway, { apiKey: 'key' });
  assert.equal(omitted.clientArgs.includes('features.apps=false'), false);

  const nativeLaunch = preset.prepare(native);
  assert.equal(nativeLaunch.clientArgs.includes('features.apps=false'), false);
  assert.deepEqual(nativeLaunch.clientArgs, []);

  for (const invalidValue of ['true', 'false', 1, 0, null, {}]) {
    assert.throws(
      () =>
        preset.prepare(bad({ ...fixtureGateway, disableApps: invalidValue }), {
          apiKey: 'secret-fixture',
        }),
      (error) =>
        error instanceof TypeError &&
        error.message === 'Invalid Codex launch disableApps' &&
        !error.message.includes('secret-fixture'),
    );
  }
  assert.throws(
    () => preset.prepare(bad({ mode: 'native', disableApps: true })),
    (error) =>
      error instanceof TypeError && error.message === 'Invalid Codex launch native selection',
  );
});

test('modelCatalogJson, remoteCompaction, and modelContextWindow emit validated overrides and fail closed on invalid input', () => {
  const preset = createCodexLaunchPreset();
  const bad = (value: unknown) => value as CodexLaunchSelection;
  const catalogPath = join(tmpdir(), 'pier-clean-catalog.json');

  const prepared = preset.prepare(
    {
      ...fixtureGateway,
      modelCatalogJson: catalogPath,
      remoteCompaction: 'v2',
      modelContextWindow: 500_000,
    },
    { apiKey: 'secret-fixture' },
  );

  const expectConfigPair = (args: readonly string[], entry: string) => {
    const idx = args.indexOf(entry);
    assert.ok(idx > 0 && args[idx - 1] === '-c', `expected -c ${entry}`);
  };
  expectConfigPair(prepared.clientArgs, `model_catalog_json=${JSON.stringify(catalogPath)}`);
  expectConfigPair(
    prepared.clientArgs,
    'model_providers.fixtureGateway.capabilities.remote_compaction="v2"',
  );
  expectConfigPair(prepared.clientArgs, 'model_context_window=500000');

  for (const invalidCatalog of [
    '',
    '   ',
    ' /tmp/leading-space.json',
    '/tmp/trailing-space.json ',
    'relative/catalog.json',
    './catalog.json',
    '../catalog.json',
    '/tmp/../etc/passwd',
    '/tmp/sub/..',
    '/tmp/sub\\..\\catalog.json',
    '/tmp/bad\nline.json',
    '/tmp/bad\0null.json',
    '/tmp/bad\ttab.json',
    123,
    null,
    {},
  ]) {
    assert.throws(
      () =>
        preset.prepare(bad({ ...fixtureGateway, modelCatalogJson: invalidCatalog }), {
          apiKey: 'secret-fixture',
        }),
      (error) =>
        error instanceof TypeError &&
        error.message === 'Invalid Codex launch modelCatalogJson' &&
        !error.message.includes('secret-fixture'),
    );
  }

  for (const invalidCompaction of ['v1', 'v3', 'V2', '', true, 2, null, {}]) {
    assert.throws(
      () =>
        preset.prepare(bad({ ...fixtureGateway, remoteCompaction: invalidCompaction }), {
          apiKey: 'secret-fixture',
        }),
      (error) =>
        error instanceof TypeError &&
        error.message === 'Invalid Codex launch remoteCompaction' &&
        !error.message.includes('secret-fixture'),
    );
  }

  for (const invalidWindow of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '500000', null]) {
    assert.throws(
      () =>
        preset.prepare(bad({ ...fixtureGateway, modelContextWindow: invalidWindow }), {
          apiKey: 'secret-fixture',
        }),
      (error) =>
        error instanceof TypeError &&
        error.message === 'Invalid Codex launch modelContextWindow' &&
        !error.message.includes('secret-fixture'),
    );
  }

  for (const nativeBad of [
    { mode: 'native', modelCatalogJson: catalogPath },
    { mode: 'native', remoteCompaction: 'v2' },
    { mode: 'native', modelContextWindow: 500_000 },
  ]) {
    assert.throws(
      () => preset.prepare(bad(nativeBad)),
      (error) =>
        error instanceof TypeError && error.message === 'Invalid Codex launch native selection',
    );
  }
});

// Only the isolated fixture owns these processes. Read the installed binary's effective config without starting a turn.
async function effectiveConfig(home: string, material: CodexLaunchMaterial) {
  const child = spawn(
    process.env.PIER_CODEX_BIN || 'codex',
    ['app-server', ...material.clientArgs, '--listen', 'stdio://'],
    {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, ...material.childOnlyEnv },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  await once(child, 'spawn');
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: object) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error('Codex closed before ' + method);
      const frame = JSON.parse(line.value);
      if (frame.id !== id) continue;
      if (frame.error) throw Error('Codex rejected ' + method);
      return frame.result;
    }
  }
  try {
    await request('initialize', { clientInfo: { name: 'launch_fixture', version: '1' } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return (await request('config/read', { includeLayers: false })).config;
  } finally {
    child.stdin.end();
    child.kill();
    await closed;
  }
}
test(
  'native config/read resolves the launch override and the original base config on the next launch',
  { skip: process.env.PIER_NATIVE_CODEX_LAUNCH !== '1', timeout: 30_000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'pier-launch-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const config =
      'model="base-model"\nmodel_provider="base"\n[model_providers.base]\nname="Base"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\n';
    const file = join(home, 'config.toml');
    await writeFile(file, config);
    const make = createCodexLaunchPreset({ ...fixtureGateway, baseUrl: 'http://127.0.0.1:1/v1' });
    for (const [material, model, provider] of [
      [make.prepare(undefined, { apiKey: 'fixture-key' }), 'fixture-model', 'fixtureGateway'],
      [make.prepare(native), 'base-model', 'base'],
    ] as const) {
      const effective = await effectiveConfig(home, material);
      assert.deepEqual([effective.model, effective.model_provider], [model, provider]);
    }
    assert.equal(await readFile(file, 'utf8'), config);
  },
);

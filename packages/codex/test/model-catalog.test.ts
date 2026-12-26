import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { ProviderProfile, ReplyModels, SessionProviderResolver } from '@ai-pier/core';
import { createCodexLaunchPreset } from '@ai-pier/codex-runtime/launch';
import { createCodexAdapter } from '../src/index.ts';
import {
  clearBundledCodexModelCache,
  collectProxyModelSpecs,
  hasConfigModelContextWindow,
  hasTopLevelTomlKey,
  inspectCodexConfigPollution,
  inspectCodexConfigToml,
  loadBundledCodexModels,
  matchBundledCodexModel,
  normalizeModelLookupCandidates,
  readProviderRemoteCompaction,
  synthesizeHybridCodexCatalog,
  writeCodexModelCatalogFile,
  type CodexBundledModel,
} from '../src/model-catalog.ts';

const BUNDLED_FIXTURES: readonly CodexBundledModel[] = [
  {
    slug: 'gpt-6.2-sol',
    display_name: 'GPT-6.2-Sol',
    description: 'Bundled Sol model',
    default_reasoning_level: 'low',
    supported_reasoning_levels: [
      { effort: 'low', description: 'Low effort description' },
      { effort: 'medium', description: 'Medium effort description' },
      { effort: 'high', description: 'High effort description' },
      { effort: 'ultra', description: 'Ultra effort description' },
    ],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 2,
    support_verbosity: true,
    apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_image_detail_original: true,
    supports_search_tool: true,
    context_window: 500_000,
    max_context_window: 872_000,
    effective_context_window_percent: 95,
    experimental_supported_tools: ['multi_agent_v2_in_code_mode'],
    input_modalities: ['text', 'image'],
    use_responses_lite: true,
    tool_mode: 'code_mode_only',
    multi_agent_version: 'v2',
    model_messages: { instructions_template: 'FULL_62KB_SOL_TEMPLATE' },
    base_instructions: 'FULL_SOL_BASE_INSTRUCTIONS',
  },
  {
    slug: 'gpt-6.3-astra',
    display_name: 'GPT-6.3-Astra',
    description: 'Bundled Astra model',
    default_reasoning_level: 'low',
    supported_reasoning_levels: [
      { effort: 'low', description: 'Low' },
      { effort: 'medium', description: 'Medium' },
      { effort: 'high', description: 'High' },
    ],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 1,
    support_verbosity: true,
    apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_image_detail_original: true,
    supports_search_tool: true,
    context_window: 272_000,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ['text', 'image', 'audio'],
    use_responses_lite: true,
    tool_mode: 'code_mode_only',
    multi_agent_version: 'v2',
    model_messages: { instructions_template: 'FULL_ASTRA_TEMPLATE' },
    base_instructions: 'FULL_ASTRA_BASE_INSTRUCTIONS',
  },
  {
    slug: 'gpt-daybreak-blue-latest',
    display_name: 'GPT-Daybreak-Blue',
    description: 'Bundled Daybreak model',
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 10,
    support_verbosity: false,
    apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_search_tool: true,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ['text', 'image'],
    multi_agent_version: 'v2',
    base_instructions: 'DAYBREAK_INSTRUCTIONS',
  },
];

function extractConfigValue(args: readonly string[], prefix: string): string | undefined {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '-c' && args[i + 1].startsWith(prefix)) {
      return args[i + 1].slice(prefix.length);
    }
  }
  return undefined;
}

function hasRealCodexCli(): boolean {
  try {
    execFileSync(process.env.PIER_CODEX_BIN || 'codex', ['--version'], {
      stdio: 'ignore',
      timeout: 3_000,
    });
    return true;
  } catch {
    return false;
  }
}

test('generic normalization matches namespaced, routing-prefixed, hyphenated, and date/latest-suffixed models', () => {
  assert.ok(normalizeModelLookupCandidates('org/pool/gpt-6-2-sol-261117').includes('gpt-6.2-sol'));
  assert.equal(
    matchBundledCodexModel('org/pool/gpt-6-2-sol-261117', BUNDLED_FIXTURES)?.slug,
    'gpt-6.2-sol',
  );
  assert.equal(
    matchBundledCodexModel('team-123-gpt-6-2-sol-261117', BUNDLED_FIXTURES)?.slug,
    'gpt-6.2-sol',
  );
  assert.equal(
    matchBundledCodexModel('personal-gpt-6-3-astra-20261220', BUNDLED_FIXTURES)?.slug,
    'gpt-6.3-astra',
  );
  assert.equal(
    matchBundledCodexModel('org/gpt-6-2-sol-latest-version', BUNDLED_FIXTURES)?.slug,
    'gpt-6.2-sol',
  );
  assert.equal(
    matchBundledCodexModel('org/gpt-daybreak-blue-latest', BUNDLED_FIXTURES)?.slug,
    'gpt-daybreak-blue-latest',
  );
  assert.equal(matchBundledCodexModel('custom/acme-coder-v1', BUNDLED_FIXTURES), undefined);
});

test('synthesizeHybridCodexCatalog losslessly clones matched models, intersects efforts, synthesizes non-GPT, and preserves all bundled models', () => {
  const blueprint = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, [
    {
      id: 'org/pool/gpt-6-2-sol-261117',
      name: 'Sol Proxy',
      authoritativeEfforts: true,
      defaultEffort: 'high',
      efforts: [
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
      ],
      acceptsImages: true,
    },
    {
      id: 'custom/acme-coder-v1',
      name: 'Acme Coder',
      authoritativeEfforts: true,
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Fast' },
        { id: 'medium', description: 'Balanced' },
      ],
      acceptsImages: false,
    },
    {
      id: 'custom/vision-coder-v2',
      name: 'Vision Coder',
      efforts: [],
      acceptsImages: true,
    },
  ]);

  const clonedSol = blueprint.payload.models.find((m) => m.slug === 'org/pool/gpt-6-2-sol-261117');
  assert.ok(clonedSol, 'expected cloned Sol entry');
  assert.equal(clonedSol.display_name, 'Sol Proxy');
  assert.equal(clonedSol.tool_mode, 'code_mode_only');
  assert.equal(clonedSol.use_responses_lite, true);
  assert.deepEqual(clonedSol.model_messages, { instructions_template: 'FULL_62KB_SOL_TEMPLATE' });
  assert.equal(clonedSol.base_instructions, 'FULL_SOL_BASE_INSTRUCTIONS');
  assert.equal(clonedSol.multi_agent_version, 'v2');
  assert.equal(clonedSol.supports_image_detail_original, true);
  assert.equal(clonedSol.supports_search_tool, true);
  assert.deepEqual(clonedSol.truncation_policy, { mode: 'tokens', limit: 10_000 });
  assert.equal(clonedSol.apply_patch_tool_type, 'freeform');
  assert.equal(clonedSol.shell_type, 'unified_exec');
  // Effort intersection drops low & ultra while keeping bundled descriptions
  assert.deepEqual(clonedSol.supported_reasoning_levels, [
    { effort: 'medium', description: 'Medium effort description' },
    { effort: 'high', description: 'High effort description' },
  ]);
  assert.equal(clonedSol.default_reasoning_level, 'high');
  assert.equal(blueprint.contextWindows.get('org/pool/gpt-6-2-sol-261117'), 500_000);

  const acme = blueprint.payload.models.find((m) => m.slug === 'custom/acme-coder-v1');
  assert.ok(acme, 'expected synthesized non-GPT entry');
  assert.deepEqual(acme.truncation_policy, { mode: 'tokens', limit: 10_000 });
  assert.equal(acme.supports_search_tool, true);
  assert.equal(acme.multi_agent_version, 'v2');
  assert.equal(acme.apply_patch_tool_type, 'freeform');
  assert.equal(acme.shell_type, 'shell_command');
  assert.deepEqual(acme.input_modalities, ['text']);
  assert.equal(acme.default_reasoning_level, 'medium');
  assert.deepEqual(acme.supported_reasoning_levels, [
    { effort: 'low', description: 'Fast' },
    { effort: 'medium', description: 'Balanced' },
  ]);

  const vision = blueprint.payload.models.find((m) => m.slug === 'custom/vision-coder-v2');
  assert.ok(vision);
  assert.deepEqual(vision.input_modalities, ['text', 'image']);

  // All original bundled native models remain untouched in the list
  for (const nativeModel of BUNDLED_FIXTURES) {
    const preserved = blueprint.payload.models.find((m) => m.slug === nativeModel.slug);
    assert.deepEqual(preserved, nativeModel);
  }
});

test('P1-1 & P1-3: empty/undefined efforts preserve bundled reasoning levels, exact bundled override deduplicates slugs, and order is deterministic', () => {
  const catalogWithEmptyAndUndefined = {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'org/pool/gpt-6-2-sol-261117',
        name: 'Sol Empty Efforts',
        efforts: [],
        acceptsImages: true,
      },
      {
        id: 'org/pool/gpt-6-3-astra-261201',
        name: 'Astra Missing Efforts',
        efforts: undefined as unknown as [],
        acceptsImages: true,
      },
    ],
  } as ReplyModels;
  const specs = collectProxyModelSpecs(
    {
      profile: {
        id: 'gw',
        label: 'GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        hasCredentials: true,
      },
    },
    catalogWithEmptyAndUndefined,
  );
  const blueprint = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, specs);
  const sol = blueprint.payload.models.find((m) => m.slug === 'org/pool/gpt-6-2-sol-261117');
  const astra = blueprint.payload.models.find((m) => m.slug === 'org/pool/gpt-6-3-astra-261201');
  assert.deepEqual(sol?.supported_reasoning_levels, BUNDLED_FIXTURES[0].supported_reasoning_levels);
  assert.equal(sol?.default_reasoning_level, 'low');
  assert.deepEqual(
    astra?.supported_reasoning_levels,
    BUNDLED_FIXTURES[1].supported_reasoning_levels,
  );
  assert.equal(astra?.default_reasoning_level, 'low');

  // Exact slug override (gpt-6.2-sol with restricted efforts) must appear exactly once
  const overridden = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, [
    {
      id: 'gpt-6.2-sol',
      name: 'Restricted Sol',
      authoritativeEfforts: true,
      defaultEffort: 'medium',
      efforts: [{ id: 'medium', description: '' }],
    },
  ]);
  const solEntries = overridden.payload.models.filter((m) => m.slug === 'gpt-6.2-sol');
  assert.equal(solEntries.length, 1);
  assert.deepEqual(solEntries[0].supported_reasoning_levels, [
    { effort: 'medium', description: 'Medium effort description' },
  ]);
  assert.equal(overridden.payload.models.filter((m) => m.slug === 'gpt-6.3-astra').length, 1);
  assert.equal(
    overridden.payload.models.filter((m) => m.slug === 'gpt-daybreak-blue-latest').length,
    1,
  );

  // Deterministic ordering produces identical fingerprint regardless of input order
  const orderA = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, [
    { id: 'custom/zeta' },
    { id: 'custom/alpha' },
  ]);
  const orderB = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, [
    { id: 'custom/alpha' },
    { id: 'custom/zeta' },
  ]);
  assert.equal(orderA.fingerprint, orderB.fingerprint);
});

test('P1-4: TOML 1.0 top-level key scanner handles BOM, multiline strings/arrays, quoted keys, comments, and table headers', () => {
  assert.equal(
    hasTopLevelTomlKey('note = """\nmodel_context_window = 922000\n"""\n', 'model_context_window'),
    false,
  );
  assert.equal(
    hasTopLevelTomlKey("note = '''\nmodel_context_window = 922000\n'''\n", 'model_context_window'),
    false,
  );
  assert.equal(
    hasTopLevelTomlKey(
      'note = """\n[not_a_table]\n"""\nmodel_context_window = 922000\n',
      'model_context_window',
    ),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey(
      'items = [\n  "a",\n  [\n    "b"\n  ]\n]\nmodel_context_window = 922000\n',
      'model_context_window',
    ),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey('"model_context_window" = 922000\n', 'model_context_window'),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey("'model_context_window' = 922000\n", 'model_context_window'),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey('"\\u006dodel_context_window" = 922000\n', 'model_context_window'),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey('\uFEFFmodel_context_window = 922000\n', 'model_context_window'),
    true,
  );
  assert.equal(
    hasTopLevelTomlKey('[profiles.dev]\nmodel_context_window = 922000\n', 'model_context_window'),
    false,
  );
  assert.equal(
    hasTopLevelTomlKey('# model_context_window = 922000\n', 'model_context_window'),
    false,
  );
  assert.equal(
    hasTopLevelTomlKey('model_context_window.nested = 1\n', 'model_context_window'),
    false,
  );
});

test('loadBundledCodexModels caches by (bin, mtime, size), deduplicates concurrent calls, and degrades safely on unsupported or timed-out CLI', async (t) => {
  clearBundledCodexModelCache();
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-bundled-cache-'));
  t.after(async () => {
    clearBundledCodexModelCache();
    await rm(dir, { recursive: true, force: true });
  });

  const bin = join(dir, 'codex-mock.mjs');
  const countFile = join(dir, 'count.txt');
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, '1\\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED_FIXTURES)} }));
}, 30);
`,
    { mode: 0o700 },
  );

  // Concurrent in-flight deduplication
  const [a, b, c] = await Promise.all([
    loadBundledCodexModels(bin, dir),
    loadBundledCodexModels(bin, dir),
    loadBundledCodexModels(bin, dir),
  ]);
  assert.equal(a.length, 3);
  assert.equal(b.length, 3);
  assert.equal(c.length, 3);
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);

  // Cache hit on unchanged binary
  const d = await loadBundledCodexModels(bin, dir);
  assert.equal(d.length, 3);
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);

  // Modifying binary invalidates cache (size + mtime change)
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, '2\\n');
process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED_FIXTURES.slice(0, 1))} }));
`,
    { mode: 0o700 },
  );
  const refreshed = await loadBundledCodexModels(bin, dir);
  assert.equal(refreshed.length, 1);
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 2);

  // Unsupported older CLI safely degrades without throwing
  const oldBin = join(dir, 'codex-old.mjs');
  await writeFile(oldBin, `#!/usr/bin/env node\nprocess.exit(2);\n`, { mode: 0o700 });
  const unsupported = await loadBundledCodexModels(oldBin, dir);
  assert.deepEqual(unsupported, []);

  // Slow CLI respects timeout without throwing
  const slowBin = join(dir, 'codex-slow.mjs');
  await writeFile(slowBin, `#!/usr/bin/env node\nsetTimeout(() => {}, 10_000);\n`, { mode: 0o700 });
  const timedOut = await loadBundledCodexModels(slowBin, dir, { timeoutMs: 80 });
  assert.deepEqual(timedOut, []);
});

test('writeCodexModelCatalogFile enforces 0o700 dir, 0o600 file, and idempotent cleanup', async () => {
  const blueprint = synthesizeHybridCodexCatalog(BUNDLED_FIXTURES, [{ id: 'custom/acme-v1' }]);
  const written = await writeCodexModelCatalogFile(blueprint);
  try {
    const dirStat = await stat(dirname(written.path));
    const fileStat = await stat(written.path);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const parsed = JSON.parse(await readFile(written.path, 'utf8')) as {
      models: CodexBundledModel[];
    };
    assert.equal(parsed.models.length, BUNDLED_FIXTURES.length + 1);
  } finally {
    await written.cleanup();
    await written.cleanup(); // Idempotent second cleanup must not throw
  }
  await assert.rejects(() => stat(written.path));
});

test('readProviderRemoteCompaction, hasConfigModelContextWindow, and collectProxyModelSpecs validate boundaries', async (t) => {
  const baseProfile: ProviderProfile = {
    id: 'gw',
    label: 'GW',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModel: 'org/pool/gpt-6-2-sol-261117',
    models: ['custom/model-a'],
    hasCredentials: true,
  };
  assert.equal(readProviderRemoteCompaction(baseProfile), undefined);
  assert.equal(
    readProviderRemoteCompaction({ ...baseProfile, capabilities: { remoteCompaction: 'v2' } }),
    'v2',
  );
  assert.equal(
    readProviderRemoteCompaction({
      ...baseProfile,
      capabilities: { remoteCompaction: 'v1' },
    } as unknown as ProviderProfile),
    undefined,
  );

  const catalog: ReplyModels = {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'org/pool/gpt-6-2-sol-261117',
        name: 'Sol Live',
        efforts: [{ id: 'medium', description: '' }],
        defaultEffort: 'medium',
        acceptsImages: true,
      },
    ],
  };
  const specs = collectProxyModelSpecs({ profile: baseProfile }, catalog, ['custom/dynamic-new']);
  assert.deepEqual(
    specs.map((s) => s.id),
    ['org/pool/gpt-6-2-sol-261117', 'custom/model-a', 'custom/dynamic-new'],
  );
  assert.equal(specs[0].authoritativeEfforts, true);

  const home = await mkdtemp(join(tmpdir(), 'pier-codex-ctx-check-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configPath = join(home, 'config.toml');
  assert.equal(await hasConfigModelContextWindow(home), false);
  assert.deepEqual(await inspectCodexConfigPollution(home), {
    configPath,
    exists: false,
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  const cleanToml =
    '# model_catalog_json = "/tmp/bad.json"\n# model_context_window = 922000\nnote = """\nmodel_catalog_json = "/tmp/bad.json"\n"""\n[profiles.x]\nmodel_catalog_json = "/tmp/bad.json"\nmodel_context_window = 922000\n[model_providers.gw]\nmodel_catalog_json = "/tmp/bad.json"\n';
  assert.deepEqual(inspectCodexConfigToml(cleanToml), {
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });
  await writeFile(configPath, cleanToml);
  assert.equal(await hasConfigModelContextWindow(home), false);
  assert.deepEqual(await inspectCodexConfigPollution(home), {
    configPath,
    exists: true,
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  const catalogOnlyToml = 'model_catalog_json = "/tmp/bad.json"\n';
  await writeFile(configPath, catalogOnlyToml);
  assert.equal(await hasConfigModelContextWindow(home), false);
  assert.deepEqual(await inspectCodexConfigPollution(home), {
    configPath,
    exists: true,
    hasModelCatalogJson: true,
    hasModelContextWindow: false,
    polluted: true,
  });

  const bothToml = 'model_catalog_json = "/tmp/bad.json"\nmodel_context_window = 922000\n';
  await writeFile(configPath, bothToml);
  assert.equal(await hasConfigModelContextWindow(home), true);
  assert.deepEqual(await inspectCodexConfigPollution(home), {
    configPath,
    exists: true,
    hasModelCatalogJson: true,
    hasModelContextWindow: true,
    polluted: true,
  });
  assert.equal(await readFile(configPath, 'utf8'), bothToml);
});

test(
  'Codex adapter passes remoteCompaction, hybrid model_catalog_json, dynamic new models, polluted context_window override, and cleans temp catalog files',
  { timeout: 15_000 },
  async (t) => {
    clearBundledCodexModelCache();
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-catalog-adapter-'));
    await writeFile(join(home, 'config.toml'), 'model_context_window = 922000\n');
    const executable = join(home, 'codex-stub.mjs');
    const argvLog = join(home, 'argv.jsonl');
    const startLog = join(home, 'starts.jsonl');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
  process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED_FIXTURES)} }));
  process.exit(0);
}

let catalogSlugs = [];
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '-c' && args[i + 1].startsWith('model_catalog_json=')) {
    const filePath = JSON.parse(args[i + 1].slice('model_catalog_json='.length));
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    catalogSlugs = data.models.map((m) => m.slug);
  }
}
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, catalogSlugs }) + '\\n');

let seq = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const { id, method, params = {} } = frame;
  if (method === 'initialized') return;
  if (method === 'initialize') {
    writeSync(1, JSON.stringify({ id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
    return;
  }
  if (method === 'thread/start') {
    appendFileSync(${JSON.stringify(startLog)}, JSON.stringify(params) + '\\n');
    const threadId = 'thread-' + (++seq);
    writeSync(
      1,
      JSON.stringify({
        id,
        result: {
          thread: {
            id: threadId,
            cwd: params.cwd ?? process.env.CODEX_HOME,
            preview: '',
            createdAt: 1,
            updatedAt: 2,
            status: { type: 'idle' },
            historyMode: 'paginated',
            model: String(params.model ?? 'org/pool/gpt-6-2-sol-261117'),
            turns: [],
          },
        },
      }) + '\\n',
    );
    return;
  }
  if (method === 'turn/start') {
    const threadId = String(params.threadId);
    const turnId = 'turn-' + (++seq);
    const item = { id: 'item-' + seq, type: 'userMessage', content: params.input ?? [] };
    writeSync(1, JSON.stringify({ method: 'item/completed', params: { threadId, turnId, item } }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { threadId, turn: { id: turnId, threadId } } }) + '\\n');
    return;
  }
  writeSync(1, JSON.stringify({ id, result: { data: [] } }) + '\\n');
});
`,
      { mode: 0o700 },
    );

    const assigned = new Map<string, string>();
    const profile: ProviderProfile = {
      id: 'proxy-gw',
      label: 'Proxy GW',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:19999/v1',
      defaultModel: 'org/pool/gpt-6-2-sol-261117',
      capabilities: { remoteCompaction: 'v2' },
      hasCredentials: true,
    };
    const providers: SessionProviderResolver = {
      list: () => [profile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile, apiKey: 'fixture-key' }),
      models: async () => ({
        controls: { model: true, effort: true },
        models: [
          {
            id: 'org/pool/gpt-6-2-sol-261117',
            name: 'Sol Proxy',
            isDefault: true,
            defaultEffort: 'medium',
            efforts: [
              { id: 'low', description: '' },
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
            ],
            acceptsImages: true,
          },
          {
            id: 'custom/acme-coder-v1',
            name: 'Acme Coder',
            efforts: [],
            acceptsImages: true,
          },
        ],
      }),
    };

    const adapter = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
    });
    t.after(async () => {
      clearBundledCodexModelCache();
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });

    // First session uses initial catalog GPT model
    await adapter.create!(home, 'turn 1', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });
    // Second session runs a non-GPT model on the SAME pooled proxy (no restart, no process-level window pollution)
    await adapter.create!(home, 'turn 2', [], {
      provider: 'proxy-gw',
      model: 'custom/acme-coder-v1',
    });
    // Third session requests a brand-new dynamic model not in initial provider list -> rebuilds proxy catalog!
    await adapter.create!(home, 'turn 3', [], {
      provider: 'proxy-gw',
      model: 'team-42-gpt-6-3-astra-261201',
    });

    const launches = (await readFile(argvLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; catalogSlugs: string[] });
    assert.equal(
      launches.length,
      2,
      'second call reuses pool, third call refreshes for dynamic model',
    );

    const firstCatalogPath = JSON.parse(
      extractConfigValue(launches[0].args, 'model_catalog_json=')!,
    ) as string;
    const secondCatalogPath = JSON.parse(
      extractConfigValue(launches[1].args, 'model_catalog_json=')!,
    ) as string;

    // First catalog was cleaned up when idle proxy pool refreshed for the dynamic model
    await assert.rejects(() => stat(firstCatalogPath));
    assert.ok(launches[0].catalogSlugs.includes('org/pool/gpt-6-2-sol-261117'));
    assert.ok(launches[1].catalogSlugs.includes('org/pool/gpt-6-2-sol-261117'));
    assert.ok(launches[1].catalogSlugs.includes('team-42-gpt-6-3-astra-261201'));

    // remoteCompaction is emitted, while process-level model_context_window is NOT emitted (P1-2)
    assert.equal(
      extractConfigValue(
        launches[0].args,
        'model_providers.proxy-gw.capabilities.remote_compaction=',
      ),
      '"v2"',
    );
    assert.equal(extractConfigValue(launches[0].args, 'model_context_window='), undefined);

    // Per-thread config restores exact catalog window for GPT models and leaves non-GPT untouched
    const starts = (await readFile(startLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { model?: string; config?: Record<string, unknown> });
    assert.equal(starts[0].config?.model_context_window, 500_000);
    assert.equal(starts[1].config?.model_context_window, undefined);
    assert.equal(starts[2].config?.model_context_window, 272_000);

    // Closing adapter cleans up the active catalog file
    await adapter.close?.();
    await assert.rejects(() => stat(secondCatalogPath));
  },
);

test(
  'real Codex CLI in isolated polluted CODEX_HOME restores full V8 Code Mode prompt-input (additional_tools) for namespaced + date-suffixed proxy model',
  { skip: !hasRealCodexCli(), timeout: 30_000 },
  async (t) => {
    clearBundledCodexModelCache();
    const codexBin = process.env.PIER_CODEX_BIN || 'codex';
    const root = await mkdtemp(join(tmpdir(), 'pier-codex-real-catalog-'));
    const pollutedHome = join(root, 'codex-home');
    t.after(async () => {
      clearBundledCodexModelCache();
      await rm(root, { recursive: true, force: true });
    });

    const bundled = await loadBundledCodexModels(codexBin, root);
    if (bundled.length === 0) {
      t.skip('installed codex CLI does not support `debug models --bundled`');
      return;
    }
    const targetBundled =
      bundled.find((m) => m.tool_mode === 'code_mode_only' && m.slug.includes('.')) ??
      bundled.find((m) => m.tool_mode === 'code_mode_only');
    if (!targetBundled) {
      t.skip('installed codex CLI bundled catalog has no code_mode_only model');
      return;
    }

    const proxySlug = `org/pool/${targetBundled.slug.replace(/\./g, '-')}-261117`;
    const degradedCatalogPath = join(root, 'degraded.json');
    await writeFile(
      degradedCatalogPath,
      JSON.stringify({
        models: [
          {
            slug: proxySlug,
            display_name: 'Degraded',
            description: 'Degraded catalog fixture',
            supported_reasoning_levels: [],
            shell_type: 'shell_command',
            visibility: 'list',
            supported_in_api: true,
            priority: 1,
            support_verbosity: false,
            truncation_policy: { mode: 'bytes', limit: 10_000 },
            experimental_supported_tools: [],
            base_instructions: 'Minimal degraded prompt.',
          },
        ],
      }),
    );

    const { mkdir } = await import('node:fs/promises');
    await mkdir(pollutedHome, { recursive: true });
    await writeFile(
      join(pollutedHome, 'config.toml'),
      `model_catalog_json = ${JSON.stringify(degradedCatalogPath)}\nmodel_context_window = 922000\n`,
    );

    const blueprint = synthesizeHybridCodexCatalog(bundled, [
      { id: proxySlug, name: 'Proxy Full Model' },
      { id: 'custom/acme-coder-v1', name: 'Acme Coder' },
    ]);
    const written = await writeCodexModelCatalogFile(blueprint);
    t.after(() => written.cleanup());

    const preset = createCodexLaunchPreset();
    const baseLaunch = preset.prepare(
      {
        mode: 'override',
        model: proxySlug,
        providerId: 'fixtureGateway',
        providerName: 'Fixture Gateway',
        baseUrl: 'http://127.0.0.1:1/v1',
        wireApi: 'responses',
        requiresOpenAiAuth: false,
      },
      undefined,
    );
    const cleanLaunch = preset.prepare(
      {
        mode: 'override',
        model: proxySlug,
        providerId: 'fixtureGateway',
        providerName: 'Fixture Gateway',
        baseUrl: 'http://127.0.0.1:1/v1',
        wireApi: 'responses',
        requiresOpenAiAuth: false,
        modelCatalogJson: written.path,
        remoteCompaction: 'v2',
        ...(written.contextWindows.get(proxySlug) && {
          modelContextWindow: written.contextWindows.get(proxySlug),
        }),
      },
      undefined,
    );

    const env = { PATH: process.env.PATH, HOME: pollutedHome, CODEX_HOME: pollutedHome };
    const degradedOut = execFileSync(
      codexBin,
      ['debug', 'prompt-input', ...baseLaunch.clientArgs, 'hello'],
      {
        env,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const cleanOut = execFileSync(
      codexBin,
      ['debug', 'prompt-input', ...cleanLaunch.clientArgs, 'hello'],
      {
        env,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    assert.equal(
      degradedOut.includes('additional_tools'),
      false,
      'polluted config should lack V8 Code Mode',
    );
    assert.equal(
      cleanOut.includes('additional_tools'),
      true,
      'clean hybrid catalog must restore V8 Code Mode additional_tools',
    );
    assert.ok(
      cleanOut.length > degradedOut.length * 3,
      `expected full prompt-input (${cleanOut.length} bytes) >> degraded (${degradedOut.length} bytes)`,
    );

    // Non-GPT synthesized entry also loads cleanly in real Codex CLI
    const nonGptLaunch = preset.prepare(
      {
        mode: 'override',
        model: 'custom/acme-coder-v1',
        providerId: 'fixtureGateway',
        providerName: 'Fixture Gateway',
        baseUrl: 'http://127.0.0.1:1/v1',
        wireApi: 'responses',
        requiresOpenAiAuth: false,
        modelCatalogJson: written.path,
        remoteCompaction: 'v2',
      },
      undefined,
    );
    const nonGptOut = execFileSync(
      codexBin,
      ['debug', 'prompt-input', ...nonGptLaunch.clientArgs, 'hello'],
      {
        env,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    assert.ok(nonGptOut.length > 0);
  },
);

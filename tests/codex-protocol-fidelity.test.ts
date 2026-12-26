import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  inspectCodexConfigPollution,
  inspectCodexConfigToml,
} from '../packages/codex/src/toml-top-level.ts';
import {
  checkCatalogEntryPolicy,
  hasAdditionalToolsEntry,
  probeCodexBinary,
  runCodexProtocolFidelityCheck,
} from '../packages/codex/src/protocol-fidelity.ts';

test('inspectCodexConfigToml detects only true top-level model_catalog_json and model_context_window', () => {
  assert.deepEqual(inspectCodexConfigToml(''), {
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  // Comments, subtables, multiline strings, inline tables, and dotted keys must never trigger
  const benign = [
    '# model_catalog_json = "/tmp/bad.json"',
    '# model_context_window = 922000',
    'note = """',
    'model_catalog_json = "/tmp/bad.json"',
    'model_context_window = 922000',
    '"""',
    "raw = '''",
    'model_catalog_json = "/tmp/bad.json"',
    "'''",
    'meta = { model_catalog_json = "/tmp/bad.json", model_context_window = 922000 }',
    'model_catalog_json.nested = "/tmp/bad.json"',
    'model_context_window.nested = 922000',
    '[profiles.dev]',
    'model_catalog_json = "/tmp/bad.json"',
    'model_context_window = 922000',
    '[model_providers.gateway]',
    'model_catalog_json = "/tmp/bad.json"',
    'model_context_window = 922000',
  ].join('\n');
  assert.deepEqual(inspectCodexConfigToml(benign), {
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  assert.deepEqual(inspectCodexConfigToml('model_catalog_json = "/tmp/custom.json"\n'), {
    hasModelCatalogJson: true,
    hasModelContextWindow: false,
    polluted: true,
  });
  assert.deepEqual(inspectCodexConfigToml('model_context_window = 922000\n'), {
    hasModelCatalogJson: false,
    hasModelContextWindow: true,
    polluted: true,
  });
  assert.deepEqual(
    inspectCodexConfigToml(
      '\uFEFFnote = """\n[not_a_table]\n"""\n"model_catalog_json" = "/tmp/a.json"\n\'model_context_window\' = 922000\n[profiles.x]\nmodel = "gpt-5.4"\n',
    ),
    {
      hasModelCatalogJson: true,
      hasModelContextWindow: true,
      polluted: true,
    },
  );
});

test('inspectCodexConfigPollution is strictly read-only across missing, clean, and polluted homes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-pollution-inspect-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const configPath = join(home, 'config.toml');
  assert.deepEqual(await inspectCodexConfigPollution(home), {
    configPath,
    exists: false,
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  const pollutedContent = [
    'model = "gpt-5.4"',
    'model_catalog_json = "/tmp/degraded.json"',
    'model_context_window = 922000',
    '[profiles.dev]',
    'model = "gpt-5.4"',
  ].join('\n');
  await writeFile(configPath, pollutedContent, 'utf8');

  const report = await inspectCodexConfigPollution(home);
  assert.deepEqual(report, {
    configPath,
    exists: true,
    hasModelCatalogJson: true,
    hasModelContextWindow: true,
    polluted: true,
  });
  assert.equal(await readFile(configPath, 'utf8'), pollutedContent);
});

test('inspectCodexConfigPollution handles empty home, ENOTDIR, EISDIR, and EACCES safely without fallback or throw', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-codex-pollution-edge-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Explicit empty/blank home must NOT silently fall back to process.env.CODEX_HOME or ~/.codex
  for (const blank of ['', '   ']) {
    assert.deepEqual(await inspectCodexConfigPollution(blank), {
      configPath: '',
      exists: false,
      hasModelCatalogJson: false,
      hasModelContextWindow: false,
      polluted: false,
    });
  }

  // ENOTDIR: home itself is a regular file
  const fileAsHome = join(root, 'not-a-dir');
  await writeFile(fileAsHome, 'plain file\n', 'utf8');
  assert.deepEqual(await inspectCodexConfigPollution(fileAsHome), {
    configPath: join(fileAsHome, 'config.toml'),
    exists: false,
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
  });

  // EISDIR: config.toml itself is a directory
  const dirConfigHome = join(root, 'eisdir-home');
  const dirConfigPath = join(dirConfigHome, 'config.toml');
  await mkdir(dirConfigPath, { recursive: true });
  assert.deepEqual(await inspectCodexConfigPollution(dirConfigHome), {
    configPath: dirConfigPath,
    exists: false,
    hasModelCatalogJson: false,
    hasModelContextWindow: false,
    polluted: false,
    readError: 'EISDIR',
  });

  // EACCES: unreadable config.toml must surface exists: true + readError without crashing
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const eaccesHome = join(root, 'eacces-home');
    const eaccesPath = join(eaccesHome, 'config.toml');
    await mkdir(eaccesHome, { recursive: true });
    await writeFile(eaccesPath, 'model_context_window = 922000\n', 'utf8');
    await chmod(eaccesPath, 0o000);
    try {
      assert.deepEqual(await inspectCodexConfigPollution(eaccesHome), {
        configPath: eaccesPath,
        exists: true,
        hasModelCatalogJson: false,
        hasModelContextWindow: false,
        polluted: false,
        readError: 'EACCES',
      });
    } finally {
      await chmod(eaccesPath, 0o600);
    }
  }
});

test('runCodexProtocolFidelityCheck fails closed against missing additional_tools and unrounded delta > 15% regressions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-codex-fidelity-mock-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const writeMockCodex = async (name: string, proxyBodyExpr: string): Promise<string> => {
    const bin = join(root, name);
    await writeFile(
      bin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.0.0-mock\\n');
  process.exit(0);
}
if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
  process.stdout.write(JSON.stringify({
    models: [{
      slug: 'gpt-9.1-mock',
      display_name: 'GPT-9.1-Mock',
      description: 'Mock bundled model',
      supported_reasoning_levels: [],
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: 1,
      support_verbosity: true,
      truncation_policy: { mode: 'tokens', limit: 10000 },
      supports_search_tool: true,
      multi_agent_version: 'v2',
      tool_mode: 'code_mode_only',
      experimental_supported_tools: [],
      base_instructions: 'Mock instructions',
    }],
  }));
  process.exit(0);
}
if (args[0] === 'debug' && args[1] === 'prompt-input') {
  const isProxy = args.some((a) => a.startsWith('model_provider='));
  const isNonGpt = args.some((a) => a.includes('custom/acme-coder-v1'));
  if (!isProxy) {
    process.stdout.write(JSON.stringify([{ type: 'additional_tools', pad: 'x'.repeat(10000) }]));
  } else if (isNonGpt) {
    process.stdout.write(JSON.stringify([{ type: 'message', content: 'ok' }]));
  } else {
    process.stdout.write(${proxyBodyExpr});
  }
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 },
    );
    return bin;
  };

  // Regression 1: proxy loses V8 Code Mode (missing additional_tools) even with matching byte size
  const noCodeModeBin = await writeMockCodex(
    'mock-no-code-mode.mjs',
    `JSON.stringify([{ type: 'message', pad: 'x'.repeat(10009) }])`,
  );
  const noCodeModeReport = await runCodexProtocolFidelityCheck({ codexBin: noCodeModeBin });
  assert.equal(noCodeModeReport.passed, false);
  assert.equal(noCodeModeReport.hasCodeMode, false);
  assert.ok(noCodeModeReport.errors.some((e) => e.includes('missing additional_tools')));

  // Regression 2: proxy shrinks just past 15% (raw ~-15.004% that would round to -15.00% if checked post-rounding)
  const nativeLen = Buffer.byteLength(
    JSON.stringify([{ type: 'additional_tools', pad: 'x'.repeat(10000) }]),
    'utf8',
  );
  const overBudgetPad = 10000 - Math.ceil(nativeLen * 0.15004);
  const overDeltaBin = await writeMockCodex(
    'mock-over-delta.mjs',
    `JSON.stringify([{ type: 'additional_tools', pad: 'x'.repeat(${overBudgetPad}) }])`,
  );
  const overDeltaReport = await runCodexProtocolFidelityCheck({ codexBin: overDeltaBin });
  assert.equal(overDeltaReport.passed, false);
  assert.equal(overDeltaReport.cases[0]?.withinDeltaBudget, false);
  assert.ok(overDeltaReport.errors.some((e) => e.includes('exceeds ±15%')));
});

test('hasAdditionalToolsEntry and checkCatalogEntryPolicy enforce structural checks', () => {
  assert.equal(
    hasAdditionalToolsEntry([{ type: 'message', content: 'mentions additional_tools in text' }]),
    false,
  );
  assert.equal(
    hasAdditionalToolsEntry([{ type: 'additional_tools', role: 'developer', tools: [] }]),
    true,
  );
  assert.equal(
    checkCatalogEntryPolicy({
      slug: 'fixture',
      truncation_policy: { mode: 'tokens', limit: 10_000 },
      supports_search_tool: true,
      multi_agent_version: 'v2',
    }).valid,
    true,
  );
  assert.equal(
    checkCatalogEntryPolicy({
      slug: 'fixture',
      truncation_policy: { mode: 'bytes', limit: 10_000 },
      supports_search_tool: true,
      multi_agent_version: 'v2',
    }).valid,
    false,
  );
});

test('runCodexProtocolFidelityCheck fails closed when codex binary is missing', async () => {
  const report = await runCodexProtocolFidelityCheck({
    codexBin: '/nonexistent/codex-fidelity-missing-bin',
  });
  assert.equal(report.passed, false);
  assert.equal(report.hasCodeMode, false);
  assert.equal(report.pollutionImmune, false);
  assert.equal(report.nonGptValid, false);
  assert.ok(report.errors.some((message) => message.includes('codex CLI unavailable')));
});

test(
  'zero-token real Codex CLI protocol fidelity gate enforces all 5 hard red lines in isolated CODEX_HOME',
  { timeout: 60_000 },
  async (t) => {
    const requireFidelity = process.env.PIER_REQUIRE_CODEX_FIDELITY === '1';
    const codexBin = process.env.PIER_CODEX_BIN || 'codex';
    const probe = await probeCodexBinary(codexBin);
    if (!probe.available) {
      if (requireFidelity) {
        assert.fail(
          `PIER_REQUIRE_CODEX_FIDELITY=1 requires a working codex CLI (${codexBin}): ${probe.reason}`,
        );
      }
      t.skip(
        `codex CLI not installed (${probe.reason}); set PIER_REQUIRE_CODEX_FIDELITY=1 to fail closed`,
      );
      return;
    }

    const report = await runCodexProtocolFidelityCheck({ codexBin });

    // Red Line 1: non-empty bundled catalog, zero degradation diagnostics, >= 1 code_mode_only model
    assert.deepEqual(report.bundledDiagnostics, []);
    assert.ok(report.bundledModelCount > 0, 'expected non-empty bundled models');
    assert.ok(
      report.referenceModel.length > 0,
      'expected at least one code_mode_only bundled model',
    );
    assert.ok(report.nativeBytes > 0, 'expected non-empty native prompt-input');

    // Red Line 2: Native vs namespaced + routing-prefixed date-suffixed proxy models
    assert.equal(report.cases.length, 2);
    for (const item of report.cases) {
      assert.equal(item.hasCodeMode, true, `${item.slug} missing V8 Code Mode additional_tools`);
      assert.equal(
        item.withinDeltaBudget,
        true,
        `${item.slug} delta ${item.deltaPct}% exceeded ±15%`,
      );
      assert.equal(
        item.catalogPolicy.truncationPolicyOk,
        true,
        `${item.slug} bad truncation_policy`,
      );
      assert.equal(item.catalogPolicy.supportsSearchTool, true, `${item.slug} missing search tool`);
      assert.equal(
        item.catalogPolicy.multiAgentVersion,
        'v2',
        `${item.slug} bad multi_agent_version`,
      );
      assert.equal(item.passed, true, `${item.slug} failed fidelity check`);
    }

    // Red Line 3: Polluted CODEX_HOME detection + full recovery
    assert.ok(report.pollutionInspection, 'expected pollutionInspection report');
    assert.equal(report.pollutionInspection.exists, true);
    assert.equal(report.pollutionInspection.hasModelCatalogJson, true);
    assert.equal(report.pollutionInspection.hasModelContextWindow, true);
    assert.equal(report.pollutionInspection.polluted, true);
    assert.equal(report.pollutionImmune, true);
    assert.equal(report.pollutedCase?.hasCodeMode, true);
    assert.equal(report.pollutedCase?.withinDeltaBudget, true);

    // Red Line 4: Non-GPT policy & real Codex CLI deserialization
    assert.ok(report.nonGpt, 'expected nonGpt check');
    assert.equal(report.nonGpt.catalogPolicy.truncationPolicyOk, true);
    assert.equal(report.nonGpt.catalogPolicy.supportsSearchTool, true);
    assert.equal(report.nonGpt.catalogPolicy.multiAgentVersion, 'v2');
    assert.ok(report.nonGpt.bytes > 0, 'expected non-empty non-GPT prompt-input');
    assert.equal(report.nonGptValid, true);

    // Red Line 5: Overall gate pass & structured report integrity
    assert.equal(report.hasCodeMode, true);
    assert.deepEqual(report.errors, []);
    assert.equal(report.passed, true);
  },
);

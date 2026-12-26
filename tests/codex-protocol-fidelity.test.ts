import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

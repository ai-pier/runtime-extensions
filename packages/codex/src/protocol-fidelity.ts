import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearBundledCodexModelCache,
  inspectCodexConfigPollution,
  synthesizeHybridCodexCatalog,
  writeCodexModelCatalogFile,
  type CodexConfigPollutionReport,
  type WrittenCodexModelCatalog,
} from './model-catalog.ts';
import {
  buildDegradedCatalogPayload,
  checkCatalogEntryPolicy,
  hasAdditionalToolsEntry,
  loadBundledWithDiagnostics,
  prepareFixtureOverride,
  probeCodexBinary,
  runDebugPromptInput,
  type CodexBinaryProbe,
  type CodexCatalogPolicyCheck,
} from './protocol-fidelity-probe.ts';

export {
  checkCatalogEntryPolicy,
  hasAdditionalToolsEntry,
  probeCodexBinary,
  type CodexBinaryProbe,
  type CodexCatalogPolicyCheck,
};

const DEFAULT_MAX_DELTA_PCT = 15;
const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
const FIXTURE_NON_GPT_SLUG = 'custom/acme-coder-v1';

export interface CodexFidelityCaseReport {
  readonly label: string;
  readonly slug: string;
  readonly proxyBytes: number;
  readonly deltaPct: number | null;
  readonly hasCodeMode: boolean;
  readonly withinDeltaBudget: boolean;
  readonly catalogPolicy: CodexCatalogPolicyCheck;
  readonly passed: boolean;
}

export interface CodexNonGptFidelityReport {
  readonly slug: string;
  readonly bytes: number;
  readonly catalogPolicy: CodexCatalogPolicyCheck;
  readonly valid: boolean;
}

export interface CodexFidelityReport {
  readonly codexVersion: string;
  readonly referenceModel: string;
  readonly bundledModelCount: number;
  readonly bundledDiagnostics: readonly Record<string, unknown>[];
  readonly nativeBytes: number;
  readonly proxyBytes: number;
  readonly deltaPct: number | null;
  readonly maxAbsDeltaPct: number | null;
  readonly hasCodeMode: boolean;
  readonly pollutionImmune: boolean;
  readonly nonGptValid: boolean;
  readonly passed: boolean;
  readonly cases: readonly CodexFidelityCaseReport[];
  readonly pollutedCase?: CodexFidelityCaseReport;
  readonly pollutionInspection?: CodexConfigPollutionReport;
  readonly nonGpt?: CodexNonGptFidelityReport;
  readonly errors: readonly string[];
}

export interface CodexFidelityOptions {
  readonly codexBin?: string;
  readonly maxDeltaPct?: number;
  readonly commandTimeoutMs?: number;
}

const roundPct = (value: number): number => Number(value.toFixed(2));
const computeRawDeltaPct = (proxyBytes: number, nativeBytes: number): number | null =>
  nativeBytes > 0 ? ((proxyBytes - nativeBytes) / nativeBytes) * 100 : null;

function failReport(
  codexVersion: string,
  errors: readonly string[],
  partial?: Partial<CodexFidelityReport>,
): CodexFidelityReport {
  return {
    codexVersion,
    referenceModel: '',
    bundledModelCount: 0,
    bundledDiagnostics: [],
    nativeBytes: 0,
    proxyBytes: 0,
    deltaPct: null,
    maxAbsDeltaPct: null,
    hasCodeMode: false,
    pollutionImmune: false,
    nonGptValid: false,
    passed: false,
    cases: [],
    errors,
    ...partial,
  };
}

/**
 * Execute the zero-token, zero-network Codex protocol fidelity gate in an isolated
 * temporary `CODEX_HOME` without touching `~/.codex/`.
 */
export async function runCodexProtocolFidelityCheck(
  options: CodexFidelityOptions = {},
): Promise<CodexFidelityReport> {
  const codexBin = options.codexBin ?? (process.env.PIER_CODEX_BIN || 'codex');
  const maxDeltaPct = options.maxDeltaPct ?? DEFAULT_MAX_DELTA_PCT;
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  const probe = await probeCodexBinary(codexBin, Math.min(timeoutMs, 8_000));
  if (!probe.available) {
    return failReport('', [`codex CLI unavailable (${codexBin}): ${probe.reason}`]);
  }

  const root = await mkdtemp(join(tmpdir(), 'pier-codex-fidelity-'));
  const cleanHome = join(root, 'clean-home');
  const pollutedHome = join(root, 'polluted-home');
  let writtenCatalog: WrittenCodexModelCatalog | undefined;

  try {
    await Promise.all([
      mkdir(cleanHome, { recursive: true, mode: 0o700 }),
      mkdir(pollutedHome, { recursive: true, mode: 0o700 }),
    ]);

    // Red Line 1: prevent silent degradation of `debug models --bundled`
    const { models: bundled, diagnostics: bundledDiagnostics } = await loadBundledWithDiagnostics(
      codexBin,
      cleanHome,
      timeoutMs,
    );
    const errors: string[] = [];
    if (bundledDiagnostics.length > 0) {
      errors.push(`bundled model load emitted diagnostics: ${JSON.stringify(bundledDiagnostics)}`);
    }
    if (bundled.length === 0) errors.push('loadBundledCodexModels returned empty model list');
    const referenceModel =
      bundled.find((model) => model.tool_mode === 'code_mode_only' && model.slug.includes('.')) ??
      bundled.find((model) => model.tool_mode === 'code_mode_only');
    if (!referenceModel) {
      errors.push('bundled catalog contains no model with tool_mode === "code_mode_only"');
    }
    if (!referenceModel || bundled.length === 0) {
      return failReport(probe.version, errors, {
        bundledModelCount: bundled.length,
        bundledDiagnostics,
      });
    }

    const nativeRun = await runDebugPromptInput(
      codexBin,
      cleanHome,
      ['-c', `model=${JSON.stringify(referenceModel.slug)}`],
      timeoutMs,
    );
    if (!nativeRun.ok) {
      errors.push(`native "${referenceModel.slug}" prompt-input failed: ${nativeRun.error}`);
      return failReport(probe.version, errors, {
        referenceModel: referenceModel.slug,
        bundledModelCount: bundled.length,
        bundledDiagnostics,
      });
    }
    if (!nativeRun.hasCodeMode) {
      errors.push(`native "${referenceModel.slug}" missing additional_tools`);
    }
    if (nativeRun.bytes <= 0) {
      errors.push(`native "${referenceModel.slug}" produced empty prompt-input`);
    }

    // Red Line 2: Native vs namespaced + routing-prefixed date-suffixed proxy models
    const hyphenatedSlug = referenceModel.slug.replace(/\./g, '-');
    const namespacedSlug = `org/pool/${hyphenatedSlug}-261117`;
    const routingSlug = `team-42-${hyphenatedSlug}-261117`;
    const blueprint = synthesizeHybridCodexCatalog(bundled, [
      { id: namespacedSlug, name: 'Namespaced Proxy Model' },
      { id: routingSlug, name: 'Routing Proxy Model' },
      { id: FIXTURE_NON_GPT_SLUG, name: 'Acme Coder' },
    ]);
    writtenCatalog = await writeCodexModelCatalogFile(blueprint);

    const runProxyCase = async (
      label: string,
      slug: string,
      homeDir: string,
      includeContextWindow = false,
    ): Promise<CodexFidelityCaseReport> => {
      const catalogPolicy = checkCatalogEntryPolicy(
        blueprint.payload.models.find((model) => model.slug === slug),
      );
      const launch = prepareFixtureOverride(
        slug,
        writtenCatalog!.path,
        includeContextWindow ? writtenCatalog?.contextWindows.get(slug) : undefined,
      );
      const attempt = await runDebugPromptInput(
        codexBin,
        homeDir,
        launch.clientArgs,
        timeoutMs,
        launch.childOnlyEnv,
      );
      const proxyBytes = attempt.ok ? attempt.bytes : 0;
      const hasCodeMode = attempt.ok ? attempt.hasCodeMode : false;
      const rawDeltaPct = attempt.ok ? computeRawDeltaPct(proxyBytes, nativeRun.bytes) : null;
      const deltaPct = rawDeltaPct !== null ? roundPct(rawDeltaPct) : null;
      const withinDeltaBudget = rawDeltaPct !== null && Math.abs(rawDeltaPct) <= maxDeltaPct;
      if (!attempt.ok) {
        errors.push(`${label} (${slug}): prompt-input failed: ${attempt.error}`);
      } else {
        if (!hasCodeMode) errors.push(`${label} (${slug}): missing additional_tools`);
        if (!withinDeltaBudget) {
          const renderedDelta = rawDeltaPct !== null ? rawDeltaPct.toFixed(3) : 'null';
          errors.push(
            `${label} (${slug}): delta ${renderedDelta}% exceeds ±${maxDeltaPct}% (${proxyBytes} vs ${nativeRun.bytes} bytes)`,
          );
        }
        if (!catalogPolicy.valid) {
          errors.push(
            `${label} (${slug}): invalid catalog policy ${JSON.stringify(catalogPolicy)}`,
          );
        }
      }
      return {
        label,
        slug,
        proxyBytes,
        deltaPct,
        hasCodeMode,
        withinDeltaBudget,
        catalogPolicy,
        passed: attempt.ok && hasCodeMode && withinDeltaBudget && catalogPolicy.valid,
      };
    };

    const cases: CodexFidelityCaseReport[] = [
      await runProxyCase('namespaced-date-proxy', namespacedSlug, cleanHome),
      await runProxyCase('routing-prefixed-date-proxy', routingSlug, cleanHome),
    ];

    // Red Line 3: Polluted CODEX_HOME detection + immunity guard
    const degradedCatalogPath = join(root, 'degraded-catalog.json');
    await Promise.all([
      writeFile(degradedCatalogPath, buildDegradedCatalogPayload(namespacedSlug), { mode: 0o600 }),
      writeFile(
        join(pollutedHome, 'config.toml'),
        `model_catalog_json = ${JSON.stringify(degradedCatalogPath)}\nmodel_context_window = 922000\n`,
        { mode: 0o600 },
      ),
    ]);
    const pollutionInspection = await inspectCodexConfigPollution(pollutedHome);
    const inspectionDetected =
      pollutionInspection.exists &&
      pollutionInspection.hasModelCatalogJson &&
      pollutionInspection.hasModelContextWindow &&
      pollutionInspection.polluted;
    if (!inspectionDetected) {
      errors.push(`pollution inspector missed config: ${JSON.stringify(pollutionInspection)}`);
    }
    const pollutedCase = await runProxyCase(
      'polluted-home-override',
      namespacedSlug,
      pollutedHome,
      true,
    );
    const pollutionImmune = inspectionDetected && pollutedCase.passed;

    // Red Line 4: Non-GPT model catalog policy & real Codex CLI deserialization
    const nonGptPolicy = checkCatalogEntryPolicy(
      blueprint.payload.models.find((model) => model.slug === FIXTURE_NON_GPT_SLUG),
    );
    const nonGptLaunch = prepareFixtureOverride(FIXTURE_NON_GPT_SLUG, writtenCatalog.path);
    const nonGptRun = await runDebugPromptInput(
      codexBin,
      cleanHome,
      nonGptLaunch.clientArgs,
      timeoutMs,
      nonGptLaunch.childOnlyEnv,
    );
    if (!nonGptRun.ok) errors.push(`non-GPT (${FIXTURE_NON_GPT_SLUG}) failed: ${nonGptRun.error}`);
    if (!nonGptPolicy.valid) {
      errors.push(`non-GPT (${FIXTURE_NON_GPT_SLUG}) bad policy: ${JSON.stringify(nonGptPolicy)}`);
    }
    const nonGptBytes = nonGptRun.ok ? nonGptRun.bytes : 0;
    const nonGptValid = nonGptPolicy.valid && nonGptBytes > 0;

    const worstCase = cases.reduce((worst, current) => {
      const currentAbs = current.deltaPct === null ? Infinity : Math.abs(current.deltaPct);
      const worstAbs = worst.deltaPct === null ? Infinity : Math.abs(worst.deltaPct);
      return currentAbs > worstAbs ? current : worst;
    });
    const numericDeltas = [...cases, pollutedCase]
      .map((item) => item.deltaPct)
      .filter((value): value is number => value !== null);
    const maxAbsDeltaPct =
      numericDeltas.length > 0 ? roundPct(Math.max(...numericDeltas.map(Math.abs))) : null;
    const hasCodeMode = cases.every((item) => item.hasCodeMode);

    return {
      codexVersion: probe.version,
      referenceModel: referenceModel.slug,
      bundledModelCount: bundled.length,
      bundledDiagnostics,
      nativeBytes: nativeRun.bytes,
      proxyBytes: worstCase.proxyBytes,
      deltaPct: worstCase.deltaPct,
      maxAbsDeltaPct,
      hasCodeMode,
      pollutionImmune,
      nonGptValid,
      passed:
        errors.length === 0 &&
        hasCodeMode &&
        pollutionImmune &&
        nonGptValid &&
        cases.every((item) => item.passed),
      cases,
      pollutedCase,
      pollutionInspection,
      nonGpt: {
        slug: FIXTURE_NON_GPT_SLUG,
        bytes: nonGptBytes,
        catalogPolicy: nonGptPolicy,
        valid: nonGptValid,
      },
      errors,
    };
  } finally {
    clearBundledCodexModelCache();
    await Promise.allSettled([
      writtenCatalog?.cleanup(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
}

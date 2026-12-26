import { execFile } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { promisify } from 'node:util';
import { createCodexLaunchPreset } from '@ai-pier/codex-runtime/launch';
import { isPlainRecord } from './model-catalog-bundled.ts';
import {
  clearBundledCodexModelCache,
  loadBundledCodexModels,
  type CodexBundledModel,
} from './model-catalog.ts';

const execFileAsync = promisify(execFile);
const CATALOG_DIAGNOSTICS_CHANNEL = 'ai-pier.codex.model-catalog';
const MAX_PROMPT_INPUT_BUFFER_BYTES = 50 * 1024 * 1024;
export const EXPECTED_TRUNCATION_LIMIT = 10_000;
const launchPreset = createCodexLaunchPreset();

export type CodexBinaryProbe =
  | { readonly available: true; readonly version: string }
  | { readonly available: false; readonly reason: string };

export interface CodexCatalogPolicyCheck {
  readonly truncationPolicyOk: boolean;
  readonly supportsSearchTool: boolean;
  readonly multiAgentVersion: string | undefined;
  readonly valid: boolean;
}

export type PromptInputAttempt =
  | { readonly ok: true; readonly bytes: number; readonly hasCodeMode: boolean }
  | { readonly ok: false; readonly error: string };

export function buildIsolatedCodexEnv(
  home: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: home, ...(extraEnv ?? {}) };
}

function formatExecError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const rawStderr = (error as { stderr?: unknown }).stderr;
  const stderr = typeof rawStderr === 'string' ? rawStderr.trim() : '';
  return stderr ? `${error.message} (${stderr.split('\n').slice(-2).join(' | ')})` : error.message;
}

export function prepareFixtureOverride(
  model: string,
  catalogPath: string,
  modelContextWindow?: number,
) {
  return launchPreset.prepare({
    mode: 'override',
    model,
    providerId: 'fixtureGateway',
    providerName: 'Fixture Gateway',
    baseUrl: 'http://127.0.0.1:1/v1',
    wireApi: 'responses',
    requiresOpenAiAuth: false,
    supportsWebSockets: false,
    modelCatalogJson: catalogPath,
    remoteCompaction: 'v2',
    disableApps: true,
    streamMaxRetries: 0,
    ...(modelContextWindow ? { modelContextWindow } : {}),
  });
}

/**
 * Structurally inspect parsed JSON output from `codex debug prompt-input` for a
 * V8 Code Mode `additional_tools` entry without matching arbitrary string literals.
 */
export function hasAdditionalToolsEntry(value: unknown, depth = 0): boolean {
  if (depth > 16 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasAdditionalToolsEntry(item, depth + 1));
  if (!isPlainRecord(value)) return false;
  if (value.type === 'additional_tools') return true;
  return Object.values(value).some((nested) => hasAdditionalToolsEntry(nested, depth + 1));
}

export function checkCatalogEntryPolicy(
  entry: CodexBundledModel | undefined,
): CodexCatalogPolicyCheck {
  const tp = entry?.truncation_policy;
  const truncationPolicyOk =
    isPlainRecord(tp) && tp.mode === 'tokens' && tp.limit === EXPECTED_TRUNCATION_LIMIT;
  const supportsSearchTool = entry?.supports_search_tool === true;
  const multiAgentVersion =
    typeof entry?.multi_agent_version === 'string' ? entry.multi_agent_version : undefined;
  return {
    truncationPolicyOk,
    supportsSearchTool,
    multiAgentVersion,
    valid: truncationPolicyOk && supportsSearchTool && multiAgentVersion === 'v2',
  };
}

export async function probeCodexBinary(
  codexBin = process.env.PIER_CODEX_BIN || 'codex',
  timeoutMs = 5_000,
): Promise<CodexBinaryProbe> {
  try {
    const { stdout } = await execFileAsync(codexBin, ['--version'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const version = stdout.trim();
    return version
      ? { available: true, version }
      : { available: false, reason: 'codex --version returned empty output' };
  } catch (error) {
    return { available: false, reason: formatExecError(error) };
  }
}

export async function runDebugPromptInput(
  codexBin: string,
  home: string,
  extraArgs: readonly string[],
  timeoutMs: number,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<PromptInputAttempt> {
  try {
    const { stdout } = await execFileAsync(
      codexBin,
      ['debug', 'prompt-input', ...extraArgs, 'hi'],
      {
        env: buildIsolatedCodexEnv(home, extraEnv),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_PROMPT_INPUT_BUFFER_BYTES,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false, error: 'codex debug prompt-input returned empty stdout' };
    const parsed: unknown = JSON.parse(trimmed);
    return {
      ok: true,
      bytes: Buffer.byteLength(stdout, 'utf8'),
      hasCodeMode: hasAdditionalToolsEntry(parsed),
    };
  } catch (error) {
    return { ok: false, error: formatExecError(error) };
  }
}

export async function loadBundledWithDiagnostics(
  codexBin: string,
  cleanHome: string,
  timeoutMs: number,
): Promise<{ models: readonly CodexBundledModel[]; diagnostics: Record<string, unknown>[] }> {
  const diagnostics: Record<string, unknown>[] = [];
  const onDiagnostic = (message: unknown) => {
    diagnostics.push(isPlainRecord(message) ? message : { raw: String(message) });
  };
  clearBundledCodexModelCache();
  subscribe(CATALOG_DIAGNOSTICS_CHANNEL, onDiagnostic);
  try {
    const models = await loadBundledCodexModels(codexBin, cleanHome, {
      timeoutMs,
      env: buildIsolatedCodexEnv(cleanHome),
    });
    return { models, diagnostics };
  } finally {
    unsubscribe(CATALOG_DIAGNOSTICS_CHANNEL, onDiagnostic);
  }
}

export function buildDegradedCatalogPayload(slug: string): string {
  return JSON.stringify({
    models: [
      {
        slug,
        display_name: 'Degraded Fixture',
        description: 'Degraded catalog fixture for pollution immunity gate',
        supported_reasoning_levels: [],
        shell_type: 'shell_command',
        visibility: 'list',
        supported_in_api: true,
        priority: 1,
        support_verbosity: false,
        truncation_policy: { mode: 'bytes', limit: EXPECTED_TRUNCATION_LIMIT },
        experimental_supported_tools: [],
        base_instructions: 'Minimal degraded prompt.',
      },
    ],
  });
}

import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeReplyEffortId,
  PierError,
  type ProviderProfile,
  type ReplyModels,
  type ResolvedProvider,
} from '@ai-pier/core';
import { createCodexLaunchPreset } from '@ai-pier/codex-runtime/launch';
import {
  clearBundledCodexModelCache,
  isPlainRecord,
  loadBundledCodexModels,
  type CodexBundledModel,
} from './model-catalog-bundled.ts';
import {
  normalizeCodexServiceTierId,
  readModelDefaultServiceTier,
  readModelServiceTiers,
  type CodexServiceTierOption,
} from './service-tier.ts';
import { hasConfigModelContextWindow } from './toml-top-level.ts';

export { clearBundledCodexModelCache, loadBundledCodexModels, type CodexBundledModel };
export {
  hasConfigModelContextWindow,
  hasTopLevelTomlKey,
  inspectCodexConfigPollution,
  inspectCodexConfigToml,
  type CodexConfigPollutionReport,
  type CodexConfigTomlPollution,
} from './toml-top-level.ts';

const DEFAULT_NON_GPT_BASE_INSTRUCTIONS = 'You are a helpful coding assistant.';
const ROUTING_PREFIX_RE =
  /^(?:(?:team|org|pool|tenant|group)-\d+-|personal-|shared-|proxy-|gateway-)+/i;
const TRAILING_VERSION_SUFFIX_RE = /(?:-\d{6,8}|-latest(?:-version)?)+$/i;
const BARE_NATIVE_GPT_RE = /^(?:gpt-[0-9]|o[1-9](?:-|$)|codex-)/i;

export interface CodexReasoningLevel {
  effort: string;
  description: string;
}

export interface CodexProxyModelSpec {
  id: string;
  name?: string;
  efforts?: readonly { id: string; description?: string }[];
  defaultEffort?: string;
  /** True when the provider authoritatively declares reasoning efforts for this model. */
  authoritativeEfforts?: boolean;
  serviceTiers?: readonly CodexServiceTierOption[];
  defaultServiceTier?: string;
  acceptsImages?: boolean;
}

export interface CodexHybridCatalogBlueprint {
  payload: { models: CodexBundledModel[] };
  json: string;
  fingerprint: string;
  slugs: ReadonlySet<string>;
  contextWindows: ReadonlyMap<string, number>;
}

export interface WrittenCodexModelCatalog {
  path: string;
  fingerprint: string;
  slugs: ReadonlySet<string>;
  contextWindows: ReadonlyMap<string, number>;
  cleanup: () => Promise<void>;
}

type ProviderProfileWithCapabilities = Omit<ProviderProfile, 'capabilities'> & {
  readonly capabilities?: { readonly remoteCompaction?: unknown };
};

interface BundledModelIndex {
  byExact: Map<string, CodexBundledModel>;
  byNormalized: Map<string, CodexBundledModel>;
}

export function readProviderRemoteCompaction(profile: ProviderProfile): 'v2' | undefined {
  const capabilities = (profile as ProviderProfileWithCapabilities).capabilities;
  return capabilities && typeof capabilities === 'object' && capabilities.remoteCompaction === 'v2'
    ? 'v2'
    : undefined;
}

const normalizeVersionHyphens = (value: string) => value.replace(/(?<=\d)-(?=\d)/g, '.');

/**
 * Produce ordered, generic open-source lookup candidates for matching a proxy model ID
 * against Codex's bundled catalog slugs:
 * - strip `/` namespace prefixes (take last non-empty segment)
 * - strip common routing prefixes (`team-<digits>-`, `personal-`, etc.)
 * - strip trailing 6-8 digit date suffixes (`-\d{6,8}`) and `-latest(-version)?`
 * - normalize version hyphens to dots (`gpt-6-2-sol` -> `gpt-6.2-sol`)
 */
export function normalizeModelLookupCandidates(rawSlug: string): readonly string[] {
  const trimmed = rawSlug.trim().toLowerCase();
  if (!trimmed) return [];
  const candidates: string[] = [];
  const push = (value: string) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  push(trimmed);
  const segments = trimmed.split('/').filter(Boolean);
  const tail = segments.length > 0 ? segments[segments.length - 1] : trimmed;
  push(tail);
  const withoutPrefix = tail.replace(ROUTING_PREFIX_RE, '');
  push(withoutPrefix);
  push(normalizeVersionHyphens(withoutPrefix));
  const withoutSuffix = withoutPrefix.replace(TRAILING_VERSION_SUFFIX_RE, '');
  push(withoutSuffix);
  push(normalizeVersionHyphens(withoutSuffix));
  return candidates;
}

function buildBundledIndex(models: readonly CodexBundledModel[]): BundledModelIndex {
  const byExact = new Map<string, CodexBundledModel>();
  const byNormalized = new Map<string, CodexBundledModel>();
  for (const model of models) {
    const exact = model.slug.trim().toLowerCase();
    if (!exact) continue;
    if (!byExact.has(exact)) byExact.set(exact, model);
    for (const candidate of normalizeModelLookupCandidates(model.slug)) {
      if (!byNormalized.has(candidate)) byNormalized.set(candidate, model);
    }
  }
  return { byExact, byNormalized };
}

function lookupBundledModel(slug: string, index: BundledModelIndex): CodexBundledModel | undefined {
  const candidates = normalizeModelLookupCandidates(slug);
  for (const candidate of candidates) {
    const exact = index.byExact.get(candidate);
    if (exact) return exact;
  }
  for (const candidate of candidates) {
    const normalized = index.byNormalized.get(candidate);
    if (normalized) return normalized;
  }
  return undefined;
}

export function matchBundledCodexModel(
  slug: string,
  bundledModels: readonly CodexBundledModel[],
): CodexBundledModel | undefined {
  return lookupBundledModel(slug, buildBundledIndex(bundledModels));
}

function readReasoningLevels(raw: unknown): CodexReasoningLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels: CodexReasoningLevel[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.effort !== 'string') continue;
    const effort = normalizeReplyEffortId(item.effort);
    if (!effort) continue;
    levels.push({
      effort,
      description: typeof item.description === 'string' ? item.description : '',
    });
  }
  return levels;
}

function reconcileDefaultEffort(
  levels: readonly CodexReasoningLevel[],
  providerDefault: string | undefined,
  existingDefault: unknown,
): string | undefined {
  if (levels.length === 0) return undefined;
  const available = new Set(levels.map((level) => level.effort));
  const normalizedProvider = normalizeReplyEffortId(providerDefault);
  if (normalizedProvider && available.has(normalizedProvider)) return normalizedProvider;
  const normalizedExisting = normalizeReplyEffortId(existingDefault);
  if (normalizedExisting && available.has(normalizedExisting)) return normalizedExisting;
  return levels[0].effort;
}

function projectCatalogServiceTiers(spec: CodexProxyModelSpec): {
  service_tiers?: Array<{ id: string; name: string; description: string }>;
  default_service_tier?: string;
} {
  if (!Array.isArray(spec.serviceTiers) || spec.serviceTiers.length === 0) return {};
  const tiers = spec.serviceTiers.map((tier) => ({
    id: tier.id,
    name: tier.name,
    description: tier.description,
  }));
  const normalizedDefault = normalizeCodexServiceTierId(spec.defaultServiceTier);
  const defaultTier =
    normalizedDefault && tiers.some((tier) => tier.id === normalizedDefault)
      ? normalizedDefault
      : undefined;
  return {
    service_tiers: tiers,
    ...(defaultTier && { default_service_tier: defaultTier }),
  };
}

function hasBundledServiceTiers(model: CodexBundledModel): boolean {
  const tiers = model.service_tiers;
  const legacyTiers = model.additional_speed_tiers;
  const defaultTier = model.default_service_tier;
  return (
    (Array.isArray(tiers) && tiers.length > 0) ||
    (Array.isArray(legacyTiers) && legacyTiers.length > 0) ||
    typeof defaultTier === 'string'
  );
}

function cloneAndAdaptBundledModel(
  matched: CodexBundledModel,
  spec: CodexProxyModelSpec,
): CodexBundledModel {
  const cloned = structuredClone(matched);
  cloned.slug = spec.id;
  const nextName = spec.name?.trim();
  if (nextName) {
    cloned.display_name = nextName;
  } else if (typeof cloned.display_name !== 'string' || !cloned.display_name.trim()) {
    cloned.display_name = spec.id;
  }
  cloned.visibility = 'list';
  cloned.supported_in_api = true;

  if (spec.authoritativeEfforts) {
    const rawEfforts = Array.isArray(spec.efforts) ? spec.efforts : [];
    const providerEfforts = rawEfforts
      .map((entry) => ({
        id: normalizeReplyEffortId(entry.id),
        description: typeof entry.description === 'string' ? entry.description.trim() : '',
      }))
      .filter((entry): entry is { id: string; description: string } => Boolean(entry.id));

    // Only intersect when the provider actually advertises concrete reasoning efforts;
    // empty/undefined effort lists must preserve the bundled model's native reasoning levels.
    if (providerEfforts.length > 0) {
      const bundledLevels = readReasoningLevels(cloned.supported_reasoning_levels);
      const allowed = new Set(providerEfforts.map((entry) => entry.id));
      const intersected = bundledLevels.filter((level) => allowed.has(level.effort));
      const nextLevels: CodexReasoningLevel[] =
        intersected.length > 0
          ? intersected
          : providerEfforts.map((entry) => ({
              effort: entry.id,
              description: entry.description || entry.id,
            }));
      cloned.supported_reasoning_levels = nextLevels;
      const nextDefault = reconcileDefaultEffort(
        nextLevels,
        spec.defaultEffort,
        cloned.default_reasoning_level,
      );
      if (nextDefault) cloned.default_reasoning_level = nextDefault;
      else delete cloned.default_reasoning_level;
    }
  }

  delete cloned.service_tiers;
  delete cloned.default_service_tier;
  delete cloned.additional_speed_tiers;
  const projectedTiers = projectCatalogServiceTiers(spec);
  if (projectedTiers.service_tiers) {
    cloned.service_tiers = projectedTiers.service_tiers;
    if (projectedTiers.default_service_tier) {
      cloned.default_service_tier = projectedTiers.default_service_tier;
    }
  }

  if (spec.acceptsImages === false) {
    const currentModalities = Array.isArray(cloned.input_modalities)
      ? cloned.input_modalities.filter((item): item is string => typeof item === 'string')
      : ['text'];
    const filtered = currentModalities.filter((modality) => modality !== 'image');
    cloned.input_modalities = filtered.length > 0 ? filtered : ['text'];
  }
  return cloned;
}

function buildGenericNonGptModel(spec: CodexProxyModelSpec, priority: number): CodexBundledModel {
  const levels: CodexReasoningLevel[] = [];
  const seenEfforts = new Set<string>();
  for (const entry of spec.efforts ?? []) {
    const effort = normalizeReplyEffortId(entry.id);
    if (!effort || seenEfforts.has(effort)) continue;
    seenEfforts.add(effort);
    levels.push({ effort, description: entry.description?.trim() || effort });
  }
  const defaultEffort = reconcileDefaultEffort(levels, spec.defaultEffort, undefined);
  const projectedTiers = projectCatalogServiceTiers(spec);
  const displayName = spec.name?.trim() || spec.id;
  return {
    slug: spec.id,
    display_name: displayName,
    description: `Proxy model ${displayName}`,
    ...(defaultEffort && { default_reasoning_level: defaultEffort }),
    supported_reasoning_levels: levels,
    ...projectedTiers,
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority,
    support_verbosity: false,
    apply_patch_tool_type: 'freeform',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_search_tool: true,
    multi_agent_version: 'v2',
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: spec.acceptsImages === false ? ['text'] : ['text', 'image'],
    base_instructions: DEFAULT_NON_GPT_BASE_INSTRUCTIONS,
  };
}

function requiresOverrideForExactBundledMatch(
  matched: CodexBundledModel,
  spec: CodexProxyModelSpec,
): boolean {
  const hasConcreteEfforts =
    Boolean(spec.authoritativeEfforts) && Array.isArray(spec.efforts) && spec.efforts.length > 0;
  const hasConcreteServiceTiers = Array.isArray(spec.serviceTiers) && spec.serviceTiers.length > 0;
  if (
    hasConcreteEfforts ||
    hasConcreteServiceTiers ||
    hasBundledServiceTiers(matched) ||
    spec.acceptsImages === false
  ) {
    return true;
  }
  const trimmedName = spec.name?.trim();
  return Boolean(trimmedName && trimmedName !== matched.display_name);
}

/**
 * When `codex debug models --bundled` is unavailable (older CLI), avoid replacing
 * Codex's internal catalog if every proxy model is already a bare native GPT/Codex slug.
 */
export function shouldEmitFallbackCatalogWithoutBundled(
  proxyModels: readonly CodexProxyModelSpec[],
): boolean {
  return proxyModels.some((spec) => {
    const id = spec.id.trim();
    if (!id) return false;
    if (id.includes('/') || ROUTING_PREFIX_RE.test(id) || TRAILING_VERSION_SUFFIX_RE.test(id)) {
      return true;
    }
    return !BARE_NATIVE_GPT_RE.test(id);
  });
}

export function synthesizeHybridCodexCatalog(
  bundledModels: readonly CodexBundledModel[],
  proxyModels: readonly CodexProxyModelSpec[],
): CodexHybridCatalogBlueprint {
  const index = buildBundledIndex(bundledModels);
  const synthesized: CodexBundledModel[] = [];
  const seenProxySlugs = new Set<string>();
  const orderedProxyModels = [...proxyModels]
    .map((spec) => ({ ...spec, id: spec.id.trim() }))
    .filter((spec) => Boolean(spec.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (let i = 0; i < orderedProxyModels.length; i++) {
    const normalizedSpec = orderedProxyModels[i];
    const id = normalizedSpec.id;
    if (seenProxySlugs.has(id)) continue;
    seenProxySlugs.add(id);
    const matched = lookupBundledModel(id, index);
    if (matched) {
      if (matched.slug === id && !requiresOverrideForExactBundledMatch(matched, normalizedSpec)) {
        continue;
      }
      synthesized.push(cloneAndAdaptBundledModel(matched, normalizedSpec));
    } else {
      synthesized.push(buildGenericNonGptModel(normalizedSpec, i));
    }
  }

  // Keep every un-overridden bundled native model intact while guaranteeing unique slugs.
  const overriddenSlugs = new Set(synthesized.map((entry) => entry.slug));
  const models: CodexBundledModel[] = [
    ...synthesized,
    ...bundledModels.filter((entry) => !overriddenSlugs.has(entry.slug)),
  ];
  const slugs = new Set<string>();
  const contextWindows = new Map<string, number>();
  for (const entry of models) {
    slugs.add(entry.slug);
    if (
      !contextWindows.has(entry.slug) &&
      typeof entry.context_window === 'number' &&
      Number.isSafeInteger(entry.context_window) &&
      entry.context_window > 0
    ) {
      contextWindows.set(entry.slug, entry.context_window);
    }
  }

  const payload = { models };
  const json = JSON.stringify(payload);
  const fingerprint = createHash('sha256').update(json).digest('hex');
  return { payload, json, fingerprint, slugs, contextWindows };
}

export function collectProxyModelSpecs(
  resolved: ResolvedProvider,
  providerCatalog: ReplyModels | undefined,
  extraModels: readonly string[] = [],
): CodexProxyModelSpec[] {
  const byId = new Map<string, CodexProxyModelSpec>();
  const authoritative = providerCatalog?.controls?.effort === true;
  const serviceTiersDisabled = providerCatalog?.controls?.serviceTier === false;
  for (const model of providerCatalog?.models ?? []) {
    const id = model.id.trim();
    if (!id || byId.has(id)) continue;
    const rawEfforts = Array.isArray(model.efforts) ? model.efforts : [];
    const serviceTiers = serviceTiersDisabled ? [] : readModelServiceTiers(model);
    const defaultServiceTier = serviceTiersDisabled
      ? undefined
      : readModelDefaultServiceTier(model);
    byId.set(id, {
      id,
      name: model.name,
      efforts: rawEfforts,
      defaultEffort: model.defaultEffort,
      authoritativeEfforts: authoritative || rawEfforts.length > 0,
      ...(serviceTiers.length > 0 && { serviceTiers }),
      ...(defaultServiceTier && { defaultServiceTier }),
      acceptsImages: model.acceptsImages,
    });
  }
  const fallbackIds = [
    ...(resolved.profile.defaultModel?.trim() ? [resolved.profile.defaultModel.trim()] : []),
    ...(resolved.profile.models ?? []).map((id) => id.trim()).filter(Boolean),
    ...extraModels.map((id) => id.trim()).filter(Boolean),
  ];
  for (const id of fallbackIds) {
    if (!byId.has(id)) byId.set(id, { id });
  }
  if (byId.size === 0) byId.set('gpt-5.4', { id: 'gpt-5.4' });
  return [...byId.values()];
}

export async function writeCodexModelCatalogFile(
  blueprint: CodexHybridCatalogBlueprint,
): Promise<WrittenCodexModelCatalog> {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-catalog-'));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await chmod(dir, 0o700);
    const tmpPath = join(dir, 'catalog.json.tmp');
    const finalPath = join(dir, 'catalog.json');
    await writeFile(tmpPath, blueprint.json, { mode: 0o600 });
    await rename(tmpPath, finalPath);
    const { fingerprint, slugs, contextWindows } = blueprint;
    return { path: finalPath, fingerprint, slugs, contextWindows, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function buildProxyCatalogContext(params: {
  executable: string;
  home: string;
  resolved: ResolvedProvider;
  requestedModel?: string;
  extraModels: readonly string[];
  fetchModels?: () => Promise<ReplyModels | undefined>;
  fallbackCatalog?: ReplyModels;
}): Promise<{
  blueprint?: CodexHybridCatalogBlueprint;
  liveCatalog?: ReplyModels;
  contextWindowPolluted: boolean;
}> {
  const [bundledModels, liveCatalog, contextWindowPolluted] = await Promise.all([
    loadBundledCodexModels(params.executable, params.home),
    params.fetchModels ? params.fetchModels().catch(() => undefined) : Promise.resolve(undefined),
    hasConfigModelContextWindow(params.home),
  ]);
  const proxySpecs = collectProxyModelSpecs(
    params.resolved,
    liveCatalog ?? params.fallbackCatalog,
    params.extraModels,
  );
  const blueprint =
    bundledModels.length > 0 || shouldEmitFallbackCatalogWithoutBundled(proxySpecs)
      ? synthesizeHybridCodexCatalog(bundledModels, proxySpecs)
      : undefined;
  return { blueprint, liveCatalog, contextWindowPolluted };
}

const proxyLaunchPreset = createCodexLaunchPreset();

export async function prepareProxyLaunch(params: {
  resolved: ResolvedProvider;
  launchModel: string;
  remoteCompaction?: 'v2';
  blueprint?: CodexHybridCatalogBlueprint;
}): Promise<{
  clientArgs: string[];
  childOnlyEnv: Readonly<Record<string, string>>;
  writtenCatalog?: WrittenCodexModelCatalog;
  releaseAll: () => Promise<void>;
}> {
  let writtenCatalog: WrittenCodexModelCatalog | undefined;
  let released = false;
  const releaseAll = async () => {
    if (released) return;
    released = true;
    try {
      await writtenCatalog?.cleanup();
    } finally {
      await params.resolved.release?.();
    }
  };
  try {
    if (params.blueprint) writtenCatalog = await writeCodexModelCatalogFile(params.blueprint);
    const { profile, apiKey } = params.resolved;
    const prepared = proxyLaunchPreset.prepare(
      {
        mode: 'override',
        model: params.launchModel,
        providerId: profile.id,
        providerName: profile.label,
        baseUrl: profile.baseUrl!,
        wireApi: 'responses',
        ...(apiKey && { apiKeyEnv: 'PIER_CODEX_PROVIDER_KEY' }),
        requiresOpenAiAuth: false,
        supportsWebSockets: false,
        ...(writtenCatalog && { modelCatalogJson: writtenCatalog.path }),
        ...(params.remoteCompaction && { remoteCompaction: params.remoteCompaction }),
        streamMaxRetries: 0,
        disableApps: true,
        ...(profile.publicHeaders && { publicHeaders: profile.publicHeaders }),
      },
      apiKey ? { apiKey } : undefined,
    );
    return { ...prepared, writtenCatalog, releaseAll };
  } catch (error) {
    await releaseAll();
    throw new PierError(
      'invalid_provider',
      error instanceof Error ? `代理通道配置无效：${error.message}` : '代理通道配置无效。',
      400,
    );
  }
}

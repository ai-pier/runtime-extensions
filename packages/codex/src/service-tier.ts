import {
  findReplyModel,
  PierError,
  validateReplySettings,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
  type SessionProviderResolver,
} from '@ai-pier/core';

export const STANDARD_CODEX_SERVICE_TIER = 'default';

const SERVICE_TIER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export interface CodexServiceTierOption {
  id: string;
  name: string;
  description: string;
}

export type ReplySettingsWithServiceTier = ReplySettings & {
  serviceTier?: string;
};

export type ReplyModelWithServiceTiers = ReplyModel & {
  serviceTiers?: CodexServiceTierOption[];
  defaultServiceTier?: string;
};

export type ReplyModelsWithServiceTiers = Omit<ReplyModels, 'current' | 'models'> & {
  current?: ReplySettingsWithServiceTier;
  models: ReplyModelWithServiceTiers[];
};

export function normalizeCodexServiceTierId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SERVICE_TIER_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

export function readReplyServiceTier(settings: ReplySettings | undefined): string | undefined {
  if (!settings || typeof settings !== 'object') return undefined;
  const candidate = (settings as ReplySettingsWithServiceTier).serviceTier;
  return normalizeCodexServiceTierId(candidate);
}

export function readModelServiceTiers(
  model: ReplyModel | undefined,
): readonly CodexServiceTierOption[] {
  if (!model || typeof model !== 'object') return [];
  const raw = (model as ReplyModelWithServiceTiers).serviceTiers;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const result: CodexServiceTierOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = normalizeCodexServiceTierId(entry.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    result.push({ id, name, description });
  }
  return result;
}

export function readModelDefaultServiceTier(model: ReplyModel | undefined): string | undefined {
  if (!model || typeof model !== 'object') return undefined;
  return normalizeCodexServiceTierId((model as ReplyModelWithServiceTiers).defaultServiceTier);
}

export function normalizeNativeCodexServiceTiers(
  rawTiers: readonly { id: string; name: string; description: string }[] | undefined,
  rawAdditionalSpeedTiers: readonly string[] | undefined,
): CodexServiceTierOption[] {
  if (Array.isArray(rawTiers)) {
    const tiers: CodexServiceTierOption[] = [];
    const seen = new Set<string>();
    for (const entry of rawTiers) {
      const id = normalizeCodexServiceTierId(entry.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      tiers.push({
        id,
        name: entry.name.trim() || id,
        description: entry.description.trim(),
      });
    }
    return tiers;
  }
  if (!Array.isArray(rawAdditionalSpeedTiers) || rawAdditionalSpeedTiers.length === 0) return [];
  const tiers: CodexServiceTierOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawAdditionalSpeedTiers) {
    const id = normalizeCodexServiceTierId(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tiers.push({
      id,
      name: id === 'fast' ? 'Fast' : id,
      description: '',
    });
  }
  return tiers;
}

export function isAllowedCodexServiceTier(
  model: ReplyModel | undefined,
  serviceTier: string | undefined,
): boolean {
  const normalized = normalizeCodexServiceTierId(serviceTier);
  if (!normalized || !model) return false;
  const tiers = readModelServiceTiers(model);
  if (tiers.length === 0) return false;
  return normalized === STANDARD_CODEX_SERVICE_TIER || tiers.some((tier) => tier.id === normalized);
}

export function validateCodexNativeServiceTier(
  catalog: ReplyModels,
  settings: ReplySettings | undefined,
): string | undefined {
  const raw = (settings as ReplySettingsWithServiceTier | undefined)?.serviceTier;
  if (raw === undefined) return undefined;
  const normalized = normalizeCodexServiceTierId(raw);
  if (!normalized) {
    throw new PierError('reply_settings_invalid', '原生客户端当前不支持所选速度档位。', 409);
  }
  const model = findReplyModel(
    catalog.models,
    settings?.model ??
      catalog.current?.model ??
      catalog.models.find((entry) => entry.isDefault)?.id,
  );
  if (!isAllowedCodexServiceTier(model, normalized)) {
    throw new PierError('reply_settings_invalid', '原生客户端当前不支持所选速度档位。', 409);
  }
  return normalized;
}

export async function resolveCodexProxyServiceTier(
  providers: SessionProviderResolver | undefined,
  providerId: string,
  effectiveModel: string | undefined,
  requestedServiceTier: string | undefined,
): Promise<string | undefined> {
  const normalized = normalizeCodexServiceTierId(requestedServiceTier);
  if (!normalized) return undefined;
  // Fail closed: without an authoritative proxy catalog declaring serviceTiers, never send one.
  if (!providers?.models) return undefined;
  let catalog: ReplyModels;
  try {
    catalog = await providers.models(providerId, {
      currentModel: effectiveModel,
    });
  } catch {
    return undefined;
  }
  if (catalog.models.length === 0) return undefined;
  const model = findReplyModel(
    catalog.models,
    effectiveModel ?? catalog.current?.model ?? catalog.models.find((entry) => entry.isDefault)?.id,
  );
  return isAllowedCodexServiceTier(model, normalized) ? normalized : undefined;
}

export function hasRawServiceTier(settings: ReplySettings | undefined): boolean {
  return Boolean(settings && (settings as ReplySettingsWithServiceTier).serviceTier !== undefined);
}

export async function resolveCodexReplySettings(params: {
  isProxy: boolean;
  providerId: string;
  settings: ReplySettings | undefined;
  hasImages: boolean;
  effectiveModel: string | undefined;
  fallbackModel?: string;
  providers: SessionProviderResolver | undefined;
  loadNativeCatalog: () => Promise<ReplyModels>;
  resolveProxyEffort: (
    providers: SessionProviderResolver | undefined,
    providerId: string,
    effectiveModel: string | undefined,
    requestedEffort: string | undefined,
  ) => Promise<string | undefined>;
}): Promise<{ effectiveEffort: string | undefined; effectiveServiceTier: string | undefined }> {
  const { settings } = params;
  let validatedNativeServiceTier: string | undefined;
  if (!params.isProxy && (settings?.model || settings?.effort || hasRawServiceTier(settings))) {
    const catalog = await params.loadNativeCatalog();
    if (settings?.model || settings?.effort) {
      validateReplySettings(catalog, settings, params.hasImages);
    }
    validatedNativeServiceTier = validateCodexNativeServiceTier(catalog, settings);
  }
  const modelForProxy = params.effectiveModel ?? params.fallbackModel;
  const effectiveEffort = params.isProxy
    ? await params.resolveProxyEffort(
        params.providers,
        params.providerId,
        modelForProxy,
        settings?.effort,
      )
    : settings?.effort;
  const effectiveServiceTier = params.isProxy
    ? await resolveCodexProxyServiceTier(
        params.providers,
        params.providerId,
        modelForProxy,
        readReplyServiceTier(settings),
      )
    : validatedNativeServiceTier;
  return { effectiveEffort, effectiveServiceTier };
}

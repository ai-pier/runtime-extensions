import { channel } from 'node:diagnostics_channel';
import {
  findReplyModel,
  nativeProviderId,
  PierError,
  validateReplySettings,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
  type SessionProviderResolver,
} from '@ai-pier/core';

const serviceTierDiagnostics = channel('ai-pier.codex.observation');

export function reportCodexServiceTierDiagnostic(stage: string, error: unknown): void {
  serviceTierDiagnostics.publish({
    stage,
    code: error instanceof PierError ? error.code : 'catalog_unavailable',
  });
}

export const STANDARD_CODEX_SERVICE_TIER = 'default';

const SERVICE_TIER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export interface CodexServiceTierOption {
  id: string;
  name?: string;
  description?: string;
}

export type ReplySettingsWithServiceTier = ReplySettings & {
  serviceTier?: string;
};

export type ReplyModelWithServiceTiers = ReplyModel & {
  serviceTiers?: readonly CodexServiceTierOption[];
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
  options?: { allowImplicitDefault?: boolean },
): boolean {
  const normalized = normalizeCodexServiceTierId(serviceTier);
  if (!normalized || !model) return false;
  const tiers = readModelServiceTiers(model);
  if (tiers.length === 0) return false;
  if (tiers.some((tier) => tier.id === normalized)) return true;
  return options?.allowImplicitDefault !== false && normalized === STANDARD_CODEX_SERVICE_TIER;
}

export function validateCodexNativeServiceTier(
  catalog: ReplyModels,
  settings: ReplySettings | undefined,
): string | undefined {
  const raw = (settings as ReplySettingsWithServiceTier | undefined)?.serviceTier;
  if (raw === undefined) return undefined;
  if (catalog.controls?.serviceTier === false) {
    throw new PierError('reply_settings_unavailable', '该会话的这项设置由原生客户端管理。', 409);
  }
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

export function hasRawServiceTier(settings: ReplySettings | undefined): boolean {
  return Boolean(
    settings &&
    Object.hasOwn(settings, 'serviceTier') &&
    (settings as Record<string, unknown>).serviceTier !== undefined,
  );
}

export async function resolveCodexProxyServiceTier(
  providers: SessionProviderResolver | undefined,
  providerId: string,
  effectiveModel: string | undefined,
  settings: ReplySettings | undefined,
): Promise<string | undefined> {
  if (!hasRawServiceTier(settings)) return undefined;
  const raw = (settings as Record<string, unknown>).serviceTier;
  const normalized = normalizeCodexServiceTierId(raw);
  if (!normalized) {
    throw new PierError('reply_settings_invalid', '所选速度档位无效。', 400);
  }
  // Fail closed: explicit serviceTier requests require an authoritative proxy catalog declaring it.
  if (!providers?.models) {
    throw new PierError('reply_settings_unavailable', '当前代理通道未声明速度档位能力。', 409);
  }
  let catalog: ReplyModels;
  try {
    catalog = await providers.models(providerId, {
      currentModel: effectiveModel,
    });
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw new PierError(
      'reply_settings_unavailable',
      '无法校验代理通道的速度档位支持情况，请稍后重试。',
      503,
    );
  }
  if (catalog.controls?.serviceTier === false) {
    throw new PierError('reply_settings_unavailable', '当前代理通道未声明速度档位能力。', 409);
  }
  if (catalog.models.length === 0) {
    throw new PierError(
      'reply_settings_unavailable',
      '当前代理通道未声明可用模型与速度档位。',
      409,
    );
  }
  const model = findReplyModel(
    catalog.models,
    effectiveModel ?? catalog.current?.model ?? catalog.models.find((entry) => entry.isDefault)?.id,
  );
  if (!isAllowedCodexServiceTier(model, normalized, { allowImplicitDefault: false })) {
    throw new PierError('reply_settings_invalid', '当前代理通道或所选模型不支持该速度档位。', 409);
  }
  return normalized;
}

export interface PendingServiceTierRecord {
  tier: string | undefined;
  rolloutRevision?: string;
}

export function resolveAuthoritativeCodexServiceTier(params: {
  threadServiceTier: string | null | undefined;
  rollout: { serviceTierSeen?: boolean; serviceTier?: string; revision?: string };
  remembered: PendingServiceTierRecord | undefined;
  onStaleRemembered?: () => void;
}): string | undefined {
  // 1. Explicit serviceTier from native thread/read RPC (string or explicit null) is authoritative.
  if (params.threadServiceTier !== undefined) {
    const normalized = normalizeCodexServiceTierId(params.threadServiceTier);
    if (params.remembered && params.remembered.tier !== normalized) {
      params.onStaleRemembered?.();
    }
    return normalized;
  }
  // 2. Persisted rollout thread_settings_applied / turn_context is the durable source of truth.
  if (params.rollout.serviceTierSeen) {
    if (
      params.remembered &&
      params.remembered.rolloutRevision !== undefined &&
      params.rollout.revision === params.remembered.rolloutRevision
    ) {
      return params.remembered.tier;
    }
    if (params.remembered) params.onStaleRemembered?.();
    return params.rollout.serviceTier;
  }
  // 3. Before rollout flushes (or when no rollout file exists), return pending remembered tier.
  return params.remembered?.tier;
}

export function filterCodexServiceTierForCatalog(
  catalog: ReplyModels | undefined,
  modelId: string | undefined,
  serviceTier: string | undefined,
  options?: { allowImplicitDefault?: boolean },
): string | undefined {
  const normalized = normalizeCodexServiceTierId(serviceTier);
  if (!normalized) return undefined;
  if (!catalog || catalog.controls?.serviceTier === false || catalog.models.length === 0)
    return undefined;
  const model = findReplyModel(
    catalog.models,
    modelId ?? catalog.current?.model ?? catalog.models.find((entry) => entry.isDefault)?.id,
  );
  return isAllowedCodexServiceTier(model, normalized, options) ? normalized : undefined;
}

export async function projectCodexServiceTierForDetail(params: {
  rawServiceTier: string | undefined;
  assignedProviderId: string | undefined;
  modelId: string | undefined;
  providers: SessionProviderResolver | undefined;
  loadNativeCatalog: () => Promise<ReplyModels>;
}): Promise<string | undefined> {
  const normalized = normalizeCodexServiceTierId(params.rawServiceTier);
  if (!normalized) return undefined;
  if (params.assignedProviderId && params.assignedProviderId !== nativeProviderId) {
    if (!params.providers?.models) return undefined;
    try {
      const catalog = await params.providers.models(params.assignedProviderId, {
        currentModel: params.modelId,
      });
      return filterCodexServiceTierForCatalog(catalog, params.modelId, normalized, {
        allowImplicitDefault: false,
      });
    } catch (error) {
      serviceTierDiagnostics.publish({
        stage: 'detail-service-tier-proxy',
        code: error instanceof PierError ? error.code : 'catalog_unavailable',
      });
      return undefined;
    }
  }
  try {
    const catalog = await params.loadNativeCatalog();
    return filterCodexServiceTierForCatalog(catalog, params.modelId, normalized);
  } catch (error) {
    serviceTierDiagnostics.publish({
      stage: 'detail-service-tier-native',
      code: error instanceof PierError ? error.code : 'catalog_unavailable',
    });
    return normalized;
  }
}

export async function shouldClearStaleCodexServiceTier(params: {
  isProxy: boolean;
  providerId: string;
  targetModel: string | undefined;
  priorServiceTier: string | undefined;
  providers: SessionProviderResolver | undefined;
  loadNativeCatalog: () => Promise<ReplyModels>;
}): Promise<boolean> {
  const prior = normalizeCodexServiceTierId(params.priorServiceTier);
  if (!prior) return false;
  if (params.isProxy) {
    if (!params.providers?.models) return true;
    try {
      const catalog = await params.providers.models(params.providerId, {
        currentModel: params.targetModel,
      });
      return (
        filterCodexServiceTierForCatalog(catalog, params.targetModel, prior, {
          allowImplicitDefault: false,
        }) === undefined
      );
    } catch (error) {
      serviceTierDiagnostics.publish({
        stage: 'clear-service-tier-proxy',
        code: error instanceof PierError ? error.code : 'catalog_unavailable',
      });
      return true;
    }
  }
  try {
    const catalog = await params.loadNativeCatalog();
    return filterCodexServiceTierForCatalog(catalog, params.targetModel, prior) === undefined;
  } catch (error) {
    serviceTierDiagnostics.publish({
      stage: 'clear-service-tier-native',
      code: error instanceof PierError ? error.code : 'catalog_unavailable',
    });
    return false;
  }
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
      const { serviceTier: _ignoredServiceTier, ...modelAndEffortSettings } =
        settings as ReplySettingsWithServiceTier;
      validateReplySettings(catalog, modelAndEffortSettings, params.hasImages);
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
        settings,
      )
    : validatedNativeServiceTier;
  return { effectiveEffort, effectiveServiceTier };
}

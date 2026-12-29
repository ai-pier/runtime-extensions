import { z } from 'zod';
import {
  findReplyModel,
  nativeProviderId,
  normalizeReplyEffortId,
  PierError,
  type ReplyModels,
  type SessionProviderResolver,
} from '@ai-pier/core';
import { decode, nativeModel, type FullThread } from './protocol.ts';
import {
  filterCodexServiceTierForCatalog,
  normalizeCodexServiceTierId,
  normalizeNativeCodexServiceTiers,
  projectCodexServiceTierForDetail,
  readReplyServiceTier,
  reportCodexServiceTierDiagnostic,
  type ReplyModelsWithServiceTiers,
  type ReplyModelWithServiceTiers,
  type ReplySettingsWithServiceTier,
} from './service-tier.ts';
import type { CodexRpc } from './transport.ts';

export { resolveCodexProxyServiceTier } from './service-tier.ts';

export const DEFAULT_CODEX_MODEL_FRESH_TTL_MS = 10 * 60_000;
export const DEFAULT_CODEX_MODEL_STALE_TTL_MS = 60 * 60_000;

export interface CodexModelCatalogBase {
  controls: ReplyModels['controls'];
  models: ReplyModels['models'];
}

export interface CodexModelReadOptions {
  providerId?: string;
  refresh?: boolean;
}

export interface CodexModelCacheOptions {
  freshTtlMs?: number;
  staleTtlMs?: number;
  now?: () => number;
  load?: (rpc: CodexRpc) => Promise<CodexModelCatalogBase>;
}

export type CodexCurrentSelectionSource = Pick<
  FullThread,
  'model' | 'reasoningEffort' | 'serviceTier'
> & {
  permissionMode?: string;
};

export interface CodexModelCache {
  read(rpc: CodexRpc, options?: CodexModelReadOptions): Promise<CodexModelCatalogBase>;
  readForThread(
    rpc: CodexRpc,
    thread?: CodexCurrentSelectionSource,
    options?: CodexModelReadOptions,
  ): Promise<ReplyModels>;
  clear(): void;
}

interface CacheSlot {
  cached?: { at: number; catalog: CodexModelCatalogBase };
  inFlight?: Promise<CodexModelCatalogBase>;
}

const modelListPage = z.object({
  data: z.array(nativeModel),
  nextCursor: z.string().nullish(),
});

function classifyCodexEffortKinds(
  efforts: readonly { id: string }[],
): Record<string, 'standard' | 'auto-delegate' | 'persistent'> | undefined {
  if (efforts.length === 0) return undefined;
  const kinds: Record<string, 'standard' | 'auto-delegate' | 'persistent'> = {};
  for (const { id } of efforts) {
    if (id === 'ultra' || id === 'persistent') kinds[id] = 'persistent';
    else if (id === 'auto') kinds[id] = 'auto-delegate';
    else kinds[id] = 'standard';
  }
  return kinds;
}

export async function fetchCodexModelCatalog(rpc: CodexRpc): Promise<CodexModelCatalogBase> {
  const entries: Array<z.infer<typeof nativeModel>> = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: z.infer<typeof modelListPage> = decode(
      modelListPage,
      await rpc.request('model/list', {
        includeHidden: false,
        limit: 100,
        ...(cursor != null && { cursor }),
      }),
      'model/list',
    );
    entries.push(...page.data);
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (cursors.has(cursor)) {
        throw new PierError('codex_protocol', 'Codex returned a repeated pagination cursor.', 502);
      }
      cursors.add(cursor);
    }
  } while (cursor !== null);

  const models = new Map<string, ReplyModelWithServiceTiers>();
  for (const entry of entries) {
    if (entry.hidden || models.has(entry.model)) continue;
    const efforts = entry.supportedReasoningEfforts.map((effort) => ({
      id: effort.reasoningEffort,
      description: effort.description,
    }));
    const effortKinds = classifyCodexEffortKinds(efforts);
    const serviceTiers = normalizeNativeCodexServiceTiers(
      entry.serviceTiers,
      entry.additionalSpeedTiers,
    );
    const defaultServiceTier = normalizeCodexServiceTierId(entry.defaultServiceTier);
    models.set(entry.model, {
      id: entry.model,
      name: entry.displayName,
      efforts,
      ...(effortKinds && { effortKinds }),
      ...(entry.defaultReasoningEffort && {
        defaultEffort: entry.defaultReasoningEffort,
        defaultSource: 'native' as const,
      }),
      ...(serviceTiers.length > 0 && { serviceTiers }),
      ...(defaultServiceTier && { defaultServiceTier }),
      acceptsImages: !entry.inputModalities || entry.inputModalities.includes('image'),
    });
  }
  return {
    controls: { model: true, effort: true },
    models: [...models.values()],
  };
}

export function buildCodexReplySelection(params: {
  model?: string | null;
  effort?: string | null;
  serviceTier?: string;
  permissionMode?: string;
}): ReplySettingsWithServiceTier | undefined {
  const model = params.model ?? undefined;
  const effort = model && params.effort ? params.effort : undefined;
  const serviceTier = params.serviceTier || undefined;
  const permissionMode = params.permissionMode || undefined;
  if (!model && !serviceTier && !permissionMode) return undefined;
  return {
    ...(model && { model }),
    ...(effort && { effort }),
    ...(serviceTier && { serviceTier }),
    ...(permissionMode && { permissionMode }),
  };
}

export function attachCodexCurrent(
  base: CodexModelCatalogBase,
  thread?: CodexCurrentSelectionSource,
): ReplyModels {
  const serviceTier = filterCodexServiceTierForCatalog(
    { controls: base.controls, models: base.models },
    thread?.model ?? undefined,
    thread?.serviceTier ?? undefined,
  );
  const current = buildCodexReplySelection({
    model: thread?.model,
    effort: thread?.reasoningEffort,
    serviceTier,
    permissionMode: thread?.permissionMode,
  });
  const catalog: ReplyModelsWithServiceTiers = {
    controls: base.controls,
    models: base.models,
    ...(current && { current }),
  };
  return catalog;
}

export function attachProxyCurrent(
  catalog: ReplyModels,
  thread?: CodexCurrentSelectionSource,
): ReplyModels {
  const currentModel = catalog.current?.model ?? thread?.model ?? undefined;
  const permissionMode = thread?.permissionMode ?? catalog.current?.permissionMode;
  if (!currentModel) {
    const current = buildCodexReplySelection({ permissionMode });
    return current ? { ...catalog, current: { ...(catalog.current ?? {}), ...current } } : catalog;
  }
  const activeModel = findReplyModel(catalog.models, currentModel);
  const candidateEffort = normalizeReplyEffortId(
    catalog.current?.effort ?? thread?.reasoningEffort,
  );
  const validEffort =
    catalog.controls?.effort === true &&
    candidateEffort &&
    activeModel?.efforts.some((entry) => entry.id === candidateEffort)
      ? candidateEffort
      : undefined;
  const candidateServiceTier =
    readReplyServiceTier(catalog.current) ?? normalizeCodexServiceTierId(thread?.serviceTier);
  const validServiceTier = filterCodexServiceTierForCatalog(
    catalog,
    currentModel,
    candidateServiceTier,
  );
  const {
    effort: _droppedEffort,
    serviceTier: _droppedServiceTier,
    permissionMode: _droppedPermissionMode,
    ...restCurrent
  } = (catalog.current ?? {}) as ReplySettingsWithServiceTier;
  const nextCurrent: ReplySettingsWithServiceTier = {
    ...restCurrent,
    ...buildCodexReplySelection({
      model: currentModel,
      effort: validEffort,
      serviceTier: validServiceTier,
      permissionMode,
    }),
  };
  return {
    ...catalog,
    current: nextCurrent,
  };
}

export async function projectCodexDetailSelection(params: {
  source: CodexCurrentSelectionSource;
  assignedProviderId: string | undefined;
  providers: SessionProviderResolver | undefined;
  loadNativeCatalog: () => Promise<ReplyModels>;
}): Promise<ReplySettingsWithServiceTier | undefined> {
  const { source, assignedProviderId, providers, loadNativeCatalog } = params;
  if (
    assignedProviderId &&
    assignedProviderId !== nativeProviderId &&
    providers?.models &&
    (source.serviceTier || source.reasoningEffort)
  ) {
    try {
      const catalog = await providers.models(assignedProviderId, {
        currentModel: source.model ?? undefined,
        currentEffort: source.reasoningEffort ?? undefined,
      });
      return attachProxyCurrent(catalog, source).current as
        | ReplySettingsWithServiceTier
        | undefined;
    } catch (error) {
      reportCodexServiceTierDiagnostic('detail-selection-proxy', error);
      return buildCodexReplySelection({
        model: source.model,
        effort: source.reasoningEffort,
        permissionMode: source.permissionMode,
      });
    }
  }
  const serviceTier = await projectCodexServiceTierForDetail({
    rawServiceTier: source.serviceTier ?? undefined,
    assignedProviderId,
    modelId: source.model ?? undefined,
    providers,
    loadNativeCatalog,
  });
  return buildCodexReplySelection({
    model: source.model,
    effort: source.reasoningEffort,
    serviceTier,
    permissionMode: source.permissionMode,
  });
}

export async function resolveCodexProxyEffort(
  providers: SessionProviderResolver | undefined,
  providerId: string,
  effectiveModel: string | undefined,
  requestedEffort: string | undefined,
): Promise<string | undefined> {
  const normalized = normalizeReplyEffortId(requestedEffort);
  if (!normalized) return undefined;
  // Fail closed: without an authoritative proxy model catalog, never forward unverified effort.
  if (!providers?.models) return undefined;
  let catalog: ReplyModels;
  try {
    catalog = await providers.models(providerId, {
      currentModel: effectiveModel,
    });
  } catch {
    return undefined;
  }
  if (catalog.controls?.effort !== true || catalog.models.length === 0) return undefined;
  const model = findReplyModel(
    catalog.models,
    effectiveModel ?? catalog.current?.model ?? catalog.models.find((m) => m.isDefault)?.id,
  );
  if (!model || !model.efforts.some((entry) => entry.id === normalized)) return undefined;
  return normalized;
}

export function createCodexModelCache(options: CodexModelCacheOptions = {}): CodexModelCache {
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_CODEX_MODEL_FRESH_TTL_MS;
  const staleTtlMs = Math.max(freshTtlMs, options.staleTtlMs ?? DEFAULT_CODEX_MODEL_STALE_TTL_MS);
  const now = options.now ?? Date.now;
  const load = options.load ?? fetchCodexModelCatalog;

  let slots = new WeakMap<CodexRpc, Map<string, CacheSlot>>();

  function slotFor(rpc: CodexRpc, providerId: string): CacheSlot {
    let byProvider = slots.get(rpc);
    if (!byProvider) {
      byProvider = new Map();
      slots.set(rpc, byProvider);
    }
    let slot = byProvider.get(providerId);
    if (!slot) {
      slot = {};
      byProvider.set(providerId, slot);
    }
    return slot;
  }

  function fetchCatalog(
    rpc: CodexRpc,
    slot: CacheSlot,
    background: boolean,
  ): Promise<CodexModelCatalogBase> {
    if (!slot.inFlight) {
      const task = load(rpc)
        .then((catalog) => {
          if (catalog.models.length > 0) {
            slot.cached = { at: now(), catalog };
          }
          return catalog;
        })
        .finally(() => {
          if (slot.inFlight === task) slot.inFlight = undefined;
        });
      slot.inFlight = task;
    }
    const current = slot.inFlight;
    if (background) {
      // Suppress unhandled rejections on detached refreshes while preserving rejection for awaiters.
      void current.catch(() => {});
    }
    return current;
  }

  async function read(
    rpc: CodexRpc,
    readOptions?: CodexModelReadOptions,
  ): Promise<CodexModelCatalogBase> {
    const providerId = readOptions?.providerId ?? nativeProviderId;
    const slot = slotFor(rpc, providerId);
    if (readOptions?.refresh) {
      return fetchCatalog(rpc, slot, false);
    }
    if (slot.cached) {
      const age = now() - slot.cached.at;
      if (age >= 0 && age < freshTtlMs) {
        return slot.cached.catalog;
      }
      if (age < staleTtlMs) {
        fetchCatalog(rpc, slot, true);
        return slot.cached.catalog;
      }
    }
    return fetchCatalog(rpc, slot, false);
  }

  return {
    read,
    async readForThread(rpc, thread, readOptions) {
      const base = await read(rpc, readOptions);
      return attachCodexCurrent(base, thread);
    },
    clear() {
      slots = new WeakMap();
    },
  };
}

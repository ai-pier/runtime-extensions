import { randomUUID } from 'node:crypto';
import {
  PierError,
  type NativeStreamUpdate,
  type PierMcpAccess,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type SessionMcpProvider,
} from '@ai-pier/core';
import {
  acpSessionInitResult,
  agyFullAccessModeId,
  currentSelection,
  decodeAcp,
  resolveAcpSelection,
  toAcpMcpServers,
  type AcpSessionInitResult,
} from './protocol.ts';
import {
  isAgyTransportDisconnectError,
  preWriteRuntimeUnavailable,
  toPreWriteRuntimeUnavailable,
} from './disconnect-errors.ts';
import { mergePreservedSettings } from './native-settings.ts';
import {
  MAX_SUBMITTED_TURNS_PER_SESSION,
  type ActiveTurn,
  type ManagedSession,
  type RecordAcpModels,
  type SessionRegistry,
  type SubmittedTurn,
} from './session.ts';
import type { AgyRpc } from './transport.ts';
import type { AgyTransportPool } from './transport-pool.ts';
import { textDigest } from './turns.ts';

export function promptTransition(stopReason: unknown) {
  return stopReason === 'cancelled' || stopReason === 'canceled'
    ? 'turn.interrupted'
    : 'turn.completed';
}

export function createActiveTurn(params: {
  rpc: AgyRpc;
  text: string;
  images: readonly ReplyImage[];
  baseTurnCount: number;
  localBaseAnchored: boolean;
  requestId?: string;
  onStream?: (update: NativeStreamUpdate) => void;
}): ActiveTurn {
  return {
    turnId: `turn-${params.baseTurnCount}-${randomUUID().slice(0, 8)}`,
    rpc: params.rpc,
    promptOwner: 1,
    steerQueue: Promise.resolve(),
    questions: new Map(),
    requestId: params.requestId,
    userText: params.text,
    userImages: [...params.images],
    baseTurnCount: params.baseTurnCount,
    localBaseAnchored: params.localBaseAnchored,
    steers: [],
    startedAt: new Date().toISOString(),
    onStream: params.onStream,
    closedStreams: new Set(),
    streamSegmentSeq: 0,
    streamedById: new Map(),
    liveAccumulated: new Map(),
    livePhases: new Map(),
    liveChanged: new Set(),
    liveSegmentIndex: 0,
    seenToolCallIds: new Set(),
    liveUpdates: [],
    admitted: false,
  };
}

// The active turn and its submission share a single ordered list of confirmed steers.
export function trackSubmission(entry: ManagedSession, turn: ActiveTurn) {
  const text = turn.userText.trim();
  const submitted: SubmittedTurn = {
    baseTurnCount: turn.baseTurnCount,
    localBaseAnchored: turn.localBaseAnchored,
    requestId: turn.requestId,
    userTextHash: text ? textDigest(text) : '',
    hasUserImages: turn.userImages.length > 0,
    steers: turn.steers,
    segments: [],
  };
  turn.submittedTurn = submitted;
  entry.submittedTurns.delete(turn.baseTurnCount);
  entry.submittedTurns.set(turn.baseTurnCount, submitted);
  while (entry.submittedTurns.size > MAX_SUBMITTED_TURNS_PER_SESSION) {
    const oldest = entry.submittedTurns.keys().next().value;
    if (oldest === undefined) break;
    entry.submittedTurns.delete(oldest);
  }
}

export function bindManagedSession(
  registry: SessionRegistry,
  mcp: SessionMcpProvider | undefined,
  params: {
    nativeId: string;
    cwd: string;
    title: string;
    rpc: AgyRpc;
    wantBypass: boolean;
    permissionMode?: string;
    mcpAccess?: PierMcpAccess;
    forked?: boolean;
  },
): ManagedSession {
  if (params.mcpAccess) mcp!.remember(params.nativeId, params.mcpAccess);
  const entry = registry.getOrCreateManaged({
    nativeId: params.nativeId,
    cwd: params.cwd,
    title: params.title,
    updatedAt: new Date().toISOString(),
  });
  entry.loaded = true;
  if (params.forked) entry.forked = true;
  entry.rpc = params.rpc;
  entry.skipPermissions = params.wantBypass;
  entry.rpcBypass = params.wantBypass;
  entry.unloadAfterTurn = false;
  if (params.permissionMode) entry.preferredMode = params.permissionMode;
  entry.mcpAccess = params.mcpAccess;
  return entry;
}

export function assertSupportedAgySettings(settings: ReplySettings | undefined): void {
  if (
    settings &&
    Object.hasOwn(settings, 'serviceTier') &&
    (settings as Record<string, unknown>).serviceTier !== undefined
  ) {
    throw new PierError(
      'reply_settings_unavailable',
      'Agy CLI 不支持速度档位（serviceTier）设置。',
      409,
    );
  }
}

export interface ApplySessionSettingsOptions {
  /** Preserved effort from the previous session/transcript, validated against the live catalog after any model switch. */
  preservedEffort?: string;
  /** True when the initial catalog came from a full `availableModels` listing covering every model's efforts. */
  liveCatalogHasFullEfforts?: boolean;
  /** True when the initial catalog authoritatively lists effort options (or their absence) for the current model. */
  liveCatalogHasCurrentEfforts?: boolean;
  /** Cached/discovered model catalog used only when live responses omit effort options for a switched model. */
  fallbackCatalog?: ReplyModels;
  /** Lazy catalog lookup when a switched model returns no effort options and no cached catalog exists. */
  discoverFallbackModels?: () => Promise<ReplyModels | undefined>;
}

export function hasAuthoritativeEffortListing(result: AcpSessionInitResult): boolean {
  if ((result.models?.availableModels?.length ?? 0) > 0) return true;
  const options = result.configOptions;
  if (!Array.isArray(options) || options.length === 0) return false;
  if (!options.some((opt) => opt.id === 'model' || opt.category === 'model')) return false;
  const effortOpt = options.find(
    (opt) => opt.id === 'thought_level' || opt.category === 'thought_level',
  );
  return !effortOpt || Boolean(effortOpt.options?.length);
}

export async function applySessionSettings(
  rpc: AgyRpc,
  entry: ManagedSession,
  catalog: ReplyModels | undefined,
  recordAcpModels: RecordAcpModels,
  settings?: ReplySettings,
  options?: ApplySessionSettingsOptions,
) {
  if (!settings && !options?.preservedEffort) return;
  assertSupportedAgySettings(settings);
  const resolved = settings ? (catalog ? resolveAcpSelection(catalog, settings) : settings) : {};
  if (resolved.permissionMode === agyFullAccessModeId) {
    entry.currentSettings = { ...entry.currentSettings, permissionMode: agyFullAccessModeId };
  } else if (
    resolved.permissionMode &&
    resolved.permissionMode !== entry.currentSettings?.permissionMode
  ) {
    const rawMode = await rpc
      .request(
        'session/set_mode',
        { sessionId: entry.nativeId, modeId: resolved.permissionMode },
        { timeoutMs: 10_000 },
      )
      .catch((error) => {
        throw toPreWriteRuntimeUnavailable(error);
      });
    const returnedMode =
      rawMode && typeof rawMode === 'object'
        ? ((rawMode as Record<string, unknown>).currentModeId ??
          (rawMode as Record<string, unknown>).modeId)
        : undefined;
    if (typeof returnedMode === 'string' && returnedMode !== resolved.permissionMode) {
      throw new PierError(
        'permission_mode_unavailable',
        `Agy CLI 未应用所选权限模式（实际为 ${returnedMode}）。`,
        409,
      );
    }
    entry.currentSettings = { ...entry.currentSettings, permissionMode: resolved.permissionMode };
  }

  let liveCatalog = catalog;
  let liveHasCurrentEfforts = Boolean(options?.liveCatalogHasCurrentEfforts);
  const liveHasFullEfforts = Boolean(options?.liveCatalogHasFullEfforts);
  if (resolved.model && resolved.model !== entry.currentSettings?.model) {
    if (
      liveHasFullEfforts &&
      liveCatalog &&
      !liveCatalog.models.some((m) => m.id === resolved.model)
    ) {
      throw new PierError('reply_settings_invalid', '所选模型当前不可用。', 409);
    }
    const raw = await rpc
      .request(
        'session/set_config_option',
        { sessionId: entry.nativeId, configId: 'model', value: resolved.model },
        { timeoutMs: 10_000 },
      )
      .catch((error) => {
        throw toPreWriteRuntimeUnavailable(error);
      });
    if (raw && typeof raw === 'object' && ('configOptions' in raw || 'models' in raw)) {
      const response = raw as AcpSessionInitResult;
      const updated = recordAcpModels(response, entry);
      const actualModel = updated.current?.model ?? entry.currentSettings?.model;
      const expectedModel = catalog
        ? resolveAcpSelection(catalog, { model: resolved.model }).model
        : resolved.model;
      const normalizedActual =
        actualModel && catalog
          ? (resolveAcpSelection(catalog, { model: actualModel }).model ?? actualModel)
          : actualModel;
      if (normalizedActual && expectedModel && normalizedActual !== expectedModel) {
        throw new PierError(
          'reply_settings_mismatch',
          `Agy CLI 未确认切换模型到 ${resolved.model}（当前仍为 ${actualModel}）。`,
          409,
        );
      }
      if (hasAuthoritativeEffortListing(response)) {
        liveCatalog = updated;
        liveHasCurrentEfforts = true;
      } else {
        liveHasCurrentEfforts = liveHasFullEfforts;
      }
    } else {
      const { effort: _staleEffort, ...rest } = entry.currentSettings ?? {};
      entry.currentSettings = { ...rest, model: resolved.model };
      liveHasCurrentEfforts = liveHasFullEfforts;
    }
  }

  const activeModelId = resolved.model ?? entry.currentSettings?.model;
  const liveTarget = activeModelId
    ? liveCatalog?.models.find((item) => item.id === activeModelId)
    : undefined;

  let targetEffort = resolved.effort;
  if (targetEffort) {
    if (
      liveHasCurrentEfforts &&
      liveTarget &&
      !liveTarget.efforts.some((level) => level.id === targetEffort)
    ) {
      throw new PierError('reply_settings_invalid', '所选模型不支持该思考深度。', 409);
    }
  } else if (options?.preservedEffort) {
    let effortCatalog: ReplyModels | undefined;
    if (liveHasCurrentEfforts) {
      effortCatalog = liveCatalog;
    } else {
      effortCatalog = options.fallbackCatalog ?? (await options.discoverFallbackModels?.());
    }
    const effortTarget = activeModelId
      ? effortCatalog?.models.find((item) => item.id === activeModelId)
      : undefined;
    if (effortTarget?.efforts.some((level) => level.id === options.preservedEffort)) {
      targetEffort = options.preservedEffort;
    }
  }

  if (targetEffort && targetEffort !== entry.currentSettings?.effort) {
    const raw = await rpc
      .request(
        'session/set_config_option',
        { sessionId: entry.nativeId, configId: 'thought_level', value: targetEffort },
        { timeoutMs: 10_000 },
      )
      .catch((error) => {
        throw toPreWriteRuntimeUnavailable(error);
      });
    if (raw && typeof raw === 'object' && ('configOptions' in raw || 'models' in raw)) {
      const updated = recordAcpModels(raw as AcpSessionInitResult, entry);
      const actualEffort = updated.current?.effort ?? entry.currentSettings?.effort;
      if (actualEffort !== targetEffort) {
        throw new PierError(
          'reply_settings_mismatch',
          `Agy CLI 未确认切换思考深度到 ${targetEffort}（当前仍为 ${actualEffort ?? 'unknown'}）。`,
          409,
        );
      }
    } else {
      entry.currentSettings = { ...entry.currentSettings, effort: targetEffort };
    }
  }
}

const NON_RECOVERABLE_SETTINGS_CODES = new Set([
  'reply_settings_invalid',
  'reply_settings_unavailable',
  'reply_settings_mismatch',
  'image_input_unavailable',
  'permission_mode_unavailable',
]);

export async function applySessionSettingsWithReconnect(params: {
  rpc: AgyRpc;
  entry: ManagedSession;
  catalog: ReplyModels | undefined;
  recordAcpModels: RecordAcpModels;
  settings?: ReplySettings;
  options?: ApplySessionSettingsOptions;
  wasAlreadyLoaded: boolean;
  reconnect: () => Promise<{
    rpc: AgyRpc;
    catalog?: ReplyModels;
    settings?: ReplySettings;
    options?: ApplySessionSettingsOptions;
  }>;
}): Promise<AgyRpc> {
  const { entry, recordAcpModels, settings, options, wasAlreadyLoaded, reconnect } = params;
  try {
    await applySessionSettings(
      params.rpc,
      entry,
      params.catalog,
      recordAcpModels,
      settings,
      options,
    );
    return params.rpc;
  } catch (error) {
    const canRetryAfterReconnect =
      wasAlreadyLoaded &&
      Boolean(settings?.model || settings?.effort) &&
      !(error instanceof PierError && NON_RECOVERABLE_SETTINGS_CODES.has(error.code));
    if (!canRetryAfterReconnect) throw error;
    const reopened = await reconnect();
    await applySessionSettings(
      reopened.rpc,
      entry,
      reopened.catalog ?? params.catalog,
      recordAcpModels,
      reopened.settings ?? settings,
      reopened.options ?? options,
    );
    return reopened.rpc;
  }
}

export async function resumeManagedAgySession(params: {
  entry: ManagedSession;
  nativeId: string;
  cwd: string;
  wantBypass: boolean;
  mcpAccess: PierMcpAccess | undefined;
  mcp: SessionMcpProvider | undefined;
  slot: ReturnType<AgyTransportPool['slotFor']>;
  acquired: Awaited<ReturnType<ReturnType<AgyTransportPool['slotFor']>['acquire']>>;
  hasFixedRpc: boolean;
  isClosed: () => boolean;
  transportPool: AgyTransportPool;
  unloadSession: (entry: ManagedSession) => Promise<void>;
  recordAcpModels: RecordAcpModels;
}): Promise<{
  rpc: AgyRpc;
  acquired: Awaited<ReturnType<ReturnType<AgyTransportPool['slotFor']>['acquire']>>;
  catalog?: ReplyModels;
  acpCatalog: ReplyModels;
  resumed: AcpSessionInitResult;
  preResumeSettings?: ReplySettings;
}> {
  const { entry, nativeId, cwd, wantBypass, mcpAccess, mcp, slot, transportPool } = params;
  if (params.isClosed()) {
    throw preWriteRuntimeUnavailable('Agy CLI 适配器已关闭。');
  }
  let acquired = params.acquired;
  let rpc = acquired.rpc;
  // A config_option_update can arrive before either resume attempt returns.
  const preResumeSettings = entry.currentSettings ? { ...entry.currentSettings } : undefined;
  if (entry.loaded) await params.unloadSession(entry);
  const prevSkip = entry.skipPermissions;
  const prevRpcBypass = entry.rpcBypass;
  // Set skipPermissions BEFORE session/resume so mid-resume notifications cannot downgrade full-access.
  entry.skipPermissions = wantBypass;
  const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
  const resumeOn = async (targetRpc: AgyRpc) => {
    entry.lastConfigOptions = undefined;
    const rawResume = await targetRpc.request(
      'session/resume',
      { sessionId: nativeId, cwd, mcpServers },
      { timeoutMs: 25_000 },
    );
    transportPool.recordSessionOpen(targetRpc);
    return decodeAcp(acpSessionInitResult, rawResume, 'session/resume');
  };
  let resumed: AcpSessionInitResult;
  try {
    try {
      resumed = await resumeOn(rpc);
    } catch (error) {
      const isDisconnect = isAgyTransportDisconnectError(error);
      if (
        acquired.reused &&
        !params.hasFixedRpc &&
        !params.isClosed() &&
        (isDisconnect ||
          (error instanceof PierError && error.code === 'agy_auth_required' && slot.isStale(rpc)))
      ) {
        const staleRpc = rpc;
        acquired.release();
        if (isDisconnect) slot.invalidate(staleRpc);
        else slot.retire(staleRpc);
        acquired = await slot.acquire();
        rpc = acquired.rpc;
        resumed = await resumeOn(rpc);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (acquired !== params.acquired) acquired.release();
    entry.skipPermissions = prevSkip;
    entry.rpcBypass = prevRpcBypass;
    throw toPreWriteRuntimeUnavailable(error);
  }
  entry.loaded = true;
  entry.rpc = rpc;
  entry.rpcBypass = wantBypass;
  entry.unloadAfterTurn = false;
  entry.mcpAccess = mcpAccess;
  const noticeConfigOptions = entry.lastConfigOptions;
  entry.lastConfigOptions = undefined;
  const effectiveResumed: AcpSessionInitResult =
    !resumed.models?.availableModels?.length &&
    !resumed.configOptions?.length &&
    noticeConfigOptions?.length
      ? { ...resumed, configOptions: noticeConfigOptions }
      : resumed;
  const acpCatalog = params.recordAcpModels(effectiveResumed, entry);
  if (!acpCatalog.current?.permissionMode && !entry.skipPermissions && entry.currentSettings) {
    const { permissionMode: _stale, ...rest } = entry.currentSettings;
    entry.currentSettings = rest;
  }
  return {
    rpc,
    acquired,
    catalog: acpCatalog.models.length ? acpCatalog : undefined,
    acpCatalog,
    resumed: effectiveResumed,
    preResumeSettings,
  };
}

export function restoreSessionSettings(params: {
  init: AcpSessionInitResult;
  acp: ReplyModels;
  catalog: ReplyModels | undefined;
  settings: ReplySettings | undefined;
  previous: ReplySettings | undefined;
  lastReplyModel: string | undefined;
  currentAfterInit: ReplySettings | undefined;
  currentModels: () => ReplyModels | undefined;
  discoverModels: (model?: string) => Promise<ReplyModels>;
}): { settings?: ReplySettings; options?: ApplySessionSettingsOptions } {
  const {
    init,
    acp,
    catalog,
    settings,
    previous,
    lastReplyModel,
    currentAfterInit,
    currentModels,
    discoverModels,
  } = params;
  const resetDuringInit = Boolean(
    previous &&
    (currentAfterInit?.model !== previous.model || currentAfterInit?.effort !== previous.effort),
  );
  // recordAcpModels can infer current.model from the old entry even for an empty response.
  if (
    !acp.models.length &&
    !init.models?.currentModelId &&
    !acp.current?.effort &&
    !resetDuringInit
  ) {
    return { settings };
  }

  // configOptions alone lists efforts only for the current model. Never reintroduce
  // a missing model or override a full listing with stale cached variants.
  const hasFullModels = Boolean(init.models?.availableModels?.length);
  const known = hasFullModels ? undefined : (catalog ?? currentModels());
  let models = acp.models;
  if (known && !models.length) models = known.models;
  else if (known) {
    models = models.map((model) => {
      const cached = known.models.find((m) => m.id === model.id);
      if (!cached) return model;
      return model.efforts.length ? { ...model, aliases: cached.aliases } : cached;
    });
  }
  let preserved = previous;
  if (!previous?.effort && lastReplyModel) {
    const last = currentSelection(models, lastReplyModel);
    if (!previous?.model || previous.model === last?.model) preserved = last;
  }
  const merged = mergePreservedSettings({ ...acp, models }, settings, preserved, {
    deferPreservedEffort: true,
  });
  return {
    settings: merged.settings,
    options: {
      ...(merged.preservedEffort && { preservedEffort: merged.preservedEffort }),
      liveCatalogHasFullEfforts: hasFullModels,
      liveCatalogHasCurrentEfforts: hasAuthoritativeEffortListing(init),
      ...(known && { fallbackCatalog: known }),
      ...(!hasFullModels && {
        discoverFallbackModels: () => discoverModels().catch(() => undefined),
      }),
    },
  };
}

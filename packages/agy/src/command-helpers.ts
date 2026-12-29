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
  decodeAcp,
  resolveAcpSelection,
  toAcpMcpServers,
  type AcpSessionInitResult,
} from './protocol.ts';
import type {
  ActiveTurn,
  ManagedSession,
  RecordAcpModels,
  SessionRegistry,
  SubmittedTurn,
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
  entry.submittedTurns.set(turn.baseTurnCount, submitted);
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

export async function applySessionSettings(
  rpc: AgyRpc,
  entry: ManagedSession,
  catalog: ReplyModels | undefined,
  recordAcpModels: RecordAcpModels,
  settings?: ReplySettings,
) {
  if (!settings) return;
  assertSupportedAgySettings(settings);
  const resolved = catalog ? resolveAcpSelection(catalog, settings) : settings;
  if (resolved.permissionMode === agyFullAccessModeId) {
    entry.currentSettings = { ...entry.currentSettings, permissionMode: agyFullAccessModeId };
  } else if (
    resolved.permissionMode &&
    resolved.permissionMode !== entry.currentSettings?.permissionMode
  ) {
    const rawMode = await rpc.request(
      'session/set_mode',
      { sessionId: entry.nativeId, modeId: resolved.permissionMode },
      { timeoutMs: 10_000 },
    );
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
  if (resolved.model && resolved.model !== entry.currentSettings?.model) {
    const raw = await rpc.request(
      'session/set_config_option',
      { sessionId: entry.nativeId, configId: 'model', value: resolved.model },
      { timeoutMs: 10_000 },
    );
    if (raw && typeof raw === 'object' && ('configOptions' in raw || 'models' in raw)) {
      const updated = recordAcpModels(raw as AcpSessionInitResult, entry);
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
    } else {
      entry.currentSettings = { ...entry.currentSettings, model: resolved.model };
    }
  }
  if (resolved.effort && resolved.effort !== entry.currentSettings?.effort) {
    const raw = await rpc.request(
      'session/set_config_option',
      { sessionId: entry.nativeId, configId: 'thought_level', value: resolved.effort },
      { timeoutMs: 10_000 },
    );
    if (raw && typeof raw === 'object' && ('configOptions' in raw || 'models' in raw)) {
      const updated = recordAcpModels(raw as AcpSessionInitResult, entry);
      const actualEffort = updated.current?.effort ?? entry.currentSettings?.effort;
      if (actualEffort !== resolved.effort) {
        throw new PierError(
          'reply_settings_mismatch',
          `Agy CLI 未确认切换思考深度到 ${resolved.effort}（当前仍为 ${actualEffort ?? 'unknown'}）。`,
          409,
        );
      }
    } else {
      entry.currentSettings = { ...entry.currentSettings, effort: resolved.effort };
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
  wasAlreadyLoaded: boolean;
  reconnect: () => Promise<{ rpc: AgyRpc; catalog?: ReplyModels }>;
}): Promise<AgyRpc> {
  const { entry, recordAcpModels, settings, wasAlreadyLoaded, reconnect } = params;
  try {
    await applySessionSettings(params.rpc, entry, params.catalog, recordAcpModels, settings);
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
      settings,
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
}> {
  const { entry, nativeId, cwd, wantBypass, mcpAccess, mcp, slot, transportPool } = params;
  let acquired = params.acquired;
  let rpc = acquired.rpc;
  if (entry.loaded) await params.unloadSession(entry);
  const prevSkip = entry.skipPermissions;
  const prevRpcBypass = entry.rpcBypass;
  // Set skipPermissions BEFORE session/resume so mid-resume notifications cannot downgrade full-access.
  entry.skipPermissions = wantBypass;
  const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
  const resumeOn = async (targetRpc: AgyRpc) => {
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
      if (
        acquired.reused &&
        !params.hasFixedRpc &&
        !params.isClosed() &&
        error instanceof PierError &&
        (error.code === 'agy_disconnected' ||
          (error.code === 'agy_auth_required' && slot.isStale(rpc)))
      ) {
        const staleRpc = rpc;
        acquired.release();
        if (error.code === 'agy_disconnected') slot.invalidate(staleRpc);
        else slot.retire(staleRpc);
        acquired = await slot.acquire();
        rpc = acquired.rpc;
        resumed = await resumeOn(rpc);
      } else {
        throw error;
      }
    }
  } catch (error) {
    entry.skipPermissions = prevSkip;
    entry.rpcBypass = prevRpcBypass;
    throw error;
  }
  entry.loaded = true;
  entry.rpc = rpc;
  entry.rpcBypass = wantBypass;
  entry.unloadAfterTurn = false;
  entry.mcpAccess = mcpAccess;
  const acpCatalog = params.recordAcpModels(resumed, entry);
  if (!acpCatalog.current?.permissionMode && !entry.skipPermissions && entry.currentSettings) {
    const { permissionMode: _stale, ...rest } = entry.currentSettings;
    entry.currentSettings = rest;
  }
  return { rpc, acquired, catalog: acpCatalog.models.length ? acpCatalog : undefined };
}

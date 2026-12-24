import type { PierMcpAccess, ReplyModels, ReplySettings, SessionMcpProvider } from '@ai-pier/core';
import { agyFullAccessModeId, resolveAcpSelection, type AcpSessionInitResult } from './protocol.ts';
import type {
  ActiveTurn,
  ManagedSession,
  RecordAcpModels,
  SessionRegistry,
  SubmittedTurn,
} from './session.ts';
import type { AgyRpc } from './transport.ts';
import { textDigest } from './turns.ts';

export function promptTransition(stopReason: unknown) {
  return stopReason === 'cancelled' || stopReason === 'canceled'
    ? 'turn.interrupted'
    : 'turn.completed';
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

export async function applySessionSettings(
  rpc: AgyRpc,
  entry: ManagedSession,
  catalog: ReplyModels | undefined,
  recordAcpModels: RecordAcpModels,
  settings?: ReplySettings,
) {
  if (!settings) return;
  const resolved = catalog ? resolveAcpSelection(catalog, settings) : settings;
  if (resolved.permissionMode === agyFullAccessModeId) {
    entry.currentSettings = { ...entry.currentSettings, permissionMode: agyFullAccessModeId };
  } else if (
    resolved.permissionMode &&
    resolved.permissionMode !== entry.currentSettings?.permissionMode
  ) {
    await rpc.request(
      'session/set_mode',
      { sessionId: entry.nativeId, modeId: resolved.permissionMode },
      { timeoutMs: 10_000 },
    );
    entry.currentSettings = { ...entry.currentSettings, permissionMode: resolved.permissionMode };
  }
  if (resolved.model && resolved.model !== entry.currentSettings?.model) {
    const raw = await rpc.request(
      'session/set_config_option',
      { sessionId: entry.nativeId, configId: 'model', value: resolved.model },
      { timeoutMs: 10_000 },
    );
    if (raw && typeof raw === 'object' && 'configOptions' in raw) {
      recordAcpModels(raw as AcpSessionInitResult, entry);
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
    if (raw && typeof raw === 'object' && 'configOptions' in raw) {
      recordAcpModels(raw as AcpSessionInitResult, entry);
    } else {
      entry.currentSettings = { ...entry.currentSettings, effort: resolved.effort };
    }
  }
}

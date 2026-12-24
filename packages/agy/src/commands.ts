import { randomUUID } from 'node:crypto';
import {
  PierError,
  validateReplySettings,
  type Adapter,
  type NativeStreamUpdate,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import {
  acpSessionInitResult,
  agyFullAccessModeId,
  buildAcpPromptParams,
  decodeAcp,
  resolveAcpSelection,
  toAcpMcpServers,
  type AcpSessionInitResult,
} from './protocol.ts';
import { readTranscriptSnapshot } from './store.ts';
import { mergeNativeDefaultForCreate, readNativeSettingsModel } from './native-settings.ts';
import { type AgyRpc } from './transport.ts';
import { type AgyTransportPool } from './transport-slot.ts';

import {
  type ActiveTurn,
  type ManagedSession,
  type SubmittedTurn,
  type AgyOptions,
  type SessionRegistry,
  type RecordAcpModels,
  type ChangePublisher,
  asObject,
  validateModeId,
  clearIdleTimer,
} from './session.ts';
import type { ForkCapability } from './fork-capability.ts';
import type { AgyHistory } from './history.ts';
import type { createEventHandler } from './events.ts';
import { textDigest, resolvePersistedTurnSpan } from './turns.ts';

const admissionMs = 180;

function promptTransition(stopReason: unknown) {
  return stopReason === 'cancelled' || stopReason === 'canceled'
    ? 'turn.interrupted'
    : 'turn.completed';
}

// The active turn and its submission share a single ordered list of confirmed steers.
function trackSubmission(entry: ManagedSession, turn: ActiveTurn) {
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

interface CommandContext {
  options: AgyOptions;
  profile: string;
  checkWriters: NonNullable<AgyOptions['checkWriters']>;
  registry: SessionRegistry;
  history: AgyHistory;
  isClosed: () => boolean;
  publish: ChangePublisher;
  transportPool: AgyTransportPool;
  recordAcpModels: RecordAcpModels;
  discoverModels: (model?: string) => Promise<ReplyModels>;
  events: ReturnType<typeof createEventHandler>;
  forkCapability: ForkCapability;
}

export function createCommands({
  options,
  profile,
  checkWriters,
  registry,
  history,
  isClosed,
  publish,
  transportPool,
  recordAcpModels,
  discoverModels,
  events: { replayUpdate, closePromptStream, finishPromptTurn },
  forkCapability,
}: CommandContext): Pick<Adapter, 'create' | 'fork' | 'send'> {
  const { mcp } = options;
  const { managed, getOrCreateManaged, scheduleIdleClose, unloadSession } = registry;
  const { resolveStoredOrRpcSession, accessFor, steerTarget } = history;

  async function applySessionSettings(
    rpc: AgyRpc,
    entry: ManagedSession,
    catalog: ReplyModels | undefined,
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

  function watchPrompt(
    entry: ManagedSession,
    turn: ActiveTurn,
    prompt: Promise<unknown>,
    onFailure?: (error: unknown) => void,
  ) {
    const owner = turn.promptOwner;
    function settle(type: 'turn.completed' | 'turn.interrupted' | 'turn.failed', error?: unknown) {
      if (entry.activeTurn !== turn || turn.promptOwner !== owner) return;
      if (type === 'turn.failed') onFailure?.(error);
      const finish = () => finishPromptTurn(entry, turn, type, error);
      // Agy detaches the previous prompt before we know whether the steer was admitted.
      if (turn.handoff) {
        turn.handoff.finishPrevious = finish;
        return;
      }
      return finish();
    }
    prompt.then(
      (raw) => settle(promptTransition(asObject(raw).stopReason)),
      (error) => settle('turn.failed', error),
    );
  }

  async function steerPrompt(
    entry: ManagedSession,
    turn: ActiveTurn,
    text: string,
    images: readonly ReplyImage[],
    requestId: string,
  ): Promise<Receipt> {
    const { nativeId } = entry;
    const writers = await checkWriters(profile, [nativeId]);
    const access = await accessFor(entry, writers);
    if (entry.activeTurn !== turn || isClosed()) {
      throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
    }
    if (access.mode === 'read-only') {
      throw new PierError('session_read_only', access.reason, 409);
    }
    if (steerTarget(entry) !== turn) {
      throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
    }

    const handoff: NonNullable<ActiveTurn['handoff']> = { bufferedUpdates: [] };
    turn.handoff = handoff;
    function replayUpdates() {
      turn.handoff = undefined;
      for (const update of handoff.bufferedUpdates) replayUpdate(entry, turn, update);
    }

    let timer: NodeJS.Timeout | undefined;
    let prompt: Promise<unknown>;
    let result: ReturnType<typeof promptTransition> | undefined;
    try {
      prompt = turn.rpc.request('session/prompt', buildAcpPromptParams(nativeId, text, images));
      // Only this prompt's response or the settle window can admit a steer.
      const response = await Promise.race([
        prompt.then((raw) => ({ raw })),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, admissionMs).unref();
        }),
      ]);
      if (entry.activeTurn !== turn || turn.rpc.closed || isClosed()) {
        throw new PierError('agy_disconnected', 'Agy CLI 连接已断开。', 503);
      }
      if (response) {
        const { stopReason } = asObject(response.raw);
        if (typeof stopReason !== 'string' || !stopReason.length) {
          throw new PierError('delivery_unknown', 'Agy CLI 未确认引导消息，请核对原会话。', 502);
        }
        result = promptTransition(stopReason);
      }
    } catch (error) {
      if (
        turn.rpc.closed ||
        entry.rpc !== turn.rpc ||
        (error instanceof PierError && error.code === 'agy_disconnected')
      ) {
        turn.handoff = undefined;
        await finishPromptTurn(entry, turn, 'turn.failed', error);
        throw new PierError('delivery_unknown', '未确认引导消息是否送达，请核对原会话。', 502);
      }
      replayUpdates();
      if (handoff.finishPrevious) await handoff.finishPrevious();
      throw error;
    } finally {
      clearTimeout(timer);
    }

    const updateOffset = turn.liveUpdates.length;
    turn.promptOwner++;
    closePromptStream(nativeId, turn);
    if (requestId && !turn.submittedTurn) trackSubmission(entry, turn);
    turn.steers.push({ requestId, text, hasImages: images.length > 0, updateOffset });
    replayUpdates();
    publish({ nativeId, scope: 'messages', changedTurn: turn.turnId });
    if (result) {
      await finishPromptTurn(entry, turn, result);
    } else {
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admitResolve?.();
      }
      watchPrompt(entry, turn, prompt);
    }
    return { nativeId, turnId: turn.turnId, ...(requestId && { clientMessageId: requestId }) };
  }

  async function launchPromptTurn(
    rpc: AgyRpc,
    entry: ManagedSession,
    text: string,
    images: readonly ReplyImage[],
    baseTurnCount: number,
    localBaseAnchored: boolean,
    requestId?: string,
    onStream?: (update: NativeStreamUpdate) => void,
  ): Promise<Receipt> {
    clearIdleTimer(entry);
    const turnId = `turn-${baseTurnCount}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const turn: ActiveTurn = {
      turnId,
      rpc,
      promptOwner: 1,
      steerQueue: Promise.resolve(),
      questions: new Map(),
      requestId,
      userText: text,
      userImages: [...images],
      baseTurnCount,
      localBaseAnchored,
      steers: [],
      startedAt,
      onStream,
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
    entry.activeTurn = turn;
    entry.updatedAt = startedAt;
    if (requestId || onStream) trackSubmission(entry, turn);

    publish({
      nativeId: entry.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type: 'turn.started', turnId },
    });

    const admission = new Promise<string | undefined>((resolveAdmit, rejectAdmit) => {
      turn.admitResolve = resolveAdmit;
      turn.admitReject = rejectAdmit;
    });

    let immediateFailure: unknown;
    const prompt = rpc.request(
      'session/prompt',
      buildAcpPromptParams(entry.nativeId, text, images),
    );
    // Listen to the raw promise so a following update in the same batch cannot mask rejection.
    watchPrompt(entry, turn, prompt, (error) => {
      immediateFailure = error;
    });

    // Wait briefly for first ACP event, immediate completion/rejection, or settle window.
    const settleTimer = setTimeout(() => {
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admitResolve?.();
      }
    }, admissionMs);
    settleTimer.unref();

    try {
      const admittedTurnId = await admission;
      if (immediateFailure) throw immediateFailure;
      const persistedTurnId =
        admittedTurnId ?? (await resolvePersistedTurnSpan(profile, entry, turn))?.initialTurnId;
      return {
        nativeId: entry.nativeId,
        ...(persistedTurnId && { turnId: persistedTurnId }),
        ...(requestId && { clientMessageId: requestId }),
      };
    } finally {
      clearTimeout(settleTimer);
    }
  }

  return {
    async create(cwd, text, images = [], settings, creation) {
      validateModeId(settings?.permissionMode);
      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels();
        validateReplySettings(catalog, settings, images.length > 0);
      }
      const mcpAccess = creation?.pierMcp;
      if (mcpAccess && !mcp) {
        throw new PierError('pier_mcp_unavailable', '当前 Agy CLI 来源未配置 Pier MCP。', 409);
      }
      const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
      const wantBypass = settings?.permissionMode === agyFullAccessModeId;
      return transportPool.withRpc(wantBypass, async (rpc) => {
        const rawNew = await rpc.request('session/new', { cwd, mcpServers }, { timeoutMs: 25_000 });
        const created = decodeAcp(acpSessionInitResult, rawNew, 'session/new');
        const nativeId = created.sessionId;
        if (!nativeId) {
          throw new PierError('agy_protocol', 'Agy CLI 未返回新会话标识。', 502);
        }

        if (mcpAccess) mcp!.remember(nativeId, mcpAccess);
        const now = new Date().toISOString();
        const entry = getOrCreateManaged({
          nativeId,
          cwd,
          title: text.trim().slice(0, 80),
          updatedAt: now,
        });
        entry.loaded = true;
        entry.rpc = rpc;
        entry.skipPermissions = wantBypass;
        entry.rpcBypass = wantBypass;
        entry.unloadAfterTurn = false;
        if (settings?.permissionMode) entry.preferredMode = settings.permissionMode;
        entry.mcpAccess = mcpAccess;
        const acpCatalog = recordAcpModels(created, entry);
        const effectiveCatalog = acpCatalog.models.length ? acpCatalog : catalog;
        const effectiveSettings =
          !settings?.model || !settings?.effort
            ? mergeNativeDefaultForCreate(
                effectiveCatalog,
                settings,
                await readNativeSettingsModel(profile),
              )
            : settings;

        await applySessionSettings(rpc, entry, effectiveCatalog, effectiveSettings);

        const receipt = await launchPromptTurn(
          rpc,
          entry,
          text,
          images,
          0,
          true,
          creation?.requestId,
          creation?.onStream && ((update) => creation.onStream!(nativeId, update)),
        );
        publish({ nativeId, scope: 'session' });
        return receipt;
      });
    },
    async fork(nativeId, forkOptions) {
      const sourceSession = await resolveStoredOrRpcSession(nativeId);
      const { text, images = [], settings, pierMcp, requestId, onStream } = forkOptions;
      const readOnlyFork = settings?.permissionMode === 'plan';
      const cwd = await forkCapability.resolveForkDirectory(sourceSession.cwd, readOnlyFork);
      if (!cwd) {
        throw new PierError(
          'invalid_directory',
          readOnlyFork
            ? '原会话的工作目录不可访问，无法 Fork。'
            : '原会话的工作目录不可访问或不可写，无法执行可写 Fork。',
          409,
        );
      }
      validateModeId(settings?.permissionMode);
      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels(managed.get(nativeId)?.currentSettings?.model);
        validateReplySettings(catalog, settings, images.length > 0);
      }
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp) {
        throw new PierError('pier_mcp_unavailable', '当前 Agy CLI 来源未配置 Pier MCP。', 409);
      }
      const mcpServers = toAcpMcpServers(inheritedMcp ? mcp!.servers(inheritedMcp) : undefined);
      const wantBypass = settings?.permissionMode === agyFullAccessModeId;
      return transportPool.withRpc(wantBypass, async (rpc) => {
        forkCapability.record(rpc);
        if (rpc.supportsFork !== true) {
          throw new PierError(
            'fork_unavailable',
            '当前本机 Agy CLI 版本不支持原生 session/fork，请升级 agy CLI。',
            409,
          );
        }
        const rawFork = await rpc.request(
          'session/fork',
          { sessionId: nativeId, cwd, mcpServers },
          { timeoutMs: 25_000 },
        );
        const forked = decodeAcp(acpSessionInitResult, rawFork, 'session/fork');
        const forkedId = forked.sessionId;
        if (!forkedId) {
          throw new PierError('agy_protocol', 'Agy CLI Fork 未返回新会话标识。', 502);
        }
        if (forkedId === nativeId) {
          throw new PierError('agy_protocol', 'Agy CLI Fork 未生成独立的新会话标识。', 502);
        }

        if (inheritedMcp) mcp!.remember(forkedId, inheritedMcp);
        const now = new Date().toISOString();
        const entry = getOrCreateManaged({
          nativeId: forkedId,
          cwd,
          title: sourceSession.title || (text?.trim().slice(0, 80) ?? ''),
          updatedAt: now,
        });
        entry.loaded = true;
        entry.forked = true;
        entry.rpc = rpc;
        entry.skipPermissions = wantBypass;
        entry.rpcBypass = wantBypass;
        entry.unloadAfterTurn = false;
        if (settings?.permissionMode) entry.preferredMode = settings.permissionMode;
        entry.mcpAccess = inheritedMcp;
        const acpCatalog = recordAcpModels(forked, entry);

        try {
          await applySessionSettings(
            rpc,
            entry,
            acpCatalog.models.length ? acpCatalog : catalog,
            settings,
          );
        } catch (error) {
          publish({ nativeId: forkedId, scope: 'session' });
          scheduleIdleClose(entry);
          throw error;
        }

        if (!text?.trim() && !images.length) {
          publish({ nativeId: forkedId, scope: 'session' });
          scheduleIdleClose(entry);
          return { nativeId: forkedId };
        }

        const receipt = await launchPromptTurn(
          rpc,
          entry,
          text ?? '',
          images,
          0,
          true,
          requestId,
          onStream && ((update) => onStream(forkedId, update)),
        );
        publish({ nativeId: forkedId, scope: 'session' });
        return receipt;
      });
    },
    async send(nativeId, text, images = [], settings, context) {
      if (context?.delivery?.mode === 'queue') {
        throw new PierError('queue_unavailable', 'Agy CLI 不支持排队发送。', 409);
      }
      if (context?.delivery?.mode === 'steer') {
        const entry = managed.get(nativeId);
        const turn = entry?.activeTurn;
        if (!entry || !turn || turn.turnId !== context.delivery.turnId) {
          throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
        }
        validateModeId(settings?.permissionMode);
        if (settings) {
          throw new PierError('reply_settings_unavailable', '引导当前轮次时不能修改设置。', 409);
        }
        // Reserve a place before any asynchronous writer checks. A rejection only fails its caller.
        const sent = turn.steerQueue.then(() =>
          steerPrompt(entry, turn, text, images, context.requestId),
        );
        turn.steerQueue = sent.then(
          () => {},
          () => {},
        );
        return sent;
      }

      const session = await resolveStoredOrRpcSession(nativeId);
      validateModeId(settings?.permissionMode);
      const writers = await checkWriters(profile, [nativeId]);
      const access = await accessFor(session, writers);
      if (access.mode === 'read-only') {
        throw new PierError('session_read_only', access.reason, 409);
      }
      const entry = getOrCreateManaged(session);
      if (entry.activeTurn) {
        throw new PierError(
          'send_in_progress',
          '原 Agy CLI 会话当前正在执行，请等待本轮结束或中断后再发送。',
          409,
        );
      }

      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels(entry.currentSettings?.model);
        validateReplySettings(catalog, settings, images.length > 0);
      }

      // Re-verify writer lock immediately before resuming to avoid racing an interactive terminal.
      const freshWriters = await checkWriters(profile, [nativeId]);
      const freshAccess = await accessFor(session, freshWriters);
      if (freshAccess.mode === 'read-only') {
        throw new PierError('session_read_only', freshAccess.reason, 409);
      }

      const localBefore = await readTranscriptSnapshot(profile, nativeId).catch(() => undefined);
      const localBaseAnchored = Boolean(localBefore);
      const nextSubmittedTurnIdx = entry.submittedTurns.size
        ? Math.max(
            ...[...entry.submittedTurns.values()].map((t) => t.baseTurnCount + 1 + t.steers.length),
          )
        : 0;
      const baseTurnCount = localBefore ? localBefore.ranges.length : nextSubmittedTurnIdx;

      const requestedMode = settings?.permissionMode;
      const effectiveMode =
        requestedMode ?? entry.preferredMode ?? entry.currentSettings?.permissionMode;
      const wantBypass = effectiveMode === agyFullAccessModeId;
      const slot = transportPool.slotFor(wantBypass);
      let acquired = await slot.acquire();
      try {
        let rpc = acquired.rpc;
        const mcpAccess = mcp?.access(nativeId);
        if (
          !entry.loaded ||
          entry.mcpAccess !== mcpAccess ||
          entry.rpc !== rpc ||
          Boolean(entry.rpcBypass) !== wantBypass
        ) {
          if (entry.loaded) {
            await unloadSession(entry);
          }
          const prevSkip = entry.skipPermissions;
          const prevRpcBypass = entry.rpcBypass;
          // Set skipPermissions BEFORE session/resume so mid-resume current_mode_update /
          // permission notifications cannot downgrade a full-access session back to 'default'.
          entry.skipPermissions = wantBypass;
          const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
          const resumeOn = async (targetRpc: AgyRpc) => {
            const rawResume = await targetRpc.request(
              'session/resume',
              { sessionId: nativeId, cwd: session.cwd, mcpServers },
              { timeoutMs: 25_000 },
            );
            return decodeAcp(acpSessionInitResult, rawResume, 'session/resume');
          };
          let resumed: AcpSessionInitResult;
          try {
            try {
              resumed = await resumeOn(rpc);
            } catch (error) {
              if (
                acquired.reused &&
                !options.rpc &&
                !isClosed() &&
                error instanceof PierError &&
                (error.code === 'agy_disconnected' ||
                  (error.code === 'agy_auth_required' && slot.isStale(rpc)))
              ) {
                if (error.code === 'agy_disconnected') slot.invalidate(rpc);
                else slot.retire(rpc);
                acquired.release();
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
          const acpCatalog = recordAcpModels(resumed, entry);
          if (acpCatalog.models.length) catalog = acpCatalog;
          if (
            !acpCatalog.current?.permissionMode &&
            !entry.skipPermissions &&
            entry.currentSettings
          ) {
            const { permissionMode: _stale, ...rest } = entry.currentSettings;
            entry.currentSettings = rest;
          }
        } else {
          entry.skipPermissions = wantBypass;
          entry.unloadAfterTurn = false;
        }
        if (effectiveMode) entry.preferredMode = effectiveMode;

        const effectiveSettings =
          effectiveMode && !settings?.permissionMode
            ? { ...settings, permissionMode: effectiveMode }
            : settings;
        await applySessionSettings(rpc, entry, catalog, effectiveSettings);

        return await launchPromptTurn(
          rpc,
          entry,
          text,
          images,
          baseTurnCount,
          localBaseAnchored,
          context?.requestId,
          context?.onStream,
        );
      } catch (error) {
        transportPool.reconcileAuth();
        throw error;
      } finally {
        acquired.release();
      }
    },
  };
}

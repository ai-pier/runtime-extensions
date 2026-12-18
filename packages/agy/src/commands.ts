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
  acpPromptResult,
  acpSessionInitResult,
  agyFullAccessModeId,
  buildAcpPromptParams,
  decodeAcp,
  resolveAcpSelection,
  toAcpMcpServers,
  type AcpSessionInitResult,
} from './protocol.ts';
import { readTranscriptSnapshot } from './store.ts';
import { type AgyRpc } from './transport.ts';
import { type TransportSlotManager } from './transport-slot.ts';

import {
  type ActiveTurn,
  type ManagedSession,
  type SubmittedTurn,
  type AgyOptions,
  type SessionRegistry,
  type RecordAcpModels,
  type ChangePublisher,
  originalDirectory,
  validateModeId,
  clearIdleTimer,
} from './session.ts';
import type { AgyHistory } from './history.ts';
import type { createEventHandler } from './events.ts';
import { textDigest, resolvePersistedTurnSpan } from './turns.ts';

const admissionMs = 180;

async function requestPrompt(
  turn: ActiveTurn,
  nativeId: string,
  text: string,
  images: readonly ReplyImage[],
) {
  const raw = await turn.rpc.request(
    'session/prompt',
    buildAcpPromptParams(nativeId, text, images),
  );
  const result = acpPromptResult.safeParse(raw);
  const stopReason = result.success ? result.data.stopReason : 'end_turn';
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
  slotFor: (skipPermissions?: boolean) => TransportSlotManager;
  openRpc: (skipPermissions?: boolean) => Promise<AgyRpc>;
  recordAcpModels: RecordAcpModels;
  discoverModels: (model?: string) => Promise<ReplyModels>;
  closePromptStream: ReturnType<typeof createEventHandler>['closePromptStream'];
  finishPromptTurn: ReturnType<typeof createEventHandler>['finishPromptTurn'];
}

export function createCommands({
  options,
  profile,
  checkWriters,
  registry,
  history,
  isClosed,
  publish,
  slotFor,
  openRpc,
  recordAcpModels,
  discoverModels,
  closePromptStream,
  finishPromptTurn,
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
    prompt: ReturnType<typeof requestPrompt>,
  ) {
    const owner = turn.promptOwner;
    function settle(type: 'turn.completed' | 'turn.interrupted' | 'turn.failed', error?: unknown) {
      if (entry.activeTurn !== turn || turn.promptOwner !== owner) return;
      const finish = () => finishPromptTurn(entry, turn, type, error);
      // Agy detaches the previous prompt before we know whether the steer was admitted.
      if (turn.handoff) turn.handoff.finishPrevious = finish;
      else return finish();
    }
    prompt.then(
      (type) => settle(type),
      (error) => settle('turn.failed', error),
    );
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

    watchPrompt(entry, turn, requestPrompt(turn, entry.nativeId, text, images));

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
      const rpc = await openRpc(wantBypass);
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
      if (settings?.permissionMode) entry.preferredMode = settings.permissionMode;
      entry.mcpAccess = mcpAccess;
      const acpCatalog = recordAcpModels(created, entry);

      await applySessionSettings(
        rpc,
        entry,
        acpCatalog.models.length ? acpCatalog : catalog,
        settings,
      );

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
    },
    async fork(nativeId, forkOptions) {
      const sourceSession = await resolveStoredOrRpcSession(nativeId);
      const cwd = await originalDirectory(sourceSession.cwd);
      if (!cwd) {
        throw new PierError('invalid_directory', '原会话的工作目录不可访问，无法 Fork。', 409);
      }
      const { text, images = [], settings, pierMcp, requestId, onStream } = forkOptions;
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
      const rpc = await openRpc(wantBypass);
      if (rpc.supportsFork === false) {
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
    },
    async send(nativeId, text, images = [], settings, context) {
      if (context?.delivery?.mode === 'queue') {
        throw new PierError('queue_unavailable', 'Agy CLI 不支持排队发送。', 409);
      }
      const session = context?.delivery
        ? managed.get(nativeId)
        : await resolveStoredOrRpcSession(nativeId);
      if (!session) throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      validateModeId(settings?.permissionMode);
      const writers = await checkWriters(profile, [nativeId]);
      const access = await accessFor(session, writers);
      if (access.mode === 'read-only') {
        throw new PierError('session_read_only', access.reason, 409);
      }

      if (context?.delivery?.mode === 'steer') {
        const entry = managed.get(nativeId);
        while (entry?.activeTurn?.handoff) await entry.activeTurn.handoff.done;
        const turn = steerTarget(entry);
        if (!entry || !turn || turn.turnId !== context.delivery.turnId) {
          throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
        }
        if (settings) {
          throw new PierError('reply_settings_unavailable', '引导当前轮次时不能修改设置。', 409);
        }
        const updateOffset = turn.liveUpdates.length;
        let release!: () => void;
        const handoff: NonNullable<ActiveTurn['handoff']> = {
          done: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        turn.handoff = handoff;
        const prompt = requestPrompt(turn, nativeId, text, images);
        let timer!: NodeJS.Timeout;
        let result;
        try {
          // Updates still belong to the running session and cannot acknowledge this request.
          result = await Promise.race([
            prompt,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, admissionMs).unref();
            }),
          ]);
          if (entry.activeTurn !== turn || turn.rpc.closed || isClosed()) {
            throw new PierError('agy_disconnected', 'Agy CLI 连接已断开。', 503);
          }
        } catch (error) {
          if (
            turn.rpc.closed ||
            entry.rpc !== turn.rpc ||
            (error instanceof PierError && error.code === 'agy_disconnected')
          ) {
            await finishPromptTurn(entry, turn, 'turn.failed', error);
            throw new PierError('delivery_unknown', '未确认引导消息是否送达，请核对原会话。', 502);
          }
          if (handoff.finishPrevious) await handoff.finishPrevious();
          throw error;
        } finally {
          clearTimeout(timer);
          turn.handoff = undefined;
          release();
        }

        // Keep the previous owner until admission so rejection needs no ownership change.
        turn.promptOwner++;
        closePromptStream(nativeId, turn);
        const { requestId } = context;
        if (requestId && !turn.submittedTurn) trackSubmission(entry, turn);
        turn.steers.push({ requestId, text, hasImages: images.length > 0, updateOffset });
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
      const slot = slotFor(wantBypass);
      let acquired = await slot.acquire();
      let rpc = acquired.rpc;
      const mcpAccess = mcp?.access(nativeId);
      if (
        !entry.loaded ||
        entry.mcpAccess !== mcpAccess ||
        entry.rpc !== rpc ||
        Boolean(entry.skipPermissions) !== wantBypass
      ) {
        if (entry.loaded) {
          await unloadSession(entry);
        }
        const prevSkip = entry.skipPermissions;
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
              error.code === 'agy_disconnected'
            ) {
              slot.invalidate(rpc);
              acquired = await slot.acquire();
              rpc = acquired.rpc;
              resumed = await resumeOn(rpc);
            } else {
              throw error;
            }
          }
        } catch (error) {
          entry.skipPermissions = prevSkip;
          throw error;
        }
        entry.loaded = true;
        entry.rpc = rpc;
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
      }
      if (effectiveMode) entry.preferredMode = effectiveMode;

      const effectiveSettings =
        effectiveMode && !settings?.permissionMode
          ? { ...settings, permissionMode: effectiveMode }
          : settings;
      await applySessionSettings(rpc, entry, catalog, effectiveSettings);

      return launchPromptTurn(
        rpc,
        entry,
        text,
        images,
        baseTurnCount,
        localBaseAnchored,
        context?.requestId,
        context?.onStream,
      );
    },
  };
}

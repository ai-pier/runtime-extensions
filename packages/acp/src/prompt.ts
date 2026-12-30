import { randomUUID } from 'node:crypto';
import {
  PierError,
  validateReplySettings,
  type NativeChange,
  type NativeStreamUpdate,
  type PermissionMode,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import {
  acpPromptResult,
  acpSessionInitResult,
  acpSessionUpdateNotice,
  buildAcpPromptParams,
  buildPendingApproval,
  decodeAcp,
  normalizeTimestamp,
  parsePermissionModesFromAcp,
  resolveAcpSelection,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
} from './core.ts';
import type { AcpLocatorStore } from './locator.ts';

import {
  type ManagedSession,
  type Turn,
  cancelled,
  snapshotFor,
  settingsUnavailable,
} from './session.ts';
import { recordLiveUpdate } from './progress.ts';

function emitStream(onStream: Turn['onStream'], update: NativeStreamUpdate) {
  if (!onStream) return;
  try {
    onStream(update);
  } catch (error) {
    process.emitWarning(String(error), { code: 'ACP_STREAM' });
  }
}

function closeStream(turn: Turn) {
  if (!turn.stream) return;
  const messageId = turn.stream.id;
  turn.stream = undefined;
  emitStream(turn.onStream, { type: 'complete', messageId, sourceMessageId: messageId });
}

interface PromptContext {
  label: string;
  source: string;
  observerId: string;
  locators: AcpLocatorStore;
  managed: ReadonlyMap<string, ManagedSession>;
  publish: (change: NativeChange) => void;
  catalog: (config: AcpSessionInitResult) => ReplyModels;
  recordConfig: (config: AcpSessionInitResult, entry?: ManagedSession) => void;
  readPreferredMode: (entry: ManagedSession) => string | undefined;
  rememberPreferredMode: (entry: ManagedSession, mode: string) => void;
  routeInFlightLoadUpdate?: (
    rpc: AcpRpc,
    rawSessionId: string,
    update: AcpSessionUpdate,
  ) => boolean;
  reconnectForSettings?: (entry: ManagedSession) => Promise<void>;
}

const NON_RECOVERABLE_SETTINGS_CODES = new Set([
  'reply_settings_invalid',
  'reply_settings_unavailable',
  'reply_settings_mismatch',
  'image_input_unavailable',
  'permission_mode_unavailable',
]);

export function assertSupportedAcpSettings(settings: ReplySettings | undefined): void {
  if (
    settings &&
    Object.hasOwn(settings, 'serviceTier') &&
    (settings as Record<string, unknown>).serviceTier !== undefined
  ) {
    throw new PierError(
      'reply_settings_unavailable',
      'ACP Agent 不支持速度档位（serviceTier）设置。',
      409,
    );
  }
}

export function createPromptHandler({
  label,
  source,
  observerId,
  locators,
  managed,
  publish,
  catalog,
  recordConfig,
  readPreferredMode,
  rememberPreferredMode,
  routeInFlightLoadUpdate,
  reconnectForSettings,
}: PromptContext) {
  function admitTurn(entry: ManagedSession, turn: Turn) {
    if (turn.admitted) return;
    turn.admitted = true;
    if (turn.requestId && entry.historyComplete) {
      try {
        locators.recordTurnRequest(source, entry.info.nativeId, turn.id, turn.requestId);
      } catch (error) {
        process.emitWarning(String(error), { code: 'ACP_LOCATOR' });
      }
    }
    publish({
      nativeId: entry.info.nativeId,
      scope: 'messages',
      changedTurn: turn.id,
      transition: { type: 'turn.started', turnId: turn.id },
    });
    turn.admitResolve?.();
  }

  function handleFrame(rpc: AcpRpc, frame: Record<string, unknown>) {
    const { id, method } = frame;
    if (typeof id === 'number' || typeof id === 'string') {
      if (method !== 'session/request_permission') {
        rpc.respondError!(id, -32601, 'Method not found');
        return;
      }
      const rawId = (frame.params as { sessionId?: string } | undefined)?.sessionId;
      const entry = rawId ? managed.get(rawId) : undefined;
      const turn = entry?.turn;
      const pending = buildPendingApproval(frame, entry?.info.cwd, label, { includeAlways: true });
      if (!turn || turn.cancelling || !pending || entry?.rpc !== rpc) {
        rpc.respond!(id, cancelled);
        return;
      }
      admitTurn(entry, turn);
      turn.approvals.set(pending.card.key, pending);
      publish({ nativeId: entry.info.nativeId, scope: 'session' });
      return;
    }

    const parsed = acpSessionUpdateNotice.safeParse(frame);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data.params;
    if (routeInFlightLoadUpdate?.(rpc, sessionId, update)) return;
    const entry = managed.get(sessionId);
    if (!entry) return;
    if (entry.rpc && entry.rpc !== rpc && !entry.replay) return;
    const { info, turn } = entry;
    const { nativeId } = info;
    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      const nextTitle = typeof update.title === 'string' ? update.title : undefined;
      const nextUpdatedAt =
        typeof update.updatedAt === 'string' ? normalizeTimestamp(update.updatedAt) : undefined;
      if (nextTitle !== undefined) info.title = nextTitle;
      if (nextUpdatedAt !== undefined) info.updatedAt = nextUpdatedAt;
      if (nextTitle || nextUpdatedAt) {
        locators.updateMetadata(source, nativeId, {
          ...(nextTitle && { title: nextTitle }),
          ...(nextUpdatedAt && { updatedAt: nextUpdatedAt }),
        });
      }
    } else if (kind === 'config_option_update') {
      const result = decodeAcp(acpSessionInitResult, update, kind);
      recordConfig(result, entry);
    } else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      setCurrentMode(entry, update.currentModeId);
    } else if (
      kind === 'user_message_chunk' ||
      kind === 'agent_message_chunk' ||
      kind === 'agent_thought_chunk' ||
      kind === 'tool_call' ||
      kind === 'tool_call_update' ||
      kind === 'plan'
    ) {
      if (entry.replay) {
        entry.replay.push(update);
        return;
      }
      if (turn) admitTurn(entry, turn);
      if (!turn || kind === 'user_message_chunk') return;
      info.updatedAt = new Date().toISOString();
      const turnId = turn.id;
      if (kind === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        const chunk =
          content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
        const messageId =
          typeof update.messageId === 'string' && update.messageId
            ? update.messageId
            : (turn.stream?.id ?? `${turnId}-msg-${turn.updates.length}`);
        const explicitPhase =
          update.phase === 'commentary' || update.phase === 'final_answer'
            ? update.phase
            : undefined;
        turn.updates.push({ ...update, messageId });
        if (!chunk) return;
        if (turn.stream?.id !== messageId) {
          closeStream(turn);
          turn.stream = { id: messageId, text: '', ...(explicitPhase && { phase: explicitPhase }) };
          emitStream(turn.onStream, { type: 'start', messageId });
        } else if (explicitPhase) {
          turn.stream.phase = explicitPhase;
        }
        turn.stream.text += chunk;
        if (turn.onStream) emitStream(turn.onStream, { type: 'delta', messageId, text: chunk });
        else
          publish({
            nativeId,
            scope: 'messages',
            liveText: {
              turnId,
              itemId: messageId,
              observerId,
              fromStart: true,
              text: turn.stream.text,
              ...(turn.stream.phase && { phase: turn.stream.phase }),
            },
          });
        return;
      }
      closeStream(turn);
      turn.updates.push(recordLiveUpdate(update, info.updatedAt));
      const change: NativeChange = { nativeId, scope: 'messages', changedTurn: turnId };
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        change.transition = {
          type: ['completed', 'failed', 'cancelled'].includes(String(update.status))
            ? 'item.completed'
            : 'item.started',
          turnId,
          itemId: String(update.toolCallId),
          nativeType: 'toolCall',
        };
      }
      publish(change);
      return;
    } else {
      // Ignore non-content metadata updates (e.g. available_commands_update, usage_update)
      // so they neither pollute history replay nor split live assistant text streams.
      return;
    }
    if (!entry.replay) publish({ nativeId, scope: 'session' });
  }

  function setCurrentMode(entry: ManagedSession, currentModeId: string) {
    const hasModeOption = entry.config.configOptions?.some(
      (item) => item.id === 'mode' || item.category === 'mode',
    );
    if (hasModeOption) {
      recordConfig(
        {
          configOptions: entry.config.configOptions?.map((item) =>
            item.id === 'mode' || item.category === 'mode'
              ? { ...item, currentValue: currentModeId }
              : item,
          ),
        },
        entry,
      );
      return;
    }
    const availableModes = entry.config.modes?.availableModes ?? [];
    recordConfig({ modes: { currentModeId, availableModes } }, entry);
  }

  async function setOption(entry: ManagedSession, configId: string, value: string) {
    const raw = await entry.rpc!.request(
      'session/set_config_option',
      { sessionId: entry.rawSessionId, configId, value },
      { timeoutMs: 10_000 },
    );
    const result = decodeAcp(acpSessionInitResult, raw, 'session/set_config_option');
    recordConfig(
      {
        configOptions:
          result.configOptions ??
          entry.config.configOptions?.map((item) =>
            item.id === configId ? { ...item, currentValue: value } : item,
          ),
      },
      entry,
    );
  }

  async function applyPermissionMode(
    entry: ManagedSession,
    mode: string,
    persist: boolean,
  ): Promise<string> {
    if (!parsePermissionModesFromAcp(entry.config).some((item) => item.id === mode)) {
      throw new PierError('permission_mode_unavailable', 'ACP Agent 不支持此权限模式。', 409);
    }
    const currentMode = catalog(entry.config).current?.permissionMode;
    if (mode !== currentMode) {
      const modeOption = entry.config.configOptions?.find(
        (item) => item.id === 'mode' || item.category === 'mode',
      );
      if (modeOption) {
        await setOption(entry, modeOption.id, mode);
      } else {
        await entry.rpc!.request(
          'session/set_mode',
          { sessionId: entry.rawSessionId, modeId: mode },
          { timeoutMs: 10_000 },
        );
        setCurrentMode(entry, mode);
      }
    }
    const applied = catalog(entry.config).current?.permissionMode ?? mode;
    if (applied !== mode) {
      throw new PierError(
        'permission_mode_unavailable',
        `ACP Agent 未确认权限模式切换为 ${mode}（实际为 ${applied}）。`,
        409,
      );
    }
    if (persist) {
      rememberPreferredMode(entry, applied);
    } else {
      entry.preferredMode = applied;
    }
    return applied;
  }

  async function setPermissionMode(
    entry: ManagedSession,
    mode: string,
    fallbackModes: readonly PermissionMode[],
  ): Promise<{ permissionMode: string }> {
    entry.permissionSwitching = (entry.permissionSwitching ?? 0) + 1;
    try {
      if (entry.rpc && entry.rpc.closed !== true) {
        const applied = await applyPermissionMode(entry, mode, true);
        publish({ nativeId: entry.info.nativeId, scope: 'session' });
        return { permissionMode: applied };
      }
      const sessionModes = parsePermissionModesFromAcp(entry.config);
      const modes = sessionModes.length ? sessionModes : fallbackModes;
      if (!modes.some((item) => item.id === mode)) {
        throw new PierError('permission_mode_unavailable', 'ACP Agent 不支持此权限模式。', 409);
      }
      rememberPreferredMode(entry, mode);
      if (sessionModes.length) setCurrentMode(entry, mode);
      publish({ nativeId: entry.info.nativeId, scope: 'session' });
      return { permissionMode: mode };
    } finally {
      entry.permissionSwitching = Math.max(0, (entry.permissionSwitching ?? 1) - 1);
    }
  }

  async function applySessionSettings(
    entry: ManagedSession,
    settings: ReplySettings,
    hasImages: boolean,
    persistPermissionMode: boolean,
  ) {
    assertSupportedAcpSettings(settings);
    const { rawSessionId: sessionId, config } = entry;
    const current = catalog(config);
    if ((settings.model || settings.effort) && !current.models.length) settingsUnavailable();
    validateReplySettings(current, settings, hasImages);
    const { model, effort, permissionMode } = resolveAcpSelection(current, settings);
    const option = (id: string) =>
      entry.config.configOptions?.find((item) => item.id === id || item.category === id);
    const request = (method: string, params: Record<string, unknown>) =>
      entry.rpc!.request(method, { sessionId, ...params }, { timeoutMs: 10_000 });
    if (permissionMode) {
      await applyPermissionMode(entry, permissionMode, persistPermissionMode);
    }
    const modelOption = option('model');
    if (modelOption) {
      if (model && model !== current.current?.model) {
        await setOption(entry, modelOption.id, model);
        const appliedModel = catalog(entry.config).current?.model;
        if (appliedModel && appliedModel !== model) {
          throw new PierError(
            'reply_settings_mismatch',
            `ACP Agent 未确认切换模型到 ${model}（当前仍为 ${appliedModel}）。`,
            409,
          );
        }
      }
    } else if (model || effort) {
      const selected = current.models.find((item) => item.id === (model ?? current.current?.model));
      if (!selected || !config.models) settingsUnavailable();
      const level =
        effort ??
        (selected.id === current.current?.model ? current.current.effort : undefined) ??
        selected.defaultEffort;
      const modelId = level ? `${selected.id}-${level}` : selected.id;
      if (!config.models.availableModels.some((item) => item.modelId === modelId))
        settingsUnavailable();
      if (modelId !== config.models.currentModelId) {
        const rawSetModel = await request('session/set_model', { modelId });
        const parsedSetModel = decodeAcp(acpSessionInitResult, rawSetModel, 'session/set_model');
        if (parsedSetModel.models || parsedSetModel.configOptions) {
          recordConfig(parsedSetModel, entry);
          const actualModelId = entry.config.models?.currentModelId;
          if (actualModelId && actualModelId !== modelId) {
            throw new PierError(
              'reply_settings_mismatch',
              `ACP Agent 未确认切换模型到 ${modelId}（当前仍为 ${actualModelId}）。`,
              409,
            );
          }
        } else {
          recordConfig({ models: { ...config.models, currentModelId: modelId } }, entry);
        }
      }
    }
    const afterModel = catalog(entry.config);
    if (effort && modelOption && effort !== afterModel.current?.effort) {
      const effortOption = option('thought_level');
      if (!effortOption) settingsUnavailable();
      await setOption(entry, effortOption.id, effort);
      const appliedEffort = catalog(entry.config).current?.effort;
      if (appliedEffort !== effort) {
        throw new PierError(
          'reply_settings_mismatch',
          `ACP Agent 未确认切换思考深度到 ${effort}（当前仍为 ${appliedEffort ?? 'unknown'}）。`,
          409,
        );
      }
    }
  }

  async function prompt(
    entry: ManagedSession,
    text: string,
    images: readonly ReplyImage[],
    settings?: ReplySettings,
    requestId?: string,
    onStream?: Turn['onStream'],
    canReconnectForSettings = false,
  ): Promise<Receipt> {
    if (entry.turn || entry.configuring)
      throw new PierError('send_in_progress', '这段会话已有轮次正在执行。', 409);
    const explicitMode = settings?.permissionMode;
    const persistedMode = explicitMode ? undefined : readPreferredMode(entry);
    const effectiveSettings =
      !explicitMode && persistedMode ? { ...settings, permissionMode: persistedMode } : settings;
    if (effectiveSettings) {
      entry.configuring = true;
      try {
        try {
          await applySessionSettings(
            entry,
            effectiveSettings,
            images.length > 0,
            Boolean(explicitMode),
          );
        } catch (error) {
          const canRetry =
            canReconnectForSettings &&
            Boolean(reconnectForSettings) &&
            Boolean(effectiveSettings.model || effectiveSettings.effort) &&
            !(error instanceof PierError && NON_RECOVERABLE_SETTINGS_CODES.has(error.code));
          if (!canRetry) throw error;
          await reconnectForSettings!(entry);
          await applySessionSettings(
            entry,
            effectiveSettings,
            images.length > 0,
            Boolean(explicitMode),
          );
        }
      } finally {
        entry.configuring = false;
      }
    }
    const { info, rawSessionId, rpc } = entry;
    if (!rpc) throw new PierError('acp_disconnected', 'ACP 连接已关闭。', 503);
    const { nativeId } = info;
    const turnId = entry.historyComplete
      ? `turn-${entry.snapshot.ranges.length}`
      : `turn-${entry.snapshot.ranges.length}-${randomUUID().slice(0, 8)}`;
    const params = buildAcpPromptParams(rawSessionId, text, images);
    const startedAt = new Date().toISOString();
    info.updatedAt = startedAt;

    const turn: Turn = {
      id: turnId,
      startedAt,
      requestId,
      onStream,
      cancelling: false,
      admitted: false,
      approvals: new Map(),
      updates: (params.prompt.length ? params.prompt : [{ type: 'text', text }]).map((content) => ({
        sessionUpdate: 'user_message_chunk',
        content,
      })),
    };
    entry.turn = turn;

    const admission = new Promise<void>((resolveAdmit, rejectAdmit) => {
      turn.admitResolve = resolveAdmit;
      turn.admitReject = rejectAdmit;
    });

    let immediateError: unknown;
    const pending = rpc.request('session/prompt', params);

    function finish(status: 'failed' | 'interrupted' | 'completed', recordSnapshot = true) {
      info.updatedAt = new Date().toISOString();
      if (recordSnapshot) entry.snapshot = snapshotFor(entry, status);
      turn.approvals.clear();
      entry.turn = undefined;
      closeStream(turn);
      if (!recordSnapshot) {
        publish({ nativeId, scope: 'session' });
        return;
      }
      if (status === 'interrupted') emitStream(onStream, { type: 'interrupted' });
      else if (status === 'failed') emitStream(onStream, { type: 'turnFailed', turnId });
      publish({
        nativeId,
        scope: 'messages',
        changedTurn: turnId,
        transition: { type: `turn.${status}`, turnId },
      });
      publish({ nativeId, scope: 'session' });
    }

    pending.then(
      (raw) => {
        try {
          const { stopReason } = decodeAcp(acpPromptResult, raw, 'session/prompt');
          admitTurn(entry, turn);
          finish(
            stopReason === 'cancelled' || stopReason === 'canceled' ? 'interrupted' : 'completed',
          );
        } catch (error) {
          const wasAdmitted = turn.admitted;
          immediateError = error;
          if (!turn.admitted) {
            turn.admitted = true;
            turn.admitReject?.(error);
          }
          finish('failed', wasAdmitted);
        }
      },
      (error) => {
        const wasAdmitted = turn.admitted;
        immediateError = error;
        if (!turn.admitted) {
          turn.admitted = true;
          turn.admitReject?.(error);
        }
        finish('failed', wasAdmitted);
      },
    );

    // Wait briefly for the first ACP event, immediate completion/rejection, or settle window
    // so early protocol rejections (e.g. -32602) never return a false completed delivery receipt.
    const settleTimer = setTimeout(() => admitTurn(entry, turn), 180);
    settleTimer.unref();
    try {
      await admission;
    } finally {
      clearTimeout(settleTimer);
    }
    if (immediateError) throw immediateError;
    return { nativeId, turnId, ...(requestId && { clientMessageId: requestId }) };
  }

  return { handleFrame, prompt, setPermissionMode };
}

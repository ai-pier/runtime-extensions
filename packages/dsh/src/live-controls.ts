import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyTurnFailure,
  PierError,
  type Decision,
  type NativeChange,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import {
  DshAcpClient,
  parseDshConfigOptions,
  type DshConfigOption,
  type DshPermissionRequestParams,
  type DshPermissionResponse,
} from './acp-client.ts';
import type { DshConfig } from './config.ts';
import {
  buildApprovalCard,
  type LiveSessionState,
  type LiveTurnState,
  type PendingApprovalEntry,
} from './live-projection.ts';

export function formatPromptBlocks(
  text: string,
  images: readonly ReplyImage[],
  supportsImages: boolean,
): Record<string, unknown>[] {
  if (images.length > 0 && !supportsImages) {
    throw new PierError(
      'image_input_unavailable',
      '当前 DeepSeek Harness 模型不支持图片输入。',
      409,
    );
  }
  const blocks: Record<string, unknown>[] = [];
  if (text.length > 0) blocks.push({ type: 'text', text });
  for (const image of images) {
    blocks.push({ type: 'image', mimeType: image.mediaType, data: image.data });
  }
  if (blocks.length === 0) {
    throw new PierError('invalid_request', '消息内容不能为空。', 400);
  }
  return blocks;
}

function formatSafeDisconnectReason(reason: string | undefined): string {
  if (!reason) return 'DeepSeek Harness ACP 连接已断开，重新发送消息将自动恢复会话。';
  if (reason.startsWith('exit_code:')) {
    const code = reason.slice('exit_code:'.length);
    return `DeepSeek Harness ACP 子进程已退出（退出码 ${code}），重新发送消息将自动恢复会话。`;
  }
  if (reason.startsWith('signal:')) {
    const sig = reason.slice('signal:'.length);
    return `DeepSeek Harness ACP 子进程因信号 ${sig} 终止，重新发送消息将自动恢复会话。`;
  }
  if (reason === 'stdout_stream_error' || reason === 'stdin_stream_error') {
    return 'DeepSeek Harness ACP 通信通道异常中断，重新发送消息将自动恢复会话。';
  }
  return 'DeepSeek Harness ACP 连接已断开，重新发送消息将自动恢复会话。';
}

export function disconnectAllLiveSessions(
  sessions: Iterable<LiveSessionState>,
  publish: (change: NativeChange) => void,
  reason?: string,
): void {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  for (const session of sessions) {
    session.activatedOnClient = false;
    const turn = session.activeTurn;
    if (!turn) continue;
    if (turn.approvals.size > 0) {
      session.staleApproval = { at: now };
      for (const pending of turn.approvals.values()) {
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      }
      turn.approvals.clear();
    }
    if (turn.status === 'running') {
      turn.status = turn.cancelling ? 'interrupted' : 'failed';
      turn.completedAt = now;
      session.updatedAt = now;
      session.lastTurnTimeMs = nowMs;
      session.lastTerminalStatus = turn.status;
      const settledTurnId = turn.turnId;
      if (!turn.cancelling) {
        turn.failure = classifyTurnFailure({
          code: 'dsh_disconnected',
          text: formatSafeDisconnectReason(reason),
          observedAt: now,
          agent: 'dsh',
        });
        session.lastFailure = turn.failure;
      }
      session.completedTurns.push(turn);
      session.activeTurn = undefined;
      turn.resolveCompletion();
      publish({
        nativeId: session.nativeId,
        scope: 'session',
        transition: {
          type: turn.status === 'interrupted' ? 'turn.interrupted' : 'turn.failed',
          turnId: settledTurnId,
        },
      });
    }
  }
}

export function enqueuePermissionRequest(
  session: LiveSessionState | undefined,
  params: DshPermissionRequestParams,
  publish: (change: NativeChange) => void,
): Promise<DshPermissionResponse> {
  const turn = session?.activeTurn;
  if (!session || !turn || turn.status !== 'running' || turn.cancelling) {
    return Promise.resolve({ outcome: { outcome: 'cancelled' } });
  }
  const toolHint = params.toolCall.toolCallId
    ? turn.toolByCallId.get(params.toolCall.toolCallId)?.name
    : undefined;
  const { card, optionFor } = buildApprovalCard(params, session.cwd, toolHint);
  if (card.choices.length === 0) {
    return Promise.resolve({ outcome: { outcome: 'cancelled' } });
  }
  return new Promise<DshPermissionResponse>((resolve) => {
    const pending: PendingApprovalEntry = {
      key: card.key,
      sessionId: params.sessionId,
      toolCallId: params.toolCall.toolCallId,
      createdAt: new Date().toISOString(),
      card,
      optionFor,
      resolve,
    };
    session.staleApproval = undefined;
    turn.approvals.set(card.key, pending);
    publish({ nativeId: session.nativeId, scope: 'session' });
  });
}

export function applyApprovalDecision(
  session: LiveSessionState | undefined,
  nativeId: string,
  key: string,
  decision: Decision,
  publish: (change: NativeChange) => void,
): void {
  if (decision === 'always') {
    throw new PierError(
      'approval_choice_unsupported',
      'DeepSeek Harness ACP 仅支持一次性审批决策，不支持“始终允许”。',
      409,
    );
  }
  const turn = session?.activeTurn;
  const pending = turn?.approvals.get(key);
  if (!session || !turn || !pending) {
    throw new PierError('approval_stale', '原生审批已结束或连接已变更。', 409);
  }
  const optionId = pending.optionFor[decision];
  if (!optionId) {
    throw new PierError(
      'approval_choice_unsupported',
      `DeepSeek Harness 当前审批不支持 "${decision}" 决策。`,
      409,
    );
  }
  turn.approvals.delete(key);
  pending.resolve({ outcome: { outcome: 'selected', optionId } });
  publish({ nativeId, scope: 'session' });
}

/**
 * Validate static unsupported ReplySettings upfront before subprocess spawn,
 * `session/new`, `session/resume`, or live session state mutation occurs.
 */
export function assertSupportedStaticSettings(settings: ReplySettings | undefined): void {
  if (!settings) return;
  if ('serviceTier' in settings && settings.serviceTier !== undefined) {
    throw new PierError(
      'reply_settings_unavailable',
      'DeepSeek Harness ACP 不支持自定义服务等级（serviceTier）。',
      409,
    );
  }
  if (settings.permissionMode) {
    throw new PierError(
      'reply_settings_unavailable',
      'DeepSeek Harness ACP 不支持通过会话参数切换权限模式。',
      409,
    );
  }
  if (settings.provider && settings.provider !== 'native') {
    throw new PierError(
      'reply_settings_unavailable',
      'DeepSeek Harness ACP 不支持自定义代理 Provider 覆盖。',
      409,
    );
  }
  if (settings.disallowedTools && settings.disallowedTools.length > 0) {
    throw new PierError(
      'reply_settings_unavailable',
      'DeepSeek Harness ACP 不支持按会话禁用指定工具。',
      409,
    );
  }
}

export function currentModelWireValue(
  configOptions: readonly DshConfigOption[] | undefined,
): string | undefined {
  const modelOpt = configOptions?.find((opt) => opt.id === 'model' || opt.category === 'model');
  return typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined;
}

export function currentEffortWireValue(
  configOptions: readonly DshConfigOption[] | undefined,
): string | undefined {
  const effortOpt = configOptions?.find(
    (opt) => opt.id === 'reasoning_effort' || opt.category === 'thought_level',
  );
  return typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined;
}

/**
 * Validate dynamic model and effort selections against a DSH config option catalog
 * before issuing `session/new` or `session/set_config_option` mutations.
 */
function formatAllowedChoices(items: readonly string[]): string {
  if (items.length === 0) return '';
  const shown = items.slice(0, 8).join(', ');
  return items.length > 8 ? `（可选：${shown} 等 ${items.length} 项）` : `（可选：${shown}）`;
}

export function resolveLiveSettingValues(
  configOptions: readonly DshConfigOption[] | undefined,
  settings: ReplySettings | undefined,
  supportsImages: boolean,
): { modelWireValue?: string; effortWireValue?: string } {
  assertSupportedStaticSettings(settings);
  if (!settings || (!settings.model && !settings.effort)) return {};
  const catalog = parseDshConfigOptions(configOptions, supportsImages);
  let modelWireValue: string | undefined;
  if (settings.model) {
    modelWireValue = catalog.modelValueByKey.get(settings.model);
    if (!modelWireValue) {
      const allowed = formatAllowedChoices(catalog.replyModels.models.map((m) => m.id));
      throw new PierError(
        'reply_settings_invalid',
        `DeepSeek Harness 不支持所选模型：${settings.model}${allowed}`,
        409,
      );
    }
  }
  let effortWireValue: string | undefined;
  if (settings.effort) {
    effortWireValue =
      catalog.effortValueByKey.get(settings.effort) ??
      catalog.effortValueByKey.get(settings.effort.toLowerCase());
    if (effortWireValue === undefined) {
      const effortIds = catalog.replyModels.models[0]?.efforts.map((e) => e.id) ?? [];
      const message =
        effortIds.length === 0
          ? 'DeepSeek Harness 当前模型不支持配置思考深度。'
          : `DeepSeek Harness 当前模型不支持所选思考深度：${settings.effort}${formatAllowedChoices(effortIds)}`;
      throw new PierError('reply_settings_invalid', message, 409);
    }
  }
  return { modelWireValue, effortWireValue };
}

export async function validateWorkingDirectory(cwd: string): Promise<void> {
  if (!cwd || !cwd.trim()) {
    throw new PierError('invalid_request', '工作目录不能为空。', 400);
  }
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) {
      throw new PierError('invalid_request', `工作目录不是有效文件夹：${cwd}`, 400);
    }
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw new PierError('invalid_request', `工作目录不存在或不可访问：${cwd}`, 400);
  }
}

export async function prevalidateCreateSettings(params: {
  config: DshConfig;
  cwd: string;
  settings: ReplySettings | undefined;
  supportsImages: boolean;
  getDefaultCatalog: () => readonly DshConfigOption[] | undefined;
  getModelCatalog: (wireValue: string) => readonly DshConfigOption[] | undefined;
  onDefaultCatalog: (options: readonly DshConfigOption[] | undefined) => void;
  onModelCatalog: (wireValue: string, options: readonly DshConfigOption[] | undefined) => void;
}): Promise<void> {
  const { settings } = params;
  if (!settings?.model && !settings?.effort) return;
  if (!params.getDefaultCatalog()) {
    await probeDshModelsIsolated(params.config, params.cwd, params.onDefaultCatalog);
  }
  if (settings.model) {
    const { modelWireValue } = resolveLiveSettingValues(
      params.getDefaultCatalog(),
      { model: settings.model },
      params.supportsImages,
    );
    if (settings.effort && modelWireValue) {
      let targetCatalog = params.getModelCatalog(modelWireValue);
      if (!targetCatalog) {
        await probeDshModelsIsolated(params.config, params.cwd, params.onDefaultCatalog, {
          targetModelWireValue: modelWireValue,
          onModelCatalogUpdate: params.onModelCatalog,
        });
        targetCatalog = params.getModelCatalog(modelWireValue) ?? params.getDefaultCatalog();
      }
      resolveLiveSettingValues(targetCatalog, { effort: settings.effort }, params.supportsImages);
    }
    return;
  }
  if (settings.effort) {
    resolveLiveSettingValues(
      params.getDefaultCatalog(),
      { effort: settings.effort },
      params.supportsImages,
    );
  }
}

export async function applyLiveSettings(
  client: DshAcpClient,
  session: LiveSessionState,
  settings: ReplySettings | undefined,
  onModelCatalogUpdate: (modelWireValue: string | undefined, options: DshConfigOption[]) => void,
  lookupModelCatalog?: (modelWireValue: string) => readonly DshConfigOption[] | undefined,
): Promise<void> {
  assertSupportedStaticSettings(settings);
  if (!settings || (!settings.model && !settings.effort)) return;
  const supportsImages = client.capabilities.supportsImageInput;
  const previousModelWireValue = currentModelWireValue(session.configOptions);
  const previousEffortWireValue = currentEffortWireValue(session.configOptions);

  let targetModelWireValue: string | undefined;
  if (settings.model) {
    targetModelWireValue = resolveLiveSettingValues(
      session.configOptions,
      { model: settings.model },
      supportsImages,
    ).modelWireValue;
  }

  if (targetModelWireValue === undefined || targetModelWireValue === previousModelWireValue) {
    if (settings.effort) {
      const resolved = resolveLiveSettingValues(
        session.configOptions,
        { effort: settings.effort },
        supportsImages,
      );
      const updated = await client.setConfigOption(
        session.nativeId,
        'reasoning_effort',
        resolved.effortWireValue!,
      );
      session.configOptions = updated.configOptions;
      onModelCatalogUpdate(currentModelWireValue(updated.configOptions), updated.configOptions);
    }
    return;
  }

  if (settings.effort) {
    const cachedTarget = lookupModelCatalog?.(targetModelWireValue);
    if (cachedTarget) {
      resolveLiveSettingValues(cachedTarget, { effort: settings.effort }, supportsImages);
    }
  }

  const updatedModel = await client.setConfigOption(
    session.nativeId,
    'model',
    targetModelWireValue,
  );
  session.configOptions = updatedModel.configOptions;
  onModelCatalogUpdate(targetModelWireValue, updatedModel.configOptions);

  if (!settings.effort) return;

  try {
    const resolvedAfterModel = resolveLiveSettingValues(
      session.configOptions,
      { effort: settings.effort },
      supportsImages,
    );
    const updatedEffort = await client.setConfigOption(
      session.nativeId,
      'reasoning_effort',
      resolvedAfterModel.effortWireValue!,
    );
    session.configOptions = updatedEffort.configOptions;
    onModelCatalogUpdate(targetModelWireValue, updatedEffort.configOptions);
  } catch (error) {
    if (previousModelWireValue !== undefined) {
      try {
        const reverted = await client.setConfigOption(
          session.nativeId,
          'model',
          previousModelWireValue,
        );
        session.configOptions = reverted.configOptions;
        onModelCatalogUpdate(previousModelWireValue, reverted.configOptions);
        if (
          previousEffortWireValue !== undefined &&
          currentEffortWireValue(session.configOptions) !== previousEffortWireValue
        ) {
          const restoredEffort = await client.setConfigOption(
            session.nativeId,
            'reasoning_effort',
            previousEffortWireValue,
          );
          session.configOptions = restoredEffort.configOptions;
          onModelCatalogUpdate(previousModelWireValue, restoredEffort.configOptions);
        }
      } catch (rollbackError: unknown) {
        process.emitWarning(`DSH model/effort rollback failed: ${String(rollbackError)}`, {
          code: 'DSH_ACP',
        });
      }
    }
    throw error;
  }
}

/**
 * Probe available models (and optionally a specific target model's effort options) using an
 * isolated temporary `DSH_HOME` so no empty probe sessions pollute the user's real `$DSH_HOME/sessions`.
 */
export async function probeDshModelsIsolated(
  config: DshConfig,
  cwd: string,
  onDefaultCatalogUpdate: (options: readonly DshConfigOption[] | undefined) => void,
  options?: {
    targetModelWireValue?: string;
    onModelCatalogUpdate?: (
      modelWireValue: string,
      configOptions: readonly DshConfigOption[] | undefined,
    ) => void;
  },
): Promise<ReplyModels> {
  const probeHome = await mkdtemp(join(tmpdir(), 'pier-dsh-probe-'));
  let probeClient: DshAcpClient | undefined;
  try {
    probeClient = await DshAcpClient.connect({
      command: config.command,
      args: config.args,
      env: { ...config.childEnv, DSH_HOME: probeHome },
      cwd,
      requestTimeoutMs: config.requestTimeoutMs,
      handlers: {
        onUpdate: () => {},
        onPermissionRequest: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
        onDisconnect: () => {},
      },
    });
    const created = await probeClient.newSession(cwd, []);
    onDefaultCatalogUpdate(created.configOptions);
    const targetWire = options?.targetModelWireValue;
    if (targetWire && targetWire !== currentModelWireValue(created.configOptions)) {
      const switched = await probeClient.setConfigOption(created.sessionId, 'model', targetWire);
      options?.onModelCatalogUpdate?.(targetWire, switched.configOptions);
    }
    await probeClient.closeSession(created.sessionId).catch((error: unknown) => {
      process.emitWarning(`DSH probe session/close failed: ${String(error)}`, {
        code: 'DSH_ACP',
      });
    });
    const parsed = parseDshConfigOptions(
      created.configOptions,
      probeClient.capabilities.supportsImageInput,
    );
    if (parsed.replyModels.models.length === 0) {
      throw new PierError(
        'reply_settings_unavailable',
        'DeepSeek Harness 未返回可用模型列表。',
        409,
      );
    }
    return parsed.replyModels;
  } finally {
    await probeClient?.close();
    await rm(probeHome, { recursive: true, force: true });
  }
}

export function settlePromptSuccess(
  session: LiveSessionState,
  turn: LiveTurnState,
  stopReason: string,
  publish: (change: NativeChange) => void,
): string {
  const completedAtMs = Date.now();
  const completedAt = new Date(completedAtMs).toISOString();
  const wasCancelled = turn.cancelling || stopReason === 'cancelled';
  const settledTurnId = turn.turnId;
  if (session.activeTurn !== turn) return settledTurnId;
  turn.status = wasCancelled ? 'interrupted' : 'completed';
  turn.completedAt = completedAt;
  session.updatedAt = completedAt;
  session.lastTurnTimeMs = completedAtMs;
  session.lastTerminalStatus = turn.status;
  if (!wasCancelled) {
    session.lastFailure = undefined;
    const lastEntry = turn.entries.at(-1);
    if (lastEntry?.kind === 'assistant' && lastEntry.item.kind === 'text') {
      lastEntry.item.phase = 'final_answer';
    }
  }
  for (const pending of turn.approvals.values()) {
    pending.resolve({ outcome: { outcome: 'cancelled' } });
  }
  turn.approvals.clear();
  session.completedTurns.push(turn);
  session.activeTurn = undefined;
  turn.resolveCompletion();
  publish({
    nativeId: session.nativeId,
    scope: 'messages',
    changedTurn: settledTurnId,
    transition: {
      type: wasCancelled ? 'turn.interrupted' : 'turn.completed',
      turnId: settledTurnId,
    },
  });
  publish({ nativeId: session.nativeId, scope: 'session' });
  return settledTurnId;
}

export function settlePromptError(
  session: LiveSessionState,
  turn: LiveTurnState,
  error: unknown,
  publish: (change: NativeChange) => void,
): void {
  if (session.activeTurn !== turn) return;
  const completedAtMs = Date.now();
  const completedAt = new Date(completedAtMs).toISOString();
  const settledTurnId = turn.turnId;
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof PierError ? error.code : 'turn_failed';
  turn.status = turn.cancelling ? 'interrupted' : 'failed';
  turn.completedAt = completedAt;
  session.updatedAt = completedAt;
  session.lastTurnTimeMs = completedAtMs;
  session.lastTerminalStatus = turn.status;
  if (!turn.cancelling) {
    turn.failure = classifyTurnFailure({
      code,
      text: message,
      observedAt: completedAt,
      agent: 'dsh',
    });
    session.lastFailure = turn.failure;
  }
  for (const pending of turn.approvals.values()) {
    pending.resolve({ outcome: { outcome: 'cancelled' } });
  }
  turn.approvals.clear();
  session.completedTurns.push(turn);
  session.activeTurn = undefined;
  turn.resolveCompletion();
  publish({
    nativeId: session.nativeId,
    scope: 'messages',
    changedTurn: settledTurnId,
    transition: {
      type: turn.cancelling ? 'turn.interrupted' : 'turn.failed',
      turnId: settledTurnId,
    },
  });
  publish({ nativeId: session.nativeId, scope: 'session' });
}

import {
  classifyTurnFailure,
  PierError,
  type NativeChange,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import {
  DshAcpClient,
  parseDshConfigOptions,
  type DshConfigOption,
  type DshPermissionRequestParams,
  type DshPermissionResponse,
} from './acp-client.ts';
import {
  buildApprovalCard,
  type LiveSessionState,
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

export function disconnectAllLiveSessions(
  sessions: Iterable<LiveSessionState>,
  publish: (change: NativeChange) => void,
): void {
  const now = new Date().toISOString();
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
      if (!turn.cancelling) {
        turn.failure = classifyTurnFailure({
          code: 'dsh_disconnected',
          text: 'DeepSeek Harness ACP 连接已断开。',
          observedAt: now,
          agent: 'dsh',
        });
        session.lastFailure = turn.failure;
        turn.onStream?.({ type: 'turnFailed', turnId: turn.turnId });
      } else {
        turn.onStream?.({ type: 'interrupted' });
      }
      session.completedTurns.push(turn);
      session.activeTurn = undefined;
      turn.resolveCompletion();
    }
    publish({
      nativeId: session.nativeId,
      scope: 'session',
      transition: {
        type: turn.status === 'interrupted' ? 'turn.interrupted' : 'turn.failed',
        turnId: turn.turnId,
      },
    });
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

export async function applyLiveSettings(
  client: DshAcpClient,
  session: LiveSessionState,
  settings: ReplySettings | undefined,
  onConfigUpdate: (options: DshConfigOption[]) => void,
): Promise<void> {
  if (!settings) return;
  if (settings.permissionMode) {
    throw new PierError(
      'reply_settings_unavailable',
      'DeepSeek Harness ACP 不支持通过会话参数切换权限模式。',
      409,
    );
  }
  if (!settings.model && !settings.effort) return;
  if (settings.model) {
    const catalog = parseDshConfigOptions(
      session.configOptions,
      client.capabilities.supportsImageInput,
    );
    const wireValue = catalog.modelValueByKey.get(settings.model);
    if (!wireValue) {
      throw new PierError(
        'reply_settings_invalid',
        `DeepSeek Harness 不支持所选模型：${settings.model}`,
        409,
      );
    }
    const updated = await client.setConfigOption(session.nativeId, 'model', wireValue);
    session.configOptions = updated.configOptions;
    onConfigUpdate(updated.configOptions);
  }
  if (settings.effort) {
    const catalog = parseDshConfigOptions(
      session.configOptions,
      client.capabilities.supportsImageInput,
    );
    const wireValue =
      catalog.effortValueByKey.get(settings.effort) ??
      catalog.effortValueByKey.get(settings.effort.toLowerCase());
    if (wireValue === undefined) {
      throw new PierError(
        'reply_settings_invalid',
        `DeepSeek Harness 当前模型不支持所选思考深度：${settings.effort}`,
        409,
      );
    }
    const updated = await client.setConfigOption(session.nativeId, 'reasoning_effort', wireValue);
    session.configOptions = updated.configOptions;
    onConfigUpdate(updated.configOptions);
  }
}

import { channel } from 'node:diagnostics_channel';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import {
  nativeProviderId,
  PierError,
  type Adapter,
  type LocalQuotaScope,
  type SessionMcpProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import { originalDirectory, writableDirectory } from './escape-state.ts';
import { prepareForkRollout, runWithForkRolloutCleanup } from './fork-rollout.ts';
import type { LegacyHistory } from './legacy.ts';
import { resolveCodexProxyEffort, type CodexModelCache } from './model-cache.ts';
import { observeFirstInput } from './notifications.ts';
import { codexPermissionSettings, codexThreadPermissionSettings } from './permissions.ts';
import { decode, fullThread, thread } from './protocol.ts';
import type { CodexRpcLifecycle } from './rpc-lifecycle.ts';
import { resolveCodexReplySettings } from './service-tier.ts';
import { readThread } from './thread-history.ts';
import type { ActiveTurnTracker } from './turn-control.ts';

export interface SessionCreateForkDeps {
  home: string;
  lifecycle: CodexRpcLifecycle;
  legacy: LegacyHistory;
  modelCache: CodexModelCache;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  quotaScope: () => LocalQuotaScope | undefined;
  rememberedPermissions: LRUCache<string, string>;
  rememberThreadServiceTier: (
    nativeId: string,
    requested: string | undefined,
    responseTier: string | null | undefined,
    rolloutRevision?: string,
  ) => void;
  activeTurnTracker: ActiveTurnTracker;
}

export function createCodexSessionCreateFork(
  deps: SessionCreateForkDeps,
): Pick<Adapter, 'create' | 'fork'> {
  const {
    home,
    lifecycle,
    legacy,
    modelCache,
    mcp,
    providers,
    quotaScope,
    rememberedPermissions,
    rememberThreadServiceTier,
    activeTurnTracker,
  } = deps;

  return {
    async create(cwd, text, images = [], settings, creation) {
      const access = creation?.pierMcp;
      if (access && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前 Codex 来源未配置 Pier MCP。', 409);
      const servers = access && mcp?.servers(access, { requestId: creation?.requestId });
      const permission = codexPermissionSettings(settings?.permissionMode);
      const threadPermission = codexThreadPermissionSettings(settings?.permissionMode);
      const target = await lifecycle.openForProvider(settings?.provider, settings?.model);
      const effectiveModel =
        settings?.model ?? (target.isProxy ? target.profile?.defaultModel : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(target.rpc, undefined, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const effectiveContextWindow =
        target.isProxy && target.contextWindowPolluted && effectiveModel?.trim()
          ? target.contextWindows?.get(effectiveModel.trim())
          : undefined;
      const startConfig =
        servers || effectiveEffort || effectiveServiceTier || effectiveContextWindow
          ? {
              ...(servers && { mcp_servers: servers }),
              ...(effectiveEffort && { model_reasoning_effort: effectiveEffort }),
              ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
              ...(effectiveContextWindow && { model_context_window: effectiveContextWindow }),
            }
          : undefined;
      const rpc = target.rpc;
      const started = decode(
        z.object({ thread, serviceTier: z.string().nullish() }),
        await rpc.request('thread/start', {
          cwd,
          historyMode: 'legacy',
          ...threadPermission,
          ...(target.isProxy && { modelProvider: target.providerId }),
          ...(effectiveModel && { model: effectiveModel }),
          ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
          ...(startConfig && { config: startConfig }),
        }),
        'thread/start',
      );
      if ((await originalDirectory(started.thread.cwd)) !== cwd)
        throw new PierError('codex_identity', '新会话的工作目录与请求不一致。', 502);
      const nativeId = started.thread.id;
      rememberThreadServiceTier(
        nativeId,
        effectiveServiceTier,
        started.serviceTier,
        (await legacy.readTurnContext(started.thread)).revision,
      );
      if (target.proxyEntry) lifecycle.proxyPool.rememberThread(nativeId, target.proxyEntry);
      if (access) mcp!.remember(nativeId, access, { requestId: creation?.requestId });
      await providers?.remember(
        nativeId,
        target.providerId,
        target.isProxy ? undefined : quotaScope(),
      );
      if (lifecycle.getObservedRpc() === rpc) lifecycle.controlSubscriptions.add(nativeId);
      lifecycle.threadIdleReaper.track(nativeId, rpc, { active: true });
      const firstInput = observeFirstInput(rpc, nativeId);
      const imageUrls = images.map((i) => 'data:' + i.mediaType + ';base64,' + i.data);
      let acceptedTurn: string | undefined;
      try {
        const result = decode(
          z.object({
            threadId: z.literal(nativeId).optional(),
            turn: z.object({
              id: z.string().regex(/\S/),
              threadId: z.literal(nativeId).optional(),
            }),
          }),
          await rpc.request('turn/start', {
            threadId: nativeId,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            input: [
              ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
              ...imageUrls.map((url) => ({ type: 'image', url })),
            ],
          }),
          'turn/start',
        );
        acceptedTurn = result.turn.id;
        await firstInput.confirm(
          acceptedTurn,
          { ...(text && { text }), ...(imageUrls.length && { imageUrls }) },
          () => readThread(rpc, nativeId, fullThread, true),
        );
        if (rpc.respond) {
          activeTurnTracker.recordConfirmed(
            rpc,
            target.providerId,
            { ...started.thread, status: { type: 'active' } },
            acceptedTurn,
          );
        }
        if (settings?.permissionMode) rememberedPermissions.set(nativeId, settings.permissionMode);
        return { nativeId, turnId: acceptedTurn };
      } catch (error) {
        if (acceptedTurn) {
          channel('ai-pier.codex.observation').publish({
            stage: 'creation-history',
            threadId: nativeId,
            turnId: acceptedTurn,
            code:
              error instanceof PierError
                ? error.code
                : error instanceof Error
                  ? error.name
                  : 'unknown',
          });
          throw new PierError(
            'delivery_unknown',
            `Codex 已接收首条消息，但新会话 ${nativeId} 的历史暂未能确认。请核对原会话，避免重复发送。`,
            502,
          );
        }
        throw new PierError(
          'delivery_unknown',
          `已创建 Codex 会话 ${nativeId}，首条消息的投递状态未确认，请在会话列表中核对。`,
          502,
        );
      } finally {
        if (!acceptedTurn) lifecycle.threadIdleReaper.markIdle(nativeId);
        firstInput.close();
      }
    },

    async fork(nativeId, forkOptions) {
      const sourceRpc = await lifecycle.readRpcFor(nativeId);
      const sourceThread = await readThread(sourceRpc, nativeId, thread, false);
      if (!forkOptions.settings?.provider) {
        await lifecycle.requireContext(sourceRpc, sourceThread);
      }
      const readOnlyFork = forkOptions.settings?.permissionMode === 'read-only';
      const cwd = readOnlyFork
        ? await originalDirectory(sourceThread.cwd)
        : await writableDirectory(sourceThread.cwd);
      if (!cwd)
        throw new PierError(
          'invalid_directory',
          readOnlyFork
            ? '原会话的工作目录不可访问，无法 Fork。'
            : '原会话的工作目录不可访问或不可写，无法执行可写 Fork。',
          409,
        );
      const { text, images = [], settings, pierMcp, requestId } = forkOptions;
      const permission = codexPermissionSettings(settings?.permissionMode);
      const threadPermission = codexThreadPermissionSettings(settings?.permissionMode);
      const assignedProviderId = providers?.assigned(nativeId);
      const sourceProviderId = assignedProviderId ?? nativeProviderId;
      const targetProviderId = settings?.provider ?? sourceProviderId;
      const sameProvider = targetProviderId === sourceProviderId;
      const sourceTurnContext =
        !settings?.model && sameProvider && !sourceThread.model?.trim()
          ? await legacy.readTurnContext(sourceThread)
          : undefined;
      const inheritedSourceModel = sourceThread.model?.trim() || sourceTurnContext?.model;
      const requestedForkModel =
        settings?.model ?? (sameProvider ? inheritedSourceModel : undefined);
      const target = await lifecycle.openForProvider(targetProviderId, requestedForkModel);
      const effectiveModel =
        settings?.model ??
        (target.isProxy
          ? sameProvider
            ? (inheritedSourceModel ?? target.profile?.defaultModel)
            : target.profile?.defaultModel
          : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(target.rpc, undefined, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前 Codex 来源未配置 Pier MCP。', 409);
      const servers = inheritedMcp ? mcp!.servers(inheritedMcp, { requestId }) : undefined;
      const effectiveContextWindow =
        target.isProxy && target.contextWindowPolluted && effectiveModel?.trim()
          ? target.contextWindows?.get(effectiveModel.trim())
          : undefined;
      const forkConfig =
        servers || effectiveEffort || effectiveServiceTier || effectiveContextWindow
          ? {
              ...(servers && { mcp_servers: servers }),
              ...(effectiveEffort && { model_reasoning_effort: effectiveEffort }),
              ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
              ...(effectiveContextWindow && { model_context_window: effectiveContextWindow }),
            }
          : undefined;
      const preparedRollout = await prepareForkRollout({
        home,
        sourceThread,
        sourceRpc,
        sourceProviderId,
        sourceHasExplicitProviderBinding: assignedProviderId !== undefined,
        target,
      });
      const forkedHeader = await runWithForkRolloutCleanup(preparedRollout, nativeId, async () => {
        const forked = decode(
          z.object({ thread, serviceTier: z.string().nullish() }),
          await target.rpc.request('thread/fork', {
            threadId: nativeId,
            ...(preparedRollout.path && { path: preparedRollout.path }),
            cwd,
            excludeTurns: true,
            ...threadPermission,
            ...(target.isProxy && { modelProvider: target.providerId }),
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            ...(forkConfig && { config: forkConfig }),
          }),
          'thread/fork',
        );
        if (forked.thread.id === nativeId)
          throw new PierError('codex_identity', 'Codex Fork 未生成独立的新会话标识。', 502);
        const nextId = forked.thread.id;
        rememberThreadServiceTier(
          nextId,
          effectiveServiceTier,
          forked.serviceTier,
          (await legacy.readTurnContext(forked.thread)).revision,
        );
        if (target.proxyEntry) lifecycle.proxyPool.rememberThread(nextId, target.proxyEntry);
        if (inheritedMcp) mcp!.remember(nextId, inheritedMcp, { requestId });
        await providers?.remember(
          nextId,
          target.providerId,
          target.isProxy ? undefined : quotaScope(),
        );
        if (lifecycle.getObservedRpc() === target.rpc) lifecycle.controlSubscriptions.add(nextId);
        lifecycle.threadIdleReaper.track(nextId, target.rpc, {
          active: Boolean(text?.trim() || images.length),
        });
        return forked.thread;
      });
      const forkedId = forkedHeader.id;

      if (!text?.trim() && !images.length) {
        if (settings?.permissionMode) rememberedPermissions.set(forkedId, settings.permissionMode);
        return { nativeId: forkedId };
      }
      const identity = requestId ? { clientMessageId: requestId } : {};
      let result: { turn: { id: string } };
      try {
        result = decode(
          z.object({ turn: z.object({ id: z.string() }) }),
          await target.rpc.request('turn/start', {
            threadId: forkedId,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            ...(requestId && { clientUserMessageId: requestId }),
            input: [
              ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
              ...images.map((i) => ({
                type: 'image',
                url: 'data:' + i.mediaType + ';base64,' + i.data,
              })),
            ],
          }),
          'turn/start',
        );
      } catch (error) {
        lifecycle.threadIdleReaper.markIdle(forkedId);
        throw error;
      }
      activeTurnTracker.recordConfirmed(
        target.rpc,
        target.providerId,
        { ...forkedHeader, status: { type: 'active' } },
        result.turn.id,
      );
      if (settings?.permissionMode) rememberedPermissions.set(forkedId, settings.permissionMode);
      return { nativeId: forkedId, turnId: result.turn.id, ...identity };
    },
  };
}

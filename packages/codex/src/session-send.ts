import { channel } from 'node:diagnostics_channel';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import {
  nativeProviderId,
  PierError,
  type Adapter,
  type SessionMcpProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import type { ActivityReader } from './activity.ts';
import { originalDirectory, replyRoute as resolveReplyRoute } from './escape-state.ts';
import type { LegacyHistory } from './legacy.ts';
import { resolveCodexProxyEffort, type CodexModelCache } from './model-cache.ts';
import {
  codexLiveSwitchUnsupportedError,
  codexPermissionSettings,
  codexThreadPermissionSettings,
} from './permissions.ts';
import { decode, thread } from './protocol.ts';
import { isProxyEntryModelCovered } from './proxy-pool.ts';
import type { CodexRpcLifecycle } from './rpc-lifecycle.ts';
import {
  hasRawServiceTier,
  resolveAuthoritativeCodexServiceTier,
  resolveCodexReplySettings,
  shouldClearStaleCodexServiceTier,
  type PendingServiceTierRecord,
} from './service-tier.ts';
import type { CodexSessionProjection } from './session-projection.ts';
import { owned, readTurns } from './thread-history.ts';
import { resolveCodexInterruptibleTurn, type ActiveTurnTracker } from './turn-control.ts';
import { sendExplicitDelivery } from './turn-delivery.ts';

const sendDiagnostics = channel('ai-pier.codex.observation');

function reportSendDiagnostic(stage: string, threadId: string, error: unknown): void {
  sendDiagnostics.publish({
    stage,
    threadId,
    code: error instanceof PierError ? error.code : 'codex_send_error',
    errorName: error instanceof Error ? error.name : typeof error,
  });
}

export interface SessionSendDeps {
  lifecycle: CodexRpcLifecycle;
  activity: ActivityReader;
  legacy: LegacyHistory;
  modelCache: CodexModelCache;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  rememberedPermissions: LRUCache<string, string>;
  rememberedServiceTiers: LRUCache<string, PendingServiceTierRecord>;
  rememberThreadServiceTier: (
    nativeId: string,
    requested: string | undefined,
    responseTier: string | null | undefined,
    rolloutRevision?: string,
  ) => void;
  activeTurnTracker: ActiveTurnTracker;
  projection: CodexSessionProjection;
}

export function createCodexSessionSend(
  deps: SessionSendDeps,
): Pick<Adapter, 'setPermissionMode' | 'answerQuestion' | 'interrupt' | 'send'> {
  const {
    lifecycle,
    activity,
    legacy,
    modelCache,
    mcp,
    providers,
    rememberedPermissions,
    rememberedServiceTiers,
    rememberThreadServiceTier,
    activeTurnTracker,
    projection,
  } = deps;

  return {
    async setPermissionMode(nativeId, mode) {
      codexPermissionSettings(mode);
      const rpc = await lifecycle.readRpcFor(nativeId);
      const t = await readTurns(rpc, nativeId, 'control');
      await lifecycle.requireContext(rpc, t);
      if (t.status.type === 'active') throw codexLiveSwitchUnsupportedError();
      const route = await resolveReplyRoute(rpc, t, activity, owned);
      if (route.mode === 'steer') throw codexLiveSwitchUnsupportedError();
      if (route.mode === 'read-only') throw new PierError('session_read_only', route.reason, 409);
      rememberedPermissions.set(nativeId, mode);
      lifecycle.publish({ nativeId, scope: 'session' });
      return { permissionMode: mode };
    },

    async answerQuestion(nativeId, response, requestId) {
      const rpc = await lifecycle.readRpcFor(nativeId);
      const t = await legacy.project(await readTurns(rpc, nativeId, { turns: 1 }));
      await lifecycle.requireContext(rpc, t);
      await projection.questionsFor(rpc, t, await resolveReplyRoute(rpc, t, activity, owned), {
        response,
        requestId,
      });
    },

    async interrupt(nativeId, turnId) {
      const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
      const ownedEntry =
        assigned !== nativeProviderId
          ? lifecycle.proxyPool.entryForThread(nativeId, assigned)
          : undefined;
      const rpc = ownedEntry
        ? await ownedEntry.rpc.then((connected) => {
            lifecycle.borrowRpc(connected);
            return connected;
          })
        : (await lifecycle.openForProvider(assigned)).rpc;
      const t = await readTurns(rpc, nativeId, 'control');
      await lifecycle.requireContext(rpc, t);
      const route = await resolveReplyRoute(rpc, t, activity, owned);
      const activeTurnId = await resolveCodexInterruptibleTurn(
        rpc,
        t,
        route,
        providers,
        lifecycle.proxyPool,
      );
      if (!activeTurnId || activeTurnId !== turnId)
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      const result = await rpc.request('turn/interrupt', { threadId: nativeId, turnId });
      if (!z.object({}).safeParse(result).success)
        throw new PierError('delivery_unknown', 'Codex 中断回执无效，请核对原轮次。', 502);
      activeTurnTracker.invalidateThread(rpc, nativeId);
    },

    async send(nativeId, text, images = [], settings, context) {
      const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
      const delivery = context?.delivery;
      if (delivery && settings)
        throw new PierError('reply_settings_unavailable', '引导和排队沿用当前会话设置。', 409);
      if (settings?.provider && settings.provider !== assigned) {
        throw new PierError(
          'fork_required',
          '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
          409,
        );
      }
      if (delivery) {
        return sendExplicitDelivery(
          { lifecycle, activity, providers, activeTurnTracker },
          nativeId,
          assigned,
          text,
          images,
          context,
        );
      }

      const retiredOwner =
        !settings?.model && assigned !== nativeProviderId
          ? lifecycle.proxyPool.entryForThread(nativeId, assigned)
          : undefined;
      let target = retiredOwner?.retired
        ? await retiredOwner.rpc.then((connected) => {
            lifecycle.borrowRpc(connected);
            return {
              rpc: connected,
              providerId: assigned,
              isProxy: true,
              profile: providers?.list().find((item) => item.id === assigned),
              proxyEntry: retiredOwner,
              contextWindows: retiredOwner.contextWindows,
              contextWindowPolluted: retiredOwner.contextWindowPolluted,
            };
          })
        : await lifecycle.openForProvider(assigned, settings?.model);
      let rpc = target.rpc;
      let t = await readTurns(rpc, nativeId, 'control');
      await lifecycle.requireContext(rpc, t);
      let route = await resolveReplyRoute(rpc, t, activity, owned);
      if (route.mode === 'read-only') throw new PierError('session_read_only', route.reason, 409);
      const input = [
        ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
        ...images.map((i) => ({ type: 'image', url: 'data:' + i.mediaType + ';base64,' + i.data })),
      ];
      const clientMessageId = context?.requestId;
      const identity = clientMessageId ? { clientMessageId } : {};
      const params = {
        threadId: nativeId,
        input,
        ...(clientMessageId && { clientUserMessageId: clientMessageId }),
      };

      const steerActiveTurn = async (turnId: string) => {
        const hasNonPermissionChange = Boolean(
          settings &&
          (settings.model || settings.effort || hasRawServiceTier(settings) || settings.provider),
        );
        const changesPermission = Boolean(
          settings?.permissionMode &&
          settings.permissionMode !==
            (rememberedPermissions.get(nativeId) ?? (await legacy.readPermissionMode(t))),
        );
        if (hasNonPermissionChange || changesPermission)
          throw new PierError(
            'reply_settings_unavailable',
            '本轮正在执行，请在下一轮更换模型或思考深度。',
            409,
          );
        const method = 'turn/steer';
        lifecycle.threadIdleReaper.markActive(nativeId, rpc);
        try {
          const result = decode(
            z.object({ turnId: z.literal(turnId) }),
            await rpc.request(method, { ...params, expectedTurnId: turnId }),
            method,
          );
          activeTurnTracker.recordConfirmed(rpc, assigned, t, result.turnId);
          return { nativeId, turnId: result.turnId, ...identity };
        } catch (error) {
          activeTurnTracker.invalidateThread(rpc, nativeId);
          throw error;
        }
      };

      if (route.mode === 'steer') {
        return steerActiveTurn(route.turnId);
      }

      let preTurnContext = await legacy.readTurnContext(t);
      const resolvedModel = t.model?.trim() || preTurnContext.model;
      const needsCatalogCoverage =
        !settings?.model &&
        assigned !== nativeProviderId &&
        target.isProxy &&
        Boolean(
          (resolvedModel &&
            target.proxyEntry &&
            !isProxyEntryModelCovered(target.proxyEntry, resolvedModel)) ||
          (target.proxyEntry?.retired && route.mode === 'resume'),
        );
      if (needsCatalogCoverage) {
        const reopened = await lifecycle.openForProvider(assigned, resolvedModel);
        if (reopened.rpc !== rpc) {
          if (route.mode === 'start') {
            await rpc.request('thread/unsubscribe', { threadId: nativeId }).catch((error) => {
              reportSendDiagnostic('proxy-catalog-upgrade-unsubscribe', nativeId, error);
            });
            lifecycle.threadIdleReaper.forget(nativeId);
            lifecycle.proxyPool.forgetThread(nativeId, rpc);
          }
          target = reopened;
          rpc = reopened.rpc;
          t = await readTurns(rpc, nativeId, 'control');
          await lifecycle.requireContext(rpc, t);
          route = await resolveReplyRoute(rpc, t, activity, owned);
          if (route.mode === 'read-only') {
            throw new PierError('session_read_only', route.reason, 409);
          }
          if (route.mode === 'steer') {
            return steerActiveTurn(route.turnId);
          }
          preTurnContext = await legacy.readTurnContext(t);
        } else {
          target = reopened;
        }
      }

      const preTurnRolloutRevision = preTurnContext.revision;
      const effectivePermissionMode =
        settings?.permissionMode ?? rememberedPermissions.get(nativeId);
      const permission = codexPermissionSettings(effectivePermissionMode);
      const threadPermission = codexThreadPermissionSettings(effectivePermissionMode);
      const effectiveThreadModel = t.model?.trim() || preTurnContext.model || resolvedModel;
      const effectiveModel =
        settings?.model ??
        (target.isProxy ? (effectiveThreadModel ?? target.profile?.defaultModel) : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        fallbackModel: effectiveThreadModel,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(rpc, t, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const priorServiceTier = resolveAuthoritativeCodexServiceTier({
        threadServiceTier: t.serviceTier,
        rollout: preTurnContext,
        remembered: rememberedServiceTiers.get(nativeId),
      });
      const clearStaleServiceTier =
        !effectiveServiceTier &&
        (await shouldClearStaleCodexServiceTier({
          isProxy: target.isProxy,
          providerId: target.providerId,
          targetModel: effectiveModel ?? effectiveThreadModel,
          priorServiceTier,
          providers,
          loadNativeCatalog: () =>
            modelCache.readForThread(rpc, t, { providerId: target.providerId }),
        }));
      const serviceTierParam = effectiveServiceTier
        ? { serviceTier: effectiveServiceTier }
        : clearStaleServiceTier
          ? { serviceTier: null }
          : {};
      let activeHeader = t;
      if (route.mode === 'resume') {
        const access = mcp?.access(nativeId);
        const resumeModel = (effectiveModel ?? effectiveThreadModel)?.trim();
        const resumeContextWindow =
          target.isProxy && target.contextWindowPolluted && resumeModel
            ? target.contextWindows?.get(resumeModel)
            : undefined;
        const resumeConfig =
          access || effectiveServiceTier || clearStaleServiceTier || resumeContextWindow
            ? {
                ...(access && { mcp_servers: mcp!.servers(access, { nativeId }) }),
                ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
                ...(clearStaleServiceTier && { service_tier: null }),
                ...(resumeContextWindow && { model_context_window: resumeContextWindow }),
              }
            : undefined;
        const resumedPayload = decode(
          z.object({ thread, serviceTier: z.string().nullish() }),
          await rpc.request('thread/resume', {
            threadId: nativeId,
            excludeTurns: true,
            ...threadPermission,
            ...(target.isProxy && { modelProvider: target.providerId }),
            ...(effectiveModel && { model: effectiveModel }),
            ...serviceTierParam,
            ...(resumeConfig && { config: resumeConfig }),
          }),
          'thread/resume',
        );
        const { thread: resumed } = resumedPayload;
        if (resumed.id !== nativeId || (await originalDirectory(resumed.cwd)) !== route.cwd)
          throw new PierError('codex_identity', '恢复结果与原会话的身份或目录不一致。', 502);
        if (
          resumed.status.type !== 'idle' ||
          resumed.status.activeFlags?.length ||
          resumed.canAcceptDirectInput === false
        )
          throw new PierError('session_read_only', '恢复后的会话当前无法开始下一轮。', 409);
        rememberThreadServiceTier(
          nativeId,
          effectiveServiceTier,
          clearStaleServiceTier ? null : resumedPayload.serviceTier,
          preTurnRolloutRevision,
        );
        if (target.proxyEntry) lifecycle.proxyPool.rememberThread(nativeId, target.proxyEntry);
        if (lifecycle.getObservedRpc() === rpc) lifecycle.controlSubscriptions.add(nativeId);
        lifecycle.threadIdleReaper.track(nativeId, rpc, { active: true });
        activeHeader = { ...resumed, turns: [] };
      }
      const method = 'turn/start';
      lifecycle.threadIdleReaper.markActive(nativeId, rpc);
      let result: { turn: { id: string } };
      try {
        result = decode(
          z.object({ turn: z.object({ id: z.string() }) }),
          await rpc.request(method, {
            ...params,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...serviceTierParam,
          }),
          method,
        );
      } catch (error) {
        lifecycle.threadIdleReaper.markIdle(nativeId);
        throw error;
      }
      activeTurnTracker.recordConfirmed(
        rpc,
        target.providerId,
        { ...activeHeader, status: { type: 'active' } },
        result.turn.id,
      );
      if (effectiveServiceTier) {
        rememberedServiceTiers.set(nativeId, {
          tier: effectiveServiceTier,
          rolloutRevision: preTurnRolloutRevision,
        });
      } else if (clearStaleServiceTier) {
        rememberedServiceTiers.set(nativeId, {
          tier: undefined,
          rolloutRevision: preTurnRolloutRevision,
        });
      } else if (settings?.model && settings.model !== effectiveThreadModel) {
        rememberedServiceTiers.delete(nativeId);
      }
      if (settings?.permissionMode) rememberedPermissions.set(nativeId, settings.permissionMode);
      return { nativeId, turnId: result.turn.id, ...identity };
    },
  };
}

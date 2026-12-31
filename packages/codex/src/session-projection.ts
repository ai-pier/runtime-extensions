import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import {
  nativeProviderId,
  PierError,
  type Access,
  type Adapter,
  type QuestionResponse,
  type SessionProviderResolver,
} from '@ai-pier/core';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';
import type { ActivityReader } from './activity.ts';
import { reportApprovalDiagnostic, resolveLiveApprovals, waitingForApproval } from './approvals.ts';
import { canForkThread, replyRoute as resolveReplyRoute, type ReplyRoute } from './escape-state.ts';
import { readNativeImage } from './images.ts';
import type { LegacyHistory } from './legacy.ts';
import { history, readToolBody } from './messages.ts';
import {
  attachProxyCurrent,
  buildCodexProxyFallbackCatalog,
  projectCodexDetailSelection,
  type CodexCurrentSelectionSource,
  type CodexModelCache,
  type CodexModelReadOptions,
} from './model-cache.ts';
import { decode, summary, thread, type FullThread } from './protocol.ts';
import { readCodexRolloutProseDetail } from './rollout-prose-reader.ts';
import type { RolloutReconcileIndex } from './rollout-reconcile-index.ts';
import type { CodexRpcLifecycle } from './rpc-lifecycle.ts';
import {
  resolveAuthoritativeCodexServiceTier,
  type PendingServiceTierRecord,
} from './service-tier.ts';
import {
  createCodexSessionInteractions,
  type CodexSessionInteractions,
} from './session-interactions.ts';
import {
  owned,
  pageAll,
  projectObservedTurn,
  readQueue,
  readThread,
  readTurns,
  summarizeTurns,
  turnItem,
  type ThreadHistory,
} from './thread-history.ts';
import { mergeReconciledThreads, reconcileListedThreads } from './threads.ts';
import type { CodexRpc } from './transport.ts';
import {
  isCodexActiveOwner,
  resolveCodexDeliveryTurn,
  resolveCodexInterruptibleTurn,
  type ActiveTurnTracker,
} from './turn-control.ts';
import { readVisualization } from './visualization.ts';

export interface SessionProjectionDeps {
  config: {
    home: string;
    endpoint?: string;
    executable: string;
    experimentalApi: boolean;
  };
  injectedRpc?: CodexRpc;
  reconcileMode: 'local' | 'rpc';
  lifecycle: CodexRpcLifecycle;
  activity: ActivityReader;
  legacy: LegacyHistory;
  rolloutIndex: RolloutReconcileIndex;
  modelCache: CodexModelCache;
  providers?: SessionProviderResolver;
  rememberedPermissions: LRUCache<string, string>;
  rememberedServiceTiers: LRUCache<string, PendingServiceTierRecord>;
  queuedAnswers: LRUCache<string, Set<string>>;
  mediaReads: Map<string, Promise<FullThread>>;
  activeTurnTracker: ActiveTurnTracker;
}

export interface CodexSessionProjection {
  questionsFor: CodexSessionInteractions['questionsFor'];
  review: CodexSessionInteractions['review'];
  methods: Pick<
    Adapter,
    | 'lookup'
    | 'inspectApprovals'
    | 'decideApproval'
    | 'list'
    | 'read'
    | 'readObserved'
    | 'readHistory'
    | 'readToolBody'
    | 'readImage'
    | 'readHtml'
    | 'replyModels'
  >;
}

export function createCodexSessionProjection(deps: SessionProjectionDeps): CodexSessionProjection {
  const {
    config,
    injectedRpc,
    reconcileMode,
    lifecycle,
    activity,
    legacy,
    rolloutIndex,
    modelCache,
    providers,
    rememberedPermissions,
    rememberedServiceTiers,
    queuedAnswers,
    mediaReads,
    activeTurnTracker,
  } = deps;

  const interactions = createCodexSessionInteractions({
    config,
    injectedRpc,
    lifecycle,
    providers,
    queuedAnswers,
  });

  function mediaThread(nativeId: string): Promise<FullThread> {
    let snapshot = mediaReads.get(nativeId);
    if (!snapshot) {
      const load = lifecycle.withBorrowScope(async () => {
        const rpc = await lifecycle.readRpcFor(nativeId);
        const source = await readTurns(rpc, nativeId, 'media');
        const [observed, projected] = await Promise.all([
          activity.observe(source),
          legacy.project(source),
        ]);
        return projectObservedTurn(projected, observed.activeTurnId);
      }, true);
      snapshot = load.finally(() => {
        if (mediaReads.get(nativeId) === snapshot) mediaReads.delete(nativeId);
      });
      mediaReads.set(nativeId, snapshot);
    }
    return snapshot;
  }

  function resolveSelectionSource(
    currentThread: Pick<FullThread, 'id' | 'model' | 'reasoningEffort' | 'serviceTier'>,
    turnContext: {
      permissionMode?: string;
      serviceTierSeen?: boolean;
      serviceTier?: string;
      model?: string;
      effort?: string;
      revision?: string;
    },
  ): CodexCurrentSelectionSource {
    const permissionMode =
      rememberedPermissions.get(currentThread.id) ?? turnContext.permissionMode;
    const serviceTier = resolveAuthoritativeCodexServiceTier({
      threadServiceTier: currentThread.serviceTier,
      rollout: turnContext,
      remembered: rememberedServiceTiers.get(currentThread.id),
      onStaleRemembered: () => rememberedServiceTiers.delete(currentThread.id),
    });
    const threadModel = currentThread.model?.trim() || undefined;
    const model = threadModel ?? turnContext.model;
    const threadEffort = currentThread.reasoningEffort?.trim() || undefined;
    const reasoningEffort =
      threadEffort ??
      (!threadModel || !turnContext.model || threadModel === turnContext.model
        ? turnContext.effort
        : undefined);
    return {
      model,
      reasoningEffort,
      serviceTier,
      permissionMode,
    };
  }

  async function detail(
    rpc: CodexRpc,
    source: ThreadHistory,
    toolBodies?: 'on-demand',
    bypassCache = false,
  ) {
    const read = source.observation && new Set(source.observation.readTurns);
    const projectTarget = read
      ? { ...source, turns: source.turns.filter(({ id }) => read.has(id)) }
      : source;
    const [observed, legacyProjected, context, turnContext, nativeGroups] = await Promise.all([
      activity.observe(source),
      legacy.project(projectTarget, bypassCache),
      lifecycle.nativeRoute(rpc, source),
      legacy.readTurnContext(source, bypassCache),
      activity.resolveNativeGroups(source),
    ]);
    const t = projectObservedTurn(source, observed.activeTurnId);
    const selectionSource = resolveSelectionSource(t, turnContext);
    const projected = lifecycle.livePlans.merge(
      projectObservedTurn(legacyProjected, observed.activeTurnId),
    );
    const messages = history(projected, toolBodies);
    const route: ReplyRoute =
      context.mode === 'read-only'
        ? context
        : await resolveReplyRoute(rpc, t, activity, owned, observed.writerHeld);
    const access: Access = route.mode === 'read-only' ? route : { mode: 'reply' };
    const assigned = providers?.assigned(t.id);
    const replySelection = await projectCodexDetailSelection({
      source: selectionSource,
      assignedProviderId: assigned,
      providers,
      loadNativeCatalog: () =>
        modelCache.readForThread(rpc, undefined, { providerId: nativeProviderId }),
    });
    if (
      waitingForApproval(t) &&
      assigned &&
      assigned !== nativeProviderId &&
      !lifecycle.proxyPool.entryForThread(t.id, assigned)
    ) {
      reportApprovalDiagnostic({
        stage: 'detail',
        outcome: 'missing_proxy_owner',
        threadId: t.id,
        providerId: assigned,
      });
    }
    const [
      canFork,
      approvals,
      pendingQuestions,
      interruptibleTurnId,
      { steerableTurnId, queuedMessages },
    ] = await Promise.all([
      canForkThread(t, context),
      (async () =>
        context.mode === 'available' &&
        waitingForApproval(t) &&
        (await isCodexActiveOwner(rpc, t, providers, lifecycle.proxyPool)) &&
        (await owned(rpc, t.id))
          ? resolveLiveApprovals(rpc, t, assigned ?? nativeProviderId)
          : [])(),
      context.mode === 'available' ? interactions.questionsFor(rpc, projected, route) : [],
      context.mode === 'available'
        ? resolveCodexInterruptibleTurn(rpc, t, route, providers, lifecycle.proxyPool)
        : undefined,
      (async () => {
        const turnId =
          context.mode === 'available'
            ? await resolveCodexDeliveryTurn(rpc, t, route, providers, lifecycle.proxyPool)
            : undefined;
        const queued = turnId ? await readQueue(rpc, t.id) : undefined;
        return { steerableTurnId: turnId, queuedMessages: queued };
      })(),
    ]);
    if (context.mode === 'available' && steerableTurnId) {
      activeTurnTracker.recordConfirmed(rpc, assigned ?? nativeProviderId, t, steerableTurnId);
    } else if (t.status.type !== 'active' || waitingForApproval(t)) {
      activeTurnTracker.invalidateThread(rpc, t.id);
    }
    const canReview = approvals.length > 0;
    return {
      session: {
        ...summary(t, observed, nativeGroups),
        activity: observed.activity,
      },
      access,
      canFork,
      messages,
      turns: summarizeTurns(t),
      ...(t.history && { history: t.history }),
      canReview,
      ...(approvals.length > 0 && { approvals }),
      ...(steerableTurnId && { steerableTurnId }),
      ...(queuedMessages && { queueableTurnId: steerableTurnId, queuedMessages }),
      ...(pendingQuestions.length && { pendingQuestions }),
      ...(replySelection && { replySelection }),
      ...((route.mode === 'start' || route.mode === 'resume' || route.mode === 'steer') && {
        canConfigureReply: true,
      }),
      ...(route.mode === 'resume' && { resumesOnSend: true }),
      ...(interruptibleTurnId && { interruptibleTurnId }),
    };
  }

  return {
    questionsFor: interactions.questionsFor,
    review: interactions.review,
    methods: {
      async lookup(nativeId) {
        return activity.session(
          await readThread(await lifecycle.readRpcFor(nativeId), nativeId, thread, false),
        );
      },
      inspectApprovals: (id) => interactions.review(id),
      async decideApproval(id, key, decision) {
        if (decision === 'always') {
          throw new PierError(
            'approval_choice_unsupported',
            '当前 Codex 来源不支持“始终允许此会话”，请选择“允许这一次”或“拒绝”。',
            409,
          );
        }
        await interactions.review(id, { key, choice: decision });
      },
      async list(reportIssue, scan) {
        let rpc: CodexRpc;
        try {
          rpc = await lifecycle.open();
        } catch (error) {
          if (error instanceof PierError && error.code === 'cli_not_installed') {
            reportIssue?.(error);
            return [];
          }
          throw error;
        }
        const resolveAuthoritative = async (nativeId: string) => {
          try {
            return await readThread(rpc, nativeId, thread, false);
          } catch (error) {
            if (error instanceof PierError && error.code === 'session_not_found') return undefined;
            throw error;
          }
        };
        const baseListParams = {
          sortKey: 'updated_at',
          modelProviders: [],
        };
        const uniqueThreads =
          scan === 'reconcile'
            ? await (async () => {
                const diskResult =
                  reconcileMode === 'local' && lifecycle.diskReconcileBudgetMs > 0
                    ? { threads: await rolloutIndex.scanSessions(), partial: false }
                    : await lifecycle.readReconcileDiskThreads(rpc, baseListParams);
                if (diskResult.partial) {
                  reportIssue?.(
                    new PierError(
                      'catalog_partial',
                      '磁盘目录扫描耗时较长，本次对账已回退为索引库结果，未入库历史会话将保持保留。',
                      504,
                      'warning',
                    ),
                  );
                }
                const indexedThreads = await pageAll(
                  rpc,
                  'thread/list',
                  { ...baseListParams, useStateDbOnly: true },
                  thread,
                );
                return mergeReconciledThreads(
                  indexedThreads,
                  diskResult.threads,
                  resolveAuthoritative,
                );
              })()
            : await reconcileListedThreads(
                await pageAll(
                  rpc,
                  'thread/list',
                  { ...baseListParams, ...(scan === 'indexed' && { useStateDbOnly: true }) },
                  thread,
                ),
                resolveAuthoritative,
              );
        const proxyEntries = lifecycle.proxyPool.allEntries();
        if (proxyEntries.length > 0) {
          const byId = new Map(uniqueThreads.map((item) => [item.id, item]));
          for (const entry of proxyEntries) {
            if (entry.closing) continue;
            const proxyRpc = await entry.rpc;
            lifecycle.borrowRpc(proxyRpc);
            const loadedIds = await pageAll(proxyRpc, 'thread/loaded/list', {}, z.string());
            for (const loadedId of loadedIds) {
              try {
                const live = await readThread(proxyRpc, loadedId, thread, false);
                if (live.ephemeral) continue;
                lifecycle.proxyPool.rememberThread(live.id, entry);
                byId.set(live.id, live);
              } catch (error) {
                if (error instanceof PierError && error.code === 'session_not_found') continue;
                throw error;
              }
            }
          }
          return activity.sessions([...byId.values()]);
        }
        return activity.sessions(uniqueThreads);
      },
      async read(nativeId, readOptions?: InternalDetailReadOptions) {
        const rpc = await lifecycle.readRpcFor(nativeId);
        if (readOptions?.proseOnly && readOptions?.bypassCache) {
          const rawMetadata = await readThread(rpc, nativeId, thread, false);
          const metadata = rawMetadata.path
            ? rawMetadata
            : {
                ...rawMetadata,
                path: (await rolloutIndex.findPathById(nativeId)) ?? rawMetadata.path,
              };
          const fast = await readCodexRolloutProseDetail({
            home: config.home,
            metadata,
            resolveContext: () => lifecycle.nativeRoute(rpc, metadata),
            resolveNativeGroups: () => activity.resolveNativeGroups(metadata),
            resolveActivity: (base) => activity.applyTransientNotice(metadata, base),
            recentTurns: readOptions.recentTurns,
          });
          if (fast) return fast;
        }
        const t = await readTurns(
          rpc,
          nativeId,
          readOptions?.recentTurns !== undefined ? { turns: readOptions.recentTurns } : 'full',
          (metadata) => lifecycle.observeLoaded(rpc, metadata),
        );
        return detail(rpc, t, readOptions?.toolBodies, readOptions?.bypassCache === true);
      },
      async readObserved(nativeId, request) {
        const rpc = await lifecycle.readRpcFor(nativeId);
        const t = await readTurns(rpc, nativeId, { observe: request }, (metadata) =>
          lifecycle.observeLoaded(rpc, metadata),
        );
        return { detail: await detail(rpc, t), history: t.observation };
      },
      async readHistory(nativeId, request) {
        const source = await readTurns(await lifecycle.readRpcFor(nativeId), nativeId, request);
        const [observed, legacyProjected] = await Promise.all([
          activity.observe(source),
          legacy.project(source),
        ]);
        const t = projectObservedTurn(source, observed.activeTurnId);
        const projected = lifecycle.livePlans.merge(
          projectObservedTurn(legacyProjected, observed.activeTurnId),
        );
        return {
          source: { nativeId: t.id, cwd: t.cwd },
          messages: history(projected, request.toolBodies),
          turns: summarizeTurns(t),
          history: t.history,
        };
      },
      async readToolBody(nativeId, ref) {
        const rpc = await lifecycle.readRpcFor(nativeId);
        const source = await readThread(rpc, nativeId, thread, false);
        if (source.historyMode === 'legacy') {
          const entry = await legacy.readItem(source, ref.turnId, ref.itemId);
          if (!entry) throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
          return {
            source: { nativeId: source.id, cwd: source.cwd },
            body: readToolBody(entry, ref, nativeId),
          };
        }
        if (source.historyMode !== 'paginated')
          throw new PierError('tool_body_unavailable', '此会话没有可加载的工具详情。', 404);
        const method = 'thread/items/read';
        const { data } = decode(
          z.object({ data: z.array(turnItem).max(1) }),
          await rpc.request(method, {
            threadId: nativeId,
            turnId: ref.turnId,
            itemIds: [ref.itemId],
          }),
          method,
        );
        const [entry] = data;
        if (!entry) throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
        if (entry.turnId !== ref.turnId || entry.item.id !== ref.itemId)
          throw new PierError('codex_identity', 'Codex 返回了其他工具记录。', 502);
        return {
          source: { nativeId: source.id, cwd: source.cwd },
          body: readToolBody(entry.item, ref, nativeId),
        };
      },
      async readImage(nativeId, key) {
        return readNativeImage(await mediaThread(nativeId), key);
      },
      async readHtml(nativeId, key) {
        return readVisualization(config.home, await mediaThread(nativeId), key);
      },
      async replyModels(nativeId, readOptions?: CodexModelReadOptions) {
        const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
        const rpc = await lifecycle.readRpcFor(nativeId);
        const t = await readTurns(rpc, nativeId, 'control');
        await lifecycle.requireContext(rpc, t);
        const route = await resolveReplyRoute(rpc, t, activity, owned);
        if (route.mode !== 'start' && route.mode !== 'resume' && route.mode !== 'steer') {
          throw new PierError(
            'reply_settings_unavailable',
            '模型和思考深度可在开始新一轮时设置。',
            409,
          );
        }
        const turnContext = await legacy.readTurnContext(t);
        const selectionSource = resolveSelectionSource(t, turnContext);
        if (assigned !== nativeProviderId) {
          if (providers?.models) {
            const catalog = await providers.models(assigned, {
              refresh: readOptions?.refresh,
              currentModel: selectionSource.model ?? undefined,
              currentEffort: selectionSource.reasoningEffort ?? undefined,
            });
            return attachProxyCurrent(catalog, selectionSource);
          }
          const profile = providers?.list().find((item) => item.id === assigned);
          if (profile && profile.mode === 'proxy') {
            return buildCodexProxyFallbackCatalog(profile, selectionSource);
          }
        }
        return modelCache.readForThread(rpc, selectionSource, {
          ...readOptions,
          providerId: assigned,
        });
      },
    },
  };
}

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';
import type {
  Adapter,
  LocalQuotaScope,
  ResolvedProvider,
  SessionMcpProvider,
  SessionProviderResolver,
} from '@ai-pier/core';
import { ActivityReader } from './activity.ts';
import { canonicalStoragePath } from './canonical-path.ts';
import { LegacyHistory } from './legacy.ts';
import { createCodexModelCache, type CodexModelReadOptions } from './model-cache.ts';
import {
  resolveNativeRoute,
  unavailableNativeRoute,
  type NativeContextOptions,
  type NativeRoute,
} from './native-context.ts';
import { codexPermissionModes } from './permissions.ts';
import { thread, type FullThread, type Thread as CodexThreadHeader } from './protocol.ts';
import { codexQuotaAttribution } from './quota-attribution.ts';
import { createCodexQuota } from './quota.ts';
import { RolloutReconcileIndex } from './rollout-reconcile-index.ts';
import { createCodexRpcLifecycle } from './rpc-lifecycle.ts';
import { normalizeCodexServiceTierId, type PendingServiceTierRecord } from './service-tier.ts';
import { createCodexSessionCreateFork } from './session-create-fork.ts';
import { createCodexSessionProjection } from './session-projection.ts';
import { createCodexSessionSend } from './session-send.ts';
import { readThread } from './thread-history.ts';
import {
  createTransientNoticeStore,
  type TransientActivityNotice,
  type TransientActivityNoticeKind,
} from './transient-notices.ts';
import type { CodexRpc } from './transport.ts';
import { createActiveTurnTracker } from './turn-control.ts';

export type { CodexRpc } from './transport.ts';
export type {
  CodexThreadHeader,
  NativeContextOptions,
  NativeRoute,
  TransientActivityNotice,
  TransientActivityNoticeKind,
};
export { resolveNativeRoute, unavailableNativeRoute };

export interface CodexOptions {
  quotaScope?: (accountIdentity?: string) => LocalQuotaScope;
  peekQuotaScope?: (accountIdentity?: string) => LocalQuotaScope | undefined;
  home?: string;
  executable?: string;
  endpoint?: string;
  rpc?: CodexRpc;
  proxyRpc?(resolved: ResolvedProvider): Promise<CodexRpc> | CodexRpc;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  /** Optional route resolver for protocol-compatible adapters with custom native provider semantics. */
  resolveRoute?(
    rpc: CodexRpc,
    thread: CodexThreadHeader,
    options: NativeContextOptions,
  ): Promise<NativeRoute> | NativeRoute;
  /** Maximum time to wait for the filesystem disk walk during reconcile before falling back to state-DB (default 8000ms). Set 0 to skip disk walks. */
  diskReconcileBudgetMs?: number;
  /** Cooldown before retrying a slow filesystem disk walk during reconcile (default 600000ms). */
  diskReconcileCooldownMs?: number;
  /**
   * Reconcile disk scan strategy: `'local'` uses the incremental directory/file LRU index
   * under `home/sessions`, while `'rpc'` delegates to `thread/list` without `useStateDbOnly`.
   * Defaults to `'local'` for real adapters and `'rpc'` when a custom test `rpc` is injected.
   */
  reconcileMode?: 'local' | 'rpc';
  /** Cooldown before probing whether `app-server-control.sock` has recovered while on fallback `stdio://` (default 5000ms). */
  controlSocketProbeCooldownMs?: number;
  /** Interval for polling whether retired proxy app-servers have drained to idle before closing (default 1000ms). */
  proxyDrainIntervalMs?: number;
  /** Idle delay before unsubscribing an idle managed Codex thread to release its MCP subprocesses (default 240000ms). Set <= 0 to disable. */
  idleThreadUnsubscribeMs?: number;
  /** Minimum interval in ms between repeated transient retry session hints for the same thread (default 2000ms). */
  transientNoticeThrottleMs?: number;
}

export function createCodexAdapter(options: CodexOptions = {}): Adapter {
  const mcp = options.mcp;
  const providers = options.providers;
  const modelCache = createCodexModelCache();
  const config = {
    home: resolve(options.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')),
    endpoint: options.endpoint ?? process.env.PIER_CODEX_ENDPOINT,
    executable: options.executable ?? 'codex',
    experimentalApi: true,
  };
  const rolloutIndex = new RolloutReconcileIndex(config.home);
  const transientNotices = createTransientNoticeStore({
    throttleMs: options.transientNoticeThrottleMs,
  });
  const activity = new ActivityReader(config.home, rolloutIndex, transientNotices);
  const legacy = new LegacyHistory(config.home);
  const reconcileMode = options.reconcileMode ?? (options.rpc ? 'rpc' : 'local');
  const rememberedPermissions = new LRUCache<string, string>({ max: 512 });
  const rememberedServiceTiers = new LRUCache<string, PendingServiceTierRecord>({ max: 512 });
  const queuedAnswers = new LRUCache<string, Set<string>>({ max: 512 });
  const mediaReads = new Map<string, Promise<FullThread>>();
  const activeTurnTracker = createActiveTurnTracker();

  const rememberThreadServiceTier = (
    nativeId: string,
    requested: string | undefined,
    responseTier: string | null | undefined,
    rolloutRevision?: string,
  ) => {
    const effective = requested ?? normalizeCodexServiceTierId(responseTier);
    if (effective) rememberedServiceTiers.set(nativeId, { tier: effective, rolloutRevision });
    else if (responseTier === null) rememberedServiceTiers.delete(nativeId);
  };

  let attachQuotaRpc: ((rpc: CodexRpc) => void) | undefined;
  const lifecycle = createCodexRpcLifecycle({
    config,
    injectedRpc: options.rpc,
    proxyRpc: options.proxyRpc,
    providers,
    resolveRoute: options.resolveRoute,
    diskReconcileBudgetMs: options.diskReconcileBudgetMs,
    diskReconcileCooldownMs: options.diskReconcileCooldownMs,
    controlSocketProbeCooldownMs: options.controlSocketProbeCooldownMs,
    proxyDrainIntervalMs: options.proxyDrainIntervalMs,
    idleThreadUnsubscribeMs: options.idleThreadUnsubscribeMs,
    activeTurnTracker,
    transientNotices,
    hasActiveMediaRead: (threadId) => mediaReads.has(threadId),
    onTurnEndedForAnswers: (turnId) => queuedAnswers.delete(turnId),
    onNativeRpcReady: (rpc) => attachQuotaRpc?.(rpc),
  });

  const quota = createCodexQuota(lifecycle.open, options.quotaScope, {
    peekScope: options.peekQuotaScope,
  });
  attachQuotaRpc = quota.attach;

  const projection = createCodexSessionProjection({
    config,
    injectedRpc: options.rpc,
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
  });

  const createFork = createCodexSessionCreateFork({
    home: config.home,
    lifecycle,
    legacy,
    modelCache,
    mcp,
    providers,
    quotaScope: () => quota.scope(),
    rememberedPermissions,
    rememberThreadServiceTier,
    activeTurnTracker,
  });

  const sessionSend = createCodexSessionSend({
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
  });

  const adapter: Adapter = {
    agent: 'codex',
    async nativeSessionRef(nativeId) {
      return { family: 'codex', storage: await canonicalStoragePath(config.home), nativeId };
    },
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
    readQuotaAttribution: (nativeId) =>
      codexQuotaAttribution(nativeId, providers?.assigned(nativeId), lifecycle.open, () => {
        const launch = providers?.scope?.(nativeId);
        const current = quota.scope();
        return launch &&
          current &&
          launch.quotaScopeId === current.quotaScopeId &&
          launch.accountGeneration === current.accountGeneration
          ? launch
          : undefined;
      }),
    supportsTurnDelivery: true,
    supportsImageInput: true,
    supportedWireApis: ['openai-responses'],
    forkRequiresPrompt: false,
    sessionProvider: (nativeId) => providers?.assigned(nativeId),
    async locate(nativeId) {
      const assigned = providers?.assigned(nativeId);
      const { rpc } = await lifecycle.openForProvider(assigned);
      const { id, cwd } = await readThread(rpc, nativeId, thread, false);
      return { nativeId: id, cwd };
    },
    async permissionModes() {
      return codexPermissionModes;
    },
    async createModels(_cwd?: string, readOptions?: CodexModelReadOptions) {
      return modelCache.readForThread(await lifecycle.open(), undefined, readOptions);
    },
    supportsPierMcp: !!mcp,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    observe: lifecycle.observe,
    ...createFork,
    ...projection.methods,
    ...sessionSend,
    async close() {
      rememberedPermissions.clear();
      rememberedServiceTiers.clear();
      queuedAnswers.clear();
      modelCache.clear();
      quota.close();
      await lifecycle.close();
    },
  };

  const wrap = <Args extends unknown[], Result>(
    fn: ((...args: Args) => Promise<Result>) | undefined,
  ): ((...args: Args) => Promise<Result>) | undefined =>
    fn ? (...args: Args) => lifecycle.withBorrowScope(() => fn(...args)) : undefined;

  return {
    ...adapter,
    readQuota: wrap(adapter.readQuota),
    readQuotaAttribution: wrap(adapter.readQuotaAttribution),
    locate: wrap(adapter.locate),
    setPermissionMode: wrap(adapter.setPermissionMode),
    createModels: wrap(adapter.createModels),
    create: wrap(adapter.create),
    fork: wrap(adapter.fork),
    observe: wrap(adapter.observe),
    lookup: wrap(adapter.lookup)!,
    inspectApprovals: wrap(adapter.inspectApprovals),
    answerQuestion: wrap(adapter.answerQuestion),
    decideApproval: wrap(adapter.decideApproval),
    list: wrap(adapter.list)!,
    read: wrap(adapter.read)!,
    readObserved: wrap(adapter.readObserved),
    readHistory: wrap(adapter.readHistory),
    readToolBody: wrap(adapter.readToolBody),
    interrupt: wrap(adapter.interrupt),
    readImage: wrap(adapter.readImage),
    readHtml: wrap(adapter.readHtml),
    replyModels: wrap(adapter.replyModels),
    send: wrap(adapter.send)!,
  };
}

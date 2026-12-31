import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { existsSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import {
  nativeProviderId,
  PierError,
  type NativeChange,
  type ProviderProfile,
  type ResolvedProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import {
  hasOutstandingApprovals,
  hasOutstandingApprovalsForThread,
  observeApprovals,
} from './approvals.ts';
import { resolveCodexNativeRoute } from './escape-state.ts';
import { createLivePlanStore, type LivePlanStore } from './live-plans.ts';
import type { NativeContextOptions, NativeRoute } from './native-context.ts';
import { changes } from './notifications.ts';
import { thread, type Thread as CodexThreadHeader } from './protocol.ts';
import { createCodexProxyPool, type CodexProxyPool, type ProxyPoolEntry } from './proxy-pool.ts';
import { hasOutstandingInputs, hasOutstandingInputsForThread, observeInputs } from './questions.ts';
import { createPeerObserver, createReconcileDiskWalker } from './rpc-observation.ts';
import { IDLE_THREAD_STATUSES, pageAll, readThread, type ThreadHeader } from './thread-history.ts';
import { createThreadIdleReaper, type ThreadIdleReaper } from './thread-idle-reaper.ts';
import { connectCodex, controlSocketEndpoint, type CodexRpc } from './transport.ts';
import type { ActiveTurnTracker } from './turn-control.ts';

const DEFAULT_DISK_RECONCILE_BUDGET_MS = 8_000;
const DEFAULT_DISK_RECONCILE_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_CONTROL_SOCKET_PROBE_COOLDOWN_MS = 5_000;

export interface OpenedProviderTarget {
  rpc: CodexRpc;
  providerId: string;
  isProxy: boolean;
  profile?: ProviderProfile;
  proxyEntry?: ProxyPoolEntry;
  contextWindows?: ReadonlyMap<string, number>;
  contextWindowPolluted?: boolean;
}

export interface RpcLifecycleOptions {
  config: {
    home: string;
    endpoint?: string;
    executable: string;
    experimentalApi: boolean;
  };
  injectedRpc?: CodexRpc;
  proxyRpc?: (resolved: ResolvedProvider) => Promise<CodexRpc> | CodexRpc;
  providers?: SessionProviderResolver;
  resolveRoute?: (
    rpc: CodexRpc,
    threadHeader: CodexThreadHeader,
    options: NativeContextOptions,
  ) => Promise<NativeRoute> | NativeRoute;
  diskReconcileBudgetMs?: number;
  diskReconcileCooldownMs?: number;
  controlSocketProbeCooldownMs?: number;
  proxyDrainIntervalMs?: number;
  idleThreadUnsubscribeMs?: number;
  activeTurnTracker: ActiveTurnTracker;
  hasActiveMediaRead: (threadId: string) => boolean;
  onTurnEndedForAnswers: (turnId: string) => void;
  onNativeRpcReady?: (rpc: CodexRpc) => void;
}

export interface CodexRpcLifecycle {
  readonly canonicalHome: string;
  readonly diskReconcileBudgetMs: number;
  readonly proxyPool: CodexProxyPool;
  readonly threadIdleReaper: ThreadIdleReaper;
  readonly livePlans: LivePlanStore;
  readonly controlSubscriptions: Set<string>;
  getObservedRpc(): CodexRpc | undefined;
  getActiveConnection(): Promise<CodexRpc> | undefined;
  waitForReattach(): Promise<void>;
  borrowRpc(rpc: CodexRpc): void;
  withBorrowScope<T>(fn: () => Promise<T>, isolate?: boolean): Promise<T>;
  open(): Promise<CodexRpc>;
  openForProvider(providerId?: string, requestedModel?: string): Promise<OpenedProviderTarget>;
  readRpcFor(nativeId: string): Promise<CodexRpc>;
  resolveDeliveryRpc(nativeId: string, assigned: string): Promise<CodexRpc>;
  nativeRoute(rpc: CodexRpc, t: ThreadHeader): Promise<NativeRoute>;
  requireContext(rpc: CodexRpc, t: ThreadHeader): Promise<void>;
  publish(hint: NativeChange): void;
  observe(listener: (hint: NativeChange) => void): Promise<() => void>;
  observeLoaded(control: CodexRpc, metadata: ThreadHeader): void;
  readReconcileDiskThreads(
    rpc: CodexRpc,
    baseListParams: Record<string, unknown>,
  ): Promise<{ threads: ThreadHeader[]; partial: boolean }>;
  close(): Promise<void>;
}

export function createCodexRpcLifecycle(options: RpcLifecycleOptions): CodexRpcLifecycle {
  const { config, providers, activeTurnTracker } = options;
  const canonicalHome = existsSync(config.home) ? realpathSync(config.home) : config.home;
  const diskReconcileBudgetMs = options.diskReconcileBudgetMs ?? DEFAULT_DISK_RECONCILE_BUDGET_MS;
  const diskReconcileCooldownMs = Math.max(
    0,
    options.diskReconcileCooldownMs ?? DEFAULT_DISK_RECONCILE_COOLDOWN_MS,
  );
  const controlSocketProbeCooldownMs = Math.max(
    0,
    options.controlSocketProbeCooldownMs ?? DEFAULT_CONTROL_SOCKET_PROBE_COOLDOWN_MS,
  );

  const listeners = new Set<(hint: NativeChange) => void>();
  let adapterClosed = false;
  let nextControlSocketProbeAt = 0;
  let reattach: Promise<void> | undefined;

  type BorrowScope = { rpcs: Set<CodexRpc>; released: boolean };
  const operationBorrows = new AsyncLocalStorage<BorrowScope>();
  const activeBorrows = new WeakMap<CodexRpc, number>();
  const closingFallbacks = new Set<Promise<void>>();

  let connection: Promise<CodexRpc> | undefined;
  let observedRpc: CodexRpc | undefined;
  let stopObserving: (() => void) | undefined;
  const controlSubscriptions = new Set<string>();

  function hasActiveBorrows(rpc: CodexRpc): boolean {
    return (activeBorrows.get(rpc) ?? 0) > 0;
  }

  const diskWalker = createReconcileDiskWalker({
    budgetMs: diskReconcileBudgetMs,
    cooldownMs: diskReconcileCooldownMs,
    isClosed: () => adapterClosed,
  });

  const threadIdleReaper = createThreadIdleReaper({
    idleMs: options.idleThreadUnsubscribeMs,
    isLocallySafeToUnsubscribe(threadId, rpc) {
      return (
        !adapterClosed &&
        !hasActiveBorrows(rpc) &&
        !hasOutstandingApprovalsForThread(rpc, threadId) &&
        !hasOutstandingInputsForThread(rpc, threadId) &&
        !peerObserver.joined.has(threadId) &&
        !options.hasActiveMediaRead(threadId)
      );
    },
    async checkBeforeUnsubscribe(threadId, rpc) {
      try {
        const header = await readThread(rpc, threadId, thread, false);
        if (header.status.type === 'notLoaded') return 'already-unloaded';
        if (
          !IDLE_THREAD_STATUSES.has(header.status.type) ||
          (header.status.activeFlags?.length ?? 0) > 0
        ) {
          return 'defer';
        }
        return 'unsubscribe';
      } catch (error) {
        if (error instanceof PierError && error.code === 'session_not_found') {
          return 'already-unloaded';
        }
        throw error;
      }
    },
    onUnsubscribed(threadId, rpc) {
      controlSubscriptions.delete(threadId);
      peerObserver.joined.delete(threadId);
      activeTurnTracker.invalidateThreadAll(threadId);
      proxyPool.forgetThread(threadId, rpc);
    },
  });

  const livePlans = createLivePlanStore(threadIdleReaper);

  function borrowRpc(rpc: CodexRpc): void {
    const scope = operationBorrows.getStore();
    if (!scope || scope.released || scope.rpcs.has(rpc)) return;
    scope.rpcs.add(rpc);
    activeBorrows.set(rpc, (activeBorrows.get(rpc) ?? 0) + 1);
    threadIdleReaper.bumpRpcGeneration(rpc);
  }

  function withBorrowScope<T>(fn: () => Promise<T>, isolate = false): Promise<T> {
    const current = operationBorrows.getStore();
    if (!isolate && current && !current.released) return fn();
    const scope: BorrowScope = { rpcs: new Set<CodexRpc>(), released: false };
    return operationBorrows.run(scope, async () => {
      try {
        return await fn();
      } finally {
        scope.released = true;
        for (const rpc of scope.rpcs) {
          const next = (activeBorrows.get(rpc) ?? 1) - 1;
          if (next <= 0) activeBorrows.delete(rpc);
          else activeBorrows.set(rpc, next);
        }
        scope.rpcs.clear();
      }
    });
  }

  function publish(hint: NativeChange): void {
    const event = hint.transition;
    if (event?.type.startsWith('turn.') && event.type !== 'turn.started') {
      options.onTurnEndedForAnswers(event.turnId);
      threadIdleReaper.markIdle(hint.nativeId);
      activeTurnTracker.invalidateThreadAll(hint.nativeId);
    }
    for (const listener of listeners) listener(hint);
  }

  function reportLifecycleDiagnostic(stage: string, error: unknown): void {
    channel('ai-pier.codex.observation').publish({
      stage,
      code: error instanceof PierError ? error.code : 'codex_lifecycle_error',
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }

  async function isFallbackRpcIdle(rpc: CodexRpc): Promise<boolean> {
    if (
      hasActiveBorrows(rpc) ||
      (rpc.pendingRequestCount?.() ?? 0) > 0 ||
      hasOutstandingApprovals(rpc) ||
      hasOutstandingInputs(rpc)
    ) {
      return false;
    }
    try {
      const loaded = await pageAll(rpc, 'thread/loaded/list', {}, z.string());
      for (const threadId of loaded) {
        const header = await readThread(rpc, threadId, thread, false);
        if (
          !IDLE_THREAD_STATUSES.has(header.status.type) ||
          (header.status.activeFlags?.length ?? 0) > 0
        ) {
          return false;
        }
      }
    } catch (error) {
      reportLifecycleDiagnostic('fallback-idle-check', error);
      return false;
    }
    return (
      !hasActiveBorrows(rpc) &&
      (rpc.pendingRequestCount?.() ?? 0) === 0 &&
      !hasOutstandingApprovals(rpc) &&
      !hasOutstandingInputs(rpc)
    );
  }

  async function tryReattachControlSocket(oldConn: Promise<CodexRpc>, oldRpc: CodexRpc) {
    let swapped = false;
    try {
      let recoveredEndpoint: string | undefined;
      try {
        recoveredEndpoint = await controlSocketEndpoint(config.home);
      } catch (error) {
        reportLifecycleDiagnostic('control-socket-probe', error);
        return;
      }
      if (!recoveredEndpoint || adapterClosed || connection !== oldConn) return;
      if (!(await isFallbackRpcIdle(oldRpc))) return;
      if (adapterClosed || connection !== oldConn) return;
      const countBeforeConnect = oldRpc.requestCount?.();
      let disconnectedBeforeSwap = false;
      let nextConn: Promise<CodexRpc> | undefined;
      let nextRpc: CodexRpc;
      try {
        nextRpc = await connectCodex({ ...config, endpoint: recoveredEndpoint }, () => {
          disconnectedBeforeSwap = true;
          if (nextConn && connection === nextConn) connection = undefined;
        });
      } catch (error) {
        reportLifecycleDiagnostic('control-socket-reattach', error);
        return;
      }
      if (
        disconnectedBeforeSwap ||
        adapterClosed ||
        connection !== oldConn ||
        hasActiveBorrows(oldRpc) ||
        (oldRpc.pendingRequestCount?.() ?? 0) > 0 ||
        oldRpc.requestCount?.() !== countBeforeConnect ||
        hasOutstandingApprovals(oldRpc) ||
        hasOutstandingInputs(oldRpc)
      ) {
        await nextRpc.close?.().catch((error) => {
          reportLifecycleDiagnostic('control-socket-discard-close', error);
        });
        return;
      }
      swapped = true;
      threadIdleReaper.forgetRpc(oldRpc);
      activeTurnTracker.forgetRpc(oldRpc);
      nextConn = Promise.resolve(nextRpc);
      connection = nextConn;
      const closing = Promise.resolve()
        .then(() => oldRpc.close?.())
        .catch((error) => {
          reportLifecycleDiagnostic('fallback-close', error);
        })
        .finally(() => {
          closingFallbacks.delete(closing);
        });
      closingFallbacks.add(closing);
    } finally {
      if (!swapped) {
        nextControlSocketProbeAt = Date.now() + controlSocketProbeCooldownMs;
      }
    }
  }

  async function open(): Promise<CodexRpc> {
    let probed = false;
    while (true) {
      if (adapterClosed) {
        throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
      }
      if (reattach) {
        await reattach;
        continue;
      }
      if (!connection) {
        let next: Promise<CodexRpc> | undefined;
        next = (
          options.injectedRpc
            ? Promise.resolve(options.injectedRpc)
            : connectCodex(config, () => {
                if (connection === next) connection = undefined;
              }).then((connected) => {
                if (connected.fallbackStdio) {
                  nextControlSocketProbeAt = Date.now() + controlSocketProbeCooldownMs;
                }
                return connected;
              })
        ).catch((error) => {
          if (connection === next) connection = undefined;
          throw error;
        });
        connection = next;
      }
      const currentConn = connection;
      const rpc = await currentConn;
      if (adapterClosed) {
        if (!options.injectedRpc) await rpc.close?.().catch(() => undefined);
        throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
      }
      if (reattach || connection !== currentConn) {
        continue;
      }
      if (
        !options.injectedRpc &&
        rpc.fallbackStdio &&
        !probed &&
        !hasActiveBorrows(rpc) &&
        Date.now() >= nextControlSocketProbeAt
      ) {
        probed = true;
        const probe = tryReattachControlSocket(currentConn, rpc).finally(() => {
          if (reattach === probe) reattach = undefined;
        });
        reattach = probe;
        await probe;
        continue;
      }
      borrowRpc(rpc);
      observeInputs(rpc);
      observeApprovals(rpc);
      options.onNativeRpcReady?.(rpc);
      if (listeners.size && observedRpc !== rpc) {
        stopObserving?.();
        observedRpc = rpc;
        controlSubscriptions.clear();
        void peerObserver.close();
        const unbindTracker = activeTurnTracker.bindExternalObserver(rpc);
        const stopChanges = changes(rpc, publish, {
          ...livePlans.callbacks,
          onRawFrame: (frame) => activeTurnTracker.handleFrame(rpc, frame),
        });
        stopObserving = () => {
          stopChanges();
          unbindTracker();
        };
      }
      return rpc;
    }
  }

  const proxyPool = createCodexProxyPool({
    home: config.home,
    executable: config.executable,
    experimentalApi: config.experimentalApi,
    providers,
    injectedRpc: options.injectedRpc,
    proxyRpc: options.proxyRpc,
    isRpcIdle: isFallbackRpcIdle,
    onConnected(rpc) {
      observeInputs(rpc);
      observeApprovals(rpc);
    },
    hasListeners: () => listeners.size > 0,
    attachObserver: (rpc) => {
      const unbindTracker = activeTurnTracker.bindExternalObserver(rpc);
      const stopChanges = changes(rpc, publish, {
        ...livePlans.callbacks,
        onRawFrame: (frame) => activeTurnTracker.handleFrame(rpc, frame),
      });
      return () => {
        stopChanges();
        unbindTracker();
      };
    },
    drainCheckIntervalMs: options.proxyDrainIntervalMs,
  });

  function nativeRoute(rpc: CodexRpc, t: ThreadHeader): Promise<NativeRoute> {
    const assigned = providers?.assigned(t.id);
    const pooled = assigned
      ? (proxyPool.entryForRpc(assigned, rpc) ?? proxyPool.entryForThread(t.id, assigned))
      : undefined;
    return resolveCodexNativeRoute(rpc, t, {
      canonicalHome,
      providers,
      pooledRpc: pooled?.rpc,
      resolveRoute: options.resolveRoute,
    });
  }

  async function requireContext(rpc: CodexRpc, t: ThreadHeader): Promise<void> {
    const route = await nativeRoute(rpc, t);
    if (route.mode === 'read-only') throw new PierError(route.reasonCode, route.reason, 409);
  }

  const peerObserver = createPeerObserver({
    isClosed: () => adapterClosed,
    getObservedRpc: () => observedRpc,
    controlSubscriptions,
    requireContext,
    publish,
    livePlans,
  });

  async function openForProvider(
    providerId?: string,
    requestedModel?: string,
  ): Promise<OpenedProviderTarget> {
    if (adapterClosed) {
      throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
    }
    const requested = providerId ?? nativeProviderId;
    if (requested === nativeProviderId) {
      return { rpc: await open(), providerId: nativeProviderId, isProxy: false };
    }
    const opened = await proxyPool.open(requested, requestedModel);
    if (!opened) {
      return { rpc: await open(), providerId: nativeProviderId, isProxy: false };
    }
    borrowRpc(opened.rpc);
    return {
      rpc: opened.rpc,
      providerId: opened.providerId,
      isProxy: true,
      profile: opened.profile,
      proxyEntry: opened.entry,
      contextWindows: opened.contextWindows,
      contextWindowPolluted: opened.contextWindowPolluted,
    };
  }

  async function readRpcFor(nativeId: string): Promise<CodexRpc> {
    const assigned = providers?.assigned(nativeId);
    if (assigned && assigned !== nativeProviderId) {
      const pooled = proxyPool.entryForThread(nativeId, assigned);
      if (pooled) {
        try {
          const rpc = await pooled.rpc;
          borrowRpc(rpc);
          return rpc;
        } catch {
          /* Fall back to native read if pooled proxy restarted. */
        }
      }
    }
    return open();
  }

  async function resolveDeliveryRpc(nativeId: string, assigned: string): Promise<CodexRpc> {
    if (assigned !== nativeProviderId) {
      const pooled = proxyPool.entryForThread(nativeId, assigned);
      if (!pooled || pooled.closing) {
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      }
      let rpc: CodexRpc;
      try {
        rpc = await pooled.rpc;
      } catch {
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      }
      borrowRpc(rpc);
      return rpc;
    }
    return open();
  }

  async function observe(listener: (hint: NativeChange) => void): Promise<() => void> {
    listeners.add(listener);
    proxyPool.attachObservers();
    try {
      await open();
    } catch (error) {
      channel('ai-pier.codex.observation').publish({
        stage: 'connect',
        code: error instanceof PierError ? error.code : 'codex_unavailable',
      });
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        stopObserving?.();
        stopObserving = undefined;
        observedRpc = undefined;
        proxyPool.detachObservers();
        void peerObserver.close();
      }
    };
  }

  async function close(): Promise<void> {
    adapterClosed = true;
    threadIdleReaper.clear();
    activeTurnTracker.clear();
    diskWalker.reset();
    nextControlSocketProbeAt = 0;
    stopObserving?.();
    listeners.clear();
    livePlans.clear();
    await peerObserver.close();
    await proxyPool.close();
    const active = connection;
    connection = undefined;
    const rpc =
      options.injectedRpc ??
      (active
        ? await active.catch((error) => {
            reportLifecycleDiagnostic('close-await-connection', error);
            return undefined;
          })
        : undefined);
    await Promise.all([
      Promise.resolve()
        .then(() => rpc?.close?.())
        .catch((error) => {
          reportLifecycleDiagnostic('close-rpc', error);
        }),
      reattach?.catch((error) => {
        reportLifecycleDiagnostic('close-await-reattach', error);
      }),
      ...closingFallbacks,
    ]);
  }

  return {
    canonicalHome,
    diskReconcileBudgetMs,
    proxyPool,
    threadIdleReaper,
    livePlans,
    controlSubscriptions,
    getObservedRpc: () => observedRpc,
    getActiveConnection: () => connection,
    waitForReattach: async () => {
      while (reattach) await reattach;
    },
    borrowRpc,
    withBorrowScope,
    open,
    openForProvider,
    readRpcFor,
    resolveDeliveryRpc,
    nativeRoute,
    requireContext,
    publish,
    observe,
    observeLoaded: peerObserver.observeLoaded,
    readReconcileDiskThreads: diskWalker.read,
    close,
  };
}

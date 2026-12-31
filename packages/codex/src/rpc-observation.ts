import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { PierError, type NativeChange } from '@ai-pier/core';
import type { LivePlanStore } from './live-plans.ts';
import { changes, type ChangesCallbacks } from './notifications.ts';
import { decode, thread } from './protocol.ts';
import { owned, pageAll, type ThreadHeader } from './thread-history.ts';
import type { TransientNoticeStore } from './transient-notices.ts';
import type { CodexRpc } from './transport.ts';
import type { ActiveTurnTracker } from './turn-control.ts';

export function buildCodexObserverCallbacks(options: {
  livePlans: LivePlanStore;
  transientNotices: TransientNoticeStore;
  activeTurnTracker?: ActiveTurnTracker;
  rpc?: CodexRpc;
}): ChangesCallbacks {
  const transientObserver = options.transientNotices.createObserver();
  const { rpc, activeTurnTracker } = options;
  return {
    ...options.livePlans.callbacks,
    ...(rpc && activeTurnTracker
      ? { onRawFrame: (frame) => activeTurnTracker.handleFrame(rpc, frame) }
      : {}),
    onTransientFrame: transientObserver.handleFrame,
    onDisconnected: transientObserver.handleDisconnected,
    onStopped: transientObserver.handleStopped,
  };
}

export function attachCodexRpcObserver(options: {
  rpc: CodexRpc;
  publish: (hint: NativeChange) => void;
  livePlans: LivePlanStore;
  transientNotices: TransientNoticeStore;
  activeTurnTracker: ActiveTurnTracker;
}): () => void {
  const unbindTracker = options.activeTurnTracker.bindExternalObserver(options.rpc);
  const stopChanges = changes(options.rpc, options.publish, buildCodexObserverCallbacks(options));
  return () => {
    stopChanges();
    unbindTracker();
  };
}

export interface ReconcileDiskWalker {
  read(
    rpc: CodexRpc,
    baseListParams: Record<string, unknown>,
  ): Promise<{ threads: ThreadHeader[]; partial: boolean }>;
  reset(): void;
}

export function createReconcileDiskWalker(options: {
  budgetMs: number;
  cooldownMs: number;
  isClosed: () => boolean;
}): ReconcileDiskWalker {
  let cooldownUntil = 0;
  let inFlight: { rpc: CodexRpc; promise: Promise<ThreadHeader[]>; abandoned: boolean } | undefined;

  return {
    async read(rpc, baseListParams) {
      if (options.budgetMs <= 0) return { threads: [], partial: true };
      if (Date.now() < cooldownUntil) return { threads: [], partial: true };

      let entry = inFlight?.rpc === rpc ? inFlight : undefined;
      if (entry?.abandoned) return { threads: [], partial: true };
      if (!entry) {
        const created: { rpc: CodexRpc; promise: Promise<ThreadHeader[]>; abandoned: boolean } = {
          rpc,
          abandoned: false,
          promise: Promise.resolve([]),
        };
        const pending = pageAll(
          rpc,
          'thread/list',
          baseListParams,
          thread,
          100,
          () => created.abandoned || options.isClosed(),
        );
        created.promise = pending;
        inFlight = created;
        void pending.then(
          () => {
            if (inFlight === created) inFlight = undefined;
          },
          () => {
            if (inFlight === created) inFlight = undefined;
          },
        );
        entry = created;
      }

      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<undefined>((resolvePromise) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolvePromise(undefined);
        }, options.budgetMs);
        timer.unref?.();
      });
      try {
        const diskThreads = await Promise.race([entry.promise, budget]);
        if (!timedOut && diskThreads && !entry.abandoned) {
          return { threads: diskThreads, partial: false };
        }
      } finally {
        clearTimeout(timer);
      }
      entry.abandoned = true;
      cooldownUntil = Date.now() + options.cooldownMs;
      return { threads: [], partial: true };
    },
    reset() {
      inFlight = undefined;
      cooldownUntil = 0;
    },
  };
}

export interface PeerObserver {
  readonly joined: Map<string, symbol>;
  observeLoaded(control: CodexRpc, metadata: ThreadHeader): void;
  close(): Promise<void> | undefined;
}

export function createPeerObserver(options: {
  isClosed: () => boolean;
  getObservedRpc: () => CodexRpc | undefined;
  controlSubscriptions: Set<string>;
  requireContext: (rpc: CodexRpc, t: ThreadHeader) => Promise<void>;
  publish: (hint: NativeChange) => void;
  createCallbacks: () => ChangesCallbacks;
}): PeerObserver {
  const joined = new Map<string, symbol>();
  let peer: Promise<CodexRpc> | undefined;
  let stopPeer: (() => void) | undefined;

  function close(): Promise<void> | undefined {
    const active = peer;
    peer = undefined;
    stopPeer?.();
    stopPeer = undefined;
    joined.clear();
    return active
      ?.then((link) => link.close?.())
      .catch((error) => {
        channel('ai-pier.codex.observation').publish({
          stage: 'peer-observer-close',
          code: error instanceof PierError ? error.code : 'codex_lifecycle_error',
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
  }

  function observeLoaded(control: CodexRpc, metadata: ThreadHeader): void {
    if (options.isClosed() || options.getObservedRpc() !== control || !control.openObserver) return;
    if (metadata.status.type === 'notLoaded') {
      joined.delete(metadata.id);
      options.controlSubscriptions.delete(metadata.id);
    }
    if (
      metadata.status.type !== 'active' ||
      joined.has(metadata.id) ||
      options.controlSubscriptions.has(metadata.id)
    )
      return;
    const { id, cwd } = metadata;
    const join = Symbol();
    joined.set(id, join);
    void (async () => {
      await options.requireContext(control, metadata);
      if (options.isClosed()) return;
      if (!peer) {
        const opening = control.openObserver!(() => {
          if (peer !== opening) return;
          stopPeer?.();
          stopPeer = undefined;
          peer = undefined;
          joined.clear();
        }).then((link) => {
          if (peer === opening)
            stopPeer = changes(link, options.publish, options.createCallbacks());
          return link;
        });
        peer = opening;
      }
      const current = peer;
      const rpc = await current;
      const loaded = await owned(rpc, id);
      if (peer !== current || joined.get(id) !== join || !loaded) return;
      const { thread: joinedThread } = decode(
        z.object({ thread }),
        await rpc.request('thread/resume', { threadId: id, excludeTurns: true }),
        'thread/resume',
      );
      if (
        joinedThread.id !== id ||
        joinedThread.cwd !== cwd ||
        joinedThread.status.type !== 'active'
      ) {
        await rpc.request('thread/unsubscribe', { threadId: joinedThread.id });
        if (joined.get(id) === join) joined.delete(id);
        if (joinedThread.id === id && joinedThread.cwd === cwd) return;
        throw new PierError('codex_identity', '观察端返回了其他会话。', 502);
      }
    })().catch((error) => {
      if (joined.get(id) === join) joined.delete(id);
      channel('ai-pier.codex.observation').publish({
        stage: 'join-loaded',
        threadId: id,
        code: error instanceof PierError ? error.code : 'codex_unavailable',
      });
    });
  }

  return { joined, observeLoaded, close };
}

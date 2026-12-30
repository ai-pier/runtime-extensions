import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { nativeProviderId, type SessionProviderResolver } from '@ai-pier/core';
import { APPROVAL_METHODS } from './approval-cards.ts';
import { hasOutstandingApprovalsForThread } from './approvals.ts';
import { acceptsDirectInput, resolveInterruptibleTurn, type ReplyRoute } from './escape-state.ts';
import type { FullThread } from './protocol.ts';
import type { CodexProxyPool } from './proxy-pool.ts';
import { owned, type ThreadHeader } from './thread-history.ts';
import type { CodexRpc } from './transport.ts';

export interface ActiveTurnFact {
  readonly threadId: string;
  readonly providerId: string;
  readonly turnId: string;
  readonly threadHeader: ThreadHeader;
  readonly activeFlags?: readonly string[];
  readonly owned: boolean;
  readonly confirmedAt: number;
}

export interface ActiveTurnTracker {
  attachRpc(rpc: CodexRpc): void;
  bindExternalObserver(rpc: CodexRpc): () => void;
  handleFrame(rpc: CodexRpc, frame: unknown): void;
  recordConfirmed(
    rpc: CodexRpc,
    providerId: string,
    threadHeader: ThreadHeader,
    turnId: string,
  ): void;
  lookupConfirmed(
    rpc: CodexRpc,
    threadId: string,
    providerId: string,
    expectedTurnId: string,
  ): ActiveTurnFact | undefined;
  invalidateThread(rpc: CodexRpc, threadId: string): void;
  invalidateThreadAll(threadId: string): void;
  forgetRpc(rpc: CodexRpc): void;
  clear(): void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function extractFrameThreadId(params: Record<string, unknown>): string | undefined {
  if (typeof params.threadId === 'string' && params.threadId.length > 0) return params.threadId;
  const threadObj = asRecord(params.thread);
  if (typeof threadObj?.id === 'string' && threadObj.id.length > 0) return threadObj.id;
  return undefined;
}

function extractStartedTurnId(params: Record<string, unknown>): string | undefined {
  const turnObj = asRecord(params.turn);
  if (typeof turnObj?.id === 'string' && turnObj.id.trim().length > 0) return turnObj.id;
  return undefined;
}

function sameFlags(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createActiveTurnTracker(): ActiveTurnTracker {
  let factsByRpc = new WeakMap<CodexRpc, Map<string, ActiveTurnFact>>();
  const attached = new Map<CodexRpc, () => void>();
  const externalObservers = new Map<CodexRpc, number>();

  function isObserved(rpc: CodexRpc): boolean {
    return attached.has(rpc) || (externalObservers.get(rpc) ?? 0) > 0;
  }

  function getOrCreateMap(rpc: CodexRpc): Map<string, ActiveTurnFact> {
    let map = factsByRpc.get(rpc);
    if (!map) {
      map = new Map<string, ActiveTurnFact>();
      factsByRpc.set(rpc, map);
    }
    return map;
  }

  function detachRpcIfEmpty(rpc: CodexRpc): void {
    const map = factsByRpc.get(rpc);
    if (map && map.size > 0) return;
    const unsubscribe = attached.get(rpc);
    if (unsubscribe) {
      unsubscribe();
      attached.delete(rpc);
    }
    factsByRpc.delete(rpc);
  }

  function handleFrame(rpc: CodexRpc, frame: unknown): void {
    const map = factsByRpc.get(rpc);
    if (frame === null) {
      map?.clear();
      detachRpcIfEmpty(rpc);
      return;
    }
    if (!map || map.size === 0) return;
    const rec = asRecord(frame);
    if (!rec || typeof rec.method !== 'string') return;
    const method = rec.method;
    const params = asRecord(rec.params);
    if (!params) return;
    const threadId = extractFrameThreadId(params);
    if (!threadId) return;
    const existing = map.get(threadId);
    if (!existing) return;

    if (
      method === 'thread/closed' ||
      method === 'thread/reverted' ||
      method === 'thread/unloaded' ||
      APPROVAL_METHODS.has(method) ||
      method === 'item/tool/requestUserInput' ||
      method === 'serverRequest/resolved'
    ) {
      map.delete(threadId);
      detachRpcIfEmpty(rpc);
      return;
    }

    const end = codexTurnEnd(method, params);
    if (end) {
      if (!end.turnId || end.turnId === existing.turnId) {
        map.delete(threadId);
        detachRpcIfEmpty(rpc);
      }
      return;
    }

    if (method === 'turn/started') {
      const nextTurnId = extractStartedTurnId(params);
      if (!nextTurnId) {
        map.delete(threadId);
        detachRpcIfEmpty(rpc);
        return;
      }
      if (nextTurnId !== existing.turnId) {
        if (hasOutstandingApprovalsForThread(rpc, threadId)) {
          map.delete(threadId);
          detachRpcIfEmpty(rpc);
          return;
        }
        map.set(threadId, {
          ...existing,
          turnId: nextTurnId,
          activeFlags: undefined,
          confirmedAt: Date.now(),
        });
      }
      return;
    }

    if (method === 'thread/status/changed') {
      const statusObj = asRecord(params.status);
      const statusType = typeof statusObj?.type === 'string' ? statusObj.type : undefined;
      const flags = Array.isArray(statusObj?.activeFlags)
        ? statusObj.activeFlags.filter((flag): flag is string => typeof flag === 'string')
        : undefined;
      if (
        statusType !== 'active' ||
        flags?.includes('waitingOnApproval') ||
        !sameFlags(flags, existing.activeFlags)
      ) {
        map.delete(threadId);
        detachRpcIfEmpty(rpc);
      }
    }
  }

  function attachRpc(rpc: CodexRpc): void {
    if (!rpc.observe || isObserved(rpc)) return;
    const unsubscribe = rpc.observe((frame) => {
      handleFrame(rpc, frame);
    });
    attached.set(rpc, unsubscribe);
  }

  function bindExternalObserver(rpc: CodexRpc): () => void {
    const existingSelf = attached.get(rpc);
    if (existingSelf) {
      existingSelf();
      attached.delete(rpc);
    }
    externalObservers.set(rpc, (externalObservers.get(rpc) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (externalObservers.get(rpc) ?? 1) - 1;
      if (next <= 0) {
        externalObservers.delete(rpc);
        factsByRpc.delete(rpc);
      } else {
        externalObservers.set(rpc, next);
      }
    };
  }

  function recordConfirmed(
    rpc: CodexRpc,
    providerId: string,
    threadHeader: ThreadHeader,
    turnId: string,
  ): void {
    if (!rpc.observe || !turnId.trim()) return;
    attachRpc(rpc);
    if (!isObserved(rpc)) return;
    const activeFlags = threadHeader.status.activeFlags;
    if (
      !acceptsDirectInput({ ...threadHeader, turns: [] }) ||
      activeFlags?.includes('waitingOnApproval') ||
      hasOutstandingApprovalsForThread(rpc, threadHeader.id)
    ) {
      factsByRpc.get(rpc)?.delete(threadHeader.id);
      return;
    }
    const map = getOrCreateMap(rpc);
    map.set(threadHeader.id, {
      threadId: threadHeader.id,
      providerId,
      turnId,
      threadHeader,
      ...(activeFlags?.length && { activeFlags: [...activeFlags] }),
      owned: true,
      confirmedAt: Date.now(),
    });
  }

  function lookupConfirmed(
    rpc: CodexRpc,
    threadId: string,
    providerId: string,
    expectedTurnId: string,
  ): ActiveTurnFact | undefined {
    if (!isObserved(rpc)) return undefined;
    const map = factsByRpc.get(rpc);
    const fact = map?.get(threadId);
    if (!fact) return undefined;
    if (
      fact.providerId !== providerId ||
      !fact.owned ||
      !acceptsDirectInput({ ...fact.threadHeader, turns: [] }) ||
      fact.activeFlags?.includes('waitingOnApproval') ||
      hasOutstandingApprovalsForThread(rpc, threadId)
    ) {
      map?.delete(threadId);
      return undefined;
    }
    if (fact.turnId !== expectedTurnId) return undefined;
    return fact;
  }

  function invalidateThread(rpc: CodexRpc, threadId: string): void {
    factsByRpc.get(rpc)?.delete(threadId);
    detachRpcIfEmpty(rpc);
  }

  function invalidateThreadAll(threadId: string): void {
    for (const rpc of [...attached.keys(), ...externalObservers.keys()]) {
      factsByRpc.get(rpc)?.delete(threadId);
      detachRpcIfEmpty(rpc);
    }
  }

  function forgetRpc(rpc: CodexRpc): void {
    const unsubscribe = attached.get(rpc);
    if (unsubscribe) {
      unsubscribe();
      attached.delete(rpc);
    }
    externalObservers.delete(rpc);
    factsByRpc.delete(rpc);
  }

  function clear(): void {
    for (const unsubscribe of attached.values()) {
      unsubscribe();
    }
    attached.clear();
    externalObservers.clear();
    factsByRpc = new WeakMap();
  }

  return {
    attachRpc,
    bindExternalObserver,
    handleFrame,
    recordConfirmed,
    lookupConfirmed,
    invalidateThread,
    invalidateThreadAll,
    forgetRpc,
    clear,
  };
}

export async function isCodexActiveOwner(
  rpc: CodexRpc,
  t: FullThread,
  providers: SessionProviderResolver | undefined,
  proxyPool: CodexProxyPool,
): Promise<boolean> {
  const assigned = providers?.assigned(t.id);
  return (
    t.status.type === 'active' &&
    (!assigned || assigned === nativeProviderId || (await proxyPool.ownsRpc(assigned, rpc)))
  );
}

export function resolveCodexInterruptibleTurn(
  rpc: CodexRpc,
  t: FullThread,
  route: ReplyRoute,
  providers: SessionProviderResolver | undefined,
  proxyPool: CodexProxyPool,
): Promise<string | undefined> {
  return resolveInterruptibleTurn(
    rpc,
    t,
    route,
    (currentRpc, currentThread) =>
      isCodexActiveOwner(currentRpc, currentThread, providers, proxyPool),
    owned,
  );
}

export async function resolveCodexDeliveryTurn(
  rpc: CodexRpc,
  t: FullThread,
  route: ReplyRoute,
  providers: SessionProviderResolver | undefined,
  proxyPool: CodexProxyPool,
): Promise<string | undefined> {
  if (!(await isCodexActiveOwner(rpc, t, providers, proxyPool))) return;
  if (route.mode === 'steer') return route.turnId;
  // A pending user-input RPC can coexist with independent messages. Do not loosen
  // the ordinary reply route or authorize a pending approval through this path.
  const flags = t.status.activeFlags;
  if (
    acceptsDirectInput(t) &&
    flags?.length === 1 &&
    flags[0] === 'waitingOnUserInput' &&
    (await owned(rpc, t.id))
  ) {
    return t.turns.findLast((current) => current.status === 'inProgress')?.id;
  }
}

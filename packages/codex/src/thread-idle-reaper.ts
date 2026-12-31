import { channel } from 'node:diagnostics_channel';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { PierError } from '@ai-pier/core';
import { APPROVAL_METHODS } from './approval-cards.ts';
import type { CodexRpc } from './transport.ts';

const lifecycleDiagnostics = channel('ai-pier.codex.lifecycle');

/** Default idle window (4 minutes) before unsubscribing an idle Codex thread. */
export const DEFAULT_IDLE_THREAD_UNSUBSCRIBE_MS = 4 * 60_000;

export type IdleCheckDecision = 'unsubscribe' | 'defer' | 'already-unloaded';

export interface ThreadIdleReaperOptions {
  /** Idle timeout in milliseconds; <= 0 or non-finite disables automatic reaping. */
  idleMs?: number;
  /**
   * Synchronous local guard checked immediately before `checkBeforeUnsubscribe`
   * AND re-checked atomically right after it resolves (before sending
   * `thread/unsubscribe`) to eliminate async TOCTOU races with concurrent
   * borrows, approvals, user-input prompts, or observer joins.
   */
  isLocallySafeToUnsubscribe?: (threadId: string, rpc: CodexRpc) => boolean;
  /** Verify with the remote server whether the thread is safe to unsubscribe. */
  checkBeforeUnsubscribe: (threadId: string, rpc: CodexRpc) => Promise<IdleCheckDecision>;
  /** Called right after a thread is unsubscribed or confirmed unloaded. */
  onUnsubscribed?: (threadId: string, rpc: CodexRpc) => void;
}

interface TrackedThread {
  rpc: CodexRpc;
  active: boolean;
  generation: number;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribing: boolean;
}

export interface ThreadIdleReaper {
  /** Attach a lightweight RPC lifecycle observer so idle reaping works without `adapter.observe()`. */
  attachRpc(rpc: CodexRpc): void;
  /** Track a mounted thread on `rpc`. When `active` is false, starts the idle timer. */
  track(threadId: string, rpc: CodexRpc, options?: { active?: boolean }): void;
  /** Mark a thread as actively executing a turn and cancel any pending idle timer. */
  markActive(threadId: string, rpc?: CodexRpc): void;
  /** Mark a tracked thread as idle and arm the idle unsubscribe timer. */
  markIdle(threadId: string): void;
  /** Invalidate any in-flight unsubscribe check for `threadId`. */
  bumpGeneration(threadId: string): void;
  /** Invalidate any in-flight unsubscribe checks for all tracked threads on `rpc`. */
  bumpRpcGeneration(rpc: CodexRpc): void;
  /** Stop tracking a thread and clear its timer. */
  forget(threadId: string): void;
  /** Stop tracking all threads belonging to a disconnected/closed RPC. */
  forgetRpc(rpc: CodexRpc): void;
  /** Cancel all timers, detach RPC observers, and clear all tracked state. */
  clear(): void;
  /** Number of currently tracked threads (for diagnostics/tests). */
  trackedCount(): number;
  /** Number of currently armed idle timers (for diagnostics/tests). */
  armedTimerCount(): number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractFrameThreadId(params: Record<string, unknown>): string | undefined {
  if (typeof params.threadId === 'string' && params.threadId) return params.threadId;
  if (typeof params.conversationId === 'string' && params.conversationId) {
    return params.conversationId;
  }
  const threadObj = asRecord(params.thread);
  if (typeof threadObj?.id === 'string' && threadObj.id) return threadObj.id;
  return undefined;
}

export function createThreadIdleReaper(options: ThreadIdleReaperOptions): ThreadIdleReaper {
  const rawIdleMs = options.idleMs ?? DEFAULT_IDLE_THREAD_UNSUBSCRIBE_MS;
  const enabled = Number.isFinite(rawIdleMs) && rawIdleMs > 0;
  const idleMs = enabled ? Math.max(1, rawIdleMs) : 0;
  const tracked = new Map<string, TrackedThread>();
  const rpcObservers = new Map<CodexRpc, () => void>();
  let closed = false;

  function ensureRpcAttached(rpc: CodexRpc): void {
    if (!enabled || closed || !rpc.observe || !rpc.respond || rpcObservers.has(rpc)) return;
    const stop = rpc.observe((frame) => handleRpcFrame(rpc, frame));
    rpcObservers.set(rpc, stop);
  }

  function detachRpcIfUnused(rpc: CodexRpc): void {
    if (!rpcObservers.has(rpc)) return;
    for (const entry of tracked.values()) {
      if (entry.rpc === rpc) return;
    }
    const stop = rpcObservers.get(rpc);
    rpcObservers.delete(rpc);
    stop?.();
  }

  function cancelTimer(entry: TrackedThread): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  function armTimer(threadId: string, entry: TrackedThread): void {
    if (!enabled || closed || entry.active || entry.unsubscribing) return;
    if (tracked.get(threadId) !== entry) return;
    cancelTimer(entry);
    const timer = setTimeout(() => {
      entry.timer = undefined;
      void attemptUnsubscribe(threadId, entry);
    }, idleMs);
    timer.unref?.();
    entry.timer = timer;
  }

  function isLocallySafe(threadId: string, rpc: CodexRpc): boolean {
    return options.isLocallySafeToUnsubscribe
      ? options.isLocallySafeToUnsubscribe(threadId, rpc)
      : true;
  }

  async function attemptUnsubscribe(threadId: string, entry: TrackedThread): Promise<void> {
    if (closed || tracked.get(threadId) !== entry || entry.active || entry.unsubscribing) return;
    if (!isLocallySafe(threadId, entry.rpc)) {
      armTimer(threadId, entry);
      return;
    }

    entry.unsubscribing = true;
    const genBeforeCheck = entry.generation;
    let shouldRearm = false;
    try {
      const decision = await options.checkBeforeUnsubscribe(threadId, entry.rpc);
      if (closed || tracked.get(threadId) !== entry) return;
      if (entry.active) return;

      if (decision === 'already-unloaded') {
        if (entry.generation !== genBeforeCheck) {
          shouldRearm = true;
          return;
        }
        tracked.delete(threadId);
        detachRpcIfUnused(entry.rpc);
        options.onUnsubscribed?.(threadId, entry.rpc);
        lifecycleDiagnostics.publish({
          stage: 'idle-unsubscribe',
          threadId,
          status: 'already_unloaded',
        });
        return;
      }

      if (
        decision === 'defer' ||
        entry.generation !== genBeforeCheck ||
        !isLocallySafe(threadId, entry.rpc)
      ) {
        shouldRearm = true;
        return;
      }

      const response = await entry.rpc.request('thread/unsubscribe', { threadId });
      if (closed || tracked.get(threadId) !== entry) return;
      if (entry.active || entry.generation !== genBeforeCheck) {
        // Activity raced with the in-flight unsubscribe; keep tracking so the
        // newer activity's eventual idle state is still reaped cleanly.
        shouldRearm = !entry.active;
        return;
      }
      tracked.delete(threadId);
      detachRpcIfUnused(entry.rpc);
      options.onUnsubscribed?.(threadId, entry.rpc);
      const status =
        response &&
        typeof response === 'object' &&
        'status' in response &&
        typeof response.status === 'string'
          ? response.status
          : 'unsubscribed';
      lifecycleDiagnostics.publish({
        stage: 'idle-unsubscribe',
        threadId,
        status,
      });
    } catch (error) {
      if (closed || tracked.get(threadId) !== entry) return;
      const code =
        error instanceof PierError
          ? error.code
          : error instanceof Error
            ? error.name
            : 'unsubscribe_failed';
      lifecycleDiagnostics.publish({
        stage: 'idle-unsubscribe-failed',
        threadId,
        code,
      });
      // Drop tracking on disconnected transport so we never spin on a dead RPC.
      if (code === 'codex_disconnected') {
        tracked.delete(threadId);
        detachRpcIfUnused(entry.rpc);
        options.onUnsubscribed?.(threadId, entry.rpc);
      } else {
        shouldRearm = true;
      }
    } finally {
      entry.unsubscribing = false;
      if (!closed && tracked.get(threadId) === entry && !entry.active) {
        if (shouldRearm || entry.timer === undefined) {
          armTimer(threadId, entry);
        }
      }
    }
  }

  function handleRpcFrame(rpc: CodexRpc, frame: unknown): void {
    if (closed) return;
    if (frame === null) {
      const removed: string[] = [];
      for (const [threadId, entry] of tracked) {
        if (entry.rpc === rpc) removed.push(threadId);
      }
      reaper.forgetRpc(rpc);
      for (const threadId of removed) {
        options.onUnsubscribed?.(threadId, rpc);
      }
      return;
    }
    const rec = asRecord(frame);
    if (!rec || typeof rec.method !== 'string') return;
    const method = rec.method;
    const params = asRecord(rec.params);
    if (!params) return;
    const threadId = extractFrameThreadId(params);
    if (!threadId) return;

    if (method === 'thread/closed') {
      reaper.forget(threadId);
      options.onUnsubscribed?.(threadId, rpc);
      return;
    }
    if (method === 'turn/started') {
      reaper.markActive(threadId, rpc);
      return;
    }
    if (APPROVAL_METHODS.has(method) || method === 'item/tool/requestUserInput') {
      reaper.bumpGeneration(threadId);
      return;
    }
    const end = codexTurnEnd(method, params);
    if (end && end.status !== 'unknown') {
      reaper.markIdle(threadId);
      return;
    }
    if (method === 'thread/status/changed') {
      const statusObj = asRecord(params.status);
      const statusType = typeof statusObj?.type === 'string' ? statusObj.type : undefined;
      const flags = Array.isArray(statusObj?.activeFlags) ? statusObj.activeFlags : [];
      if (statusType === 'notLoaded') {
        reaper.forget(threadId);
        options.onUnsubscribed?.(threadId, rpc);
      } else if (statusType === 'active' || flags.length > 0) {
        reaper.markActive(threadId, rpc);
      } else if (statusType === 'idle' || statusType === 'systemError') {
        reaper.markIdle(threadId);
      }
    }
  }

  const reaper: ThreadIdleReaper = {
    attachRpc(rpc) {
      ensureRpcAttached(rpc);
    },

    track(threadId, rpc, trackOptions) {
      if (closed) return;
      ensureRpcAttached(rpc);
      const active = trackOptions?.active ?? true;
      const existing = tracked.get(threadId);
      if (existing) {
        const previousRpc = existing.rpc;
        cancelTimer(existing);
        existing.rpc = rpc;
        existing.active = active;
        existing.generation += 1;
        if (previousRpc !== rpc) detachRpcIfUnused(previousRpc);
        if (!active && !existing.unsubscribing) armTimer(threadId, existing);
        return;
      }
      const entry: TrackedThread = { rpc, active, generation: 0, unsubscribing: false };
      tracked.set(threadId, entry);
      if (!active) armTimer(threadId, entry);
    },

    markActive(threadId, rpc) {
      if (closed) return;
      const entry = tracked.get(threadId);
      if (!entry) {
        if (rpc) {
          ensureRpcAttached(rpc);
          tracked.set(threadId, { rpc, active: true, generation: 1, unsubscribing: false });
        }
        return;
      }
      cancelTimer(entry);
      if (rpc && rpc !== entry.rpc) {
        const previousRpc = entry.rpc;
        entry.rpc = rpc;
        ensureRpcAttached(rpc);
        detachRpcIfUnused(previousRpc);
      }
      entry.active = true;
      entry.generation += 1;
    },

    markIdle(threadId) {
      if (closed) return;
      const entry = tracked.get(threadId);
      if (!entry) return;
      entry.active = false;
      entry.generation += 1;
      armTimer(threadId, entry);
    },

    bumpGeneration(threadId) {
      const entry = tracked.get(threadId);
      if (!entry) return;
      entry.generation += 1;
    },

    bumpRpcGeneration(rpc) {
      for (const entry of tracked.values()) {
        if (entry.rpc === rpc) {
          entry.generation += 1;
        }
      }
    },

    forget(threadId) {
      const entry = tracked.get(threadId);
      if (!entry) return;
      cancelTimer(entry);
      tracked.delete(threadId);
      detachRpcIfUnused(entry.rpc);
    },

    forgetRpc(rpc) {
      for (const [threadId, entry] of tracked) {
        if (entry.rpc === rpc) {
          cancelTimer(entry);
          tracked.delete(threadId);
        }
      }
      detachRpcIfUnused(rpc);
    },

    clear() {
      closed = true;
      for (const stop of rpcObservers.values()) {
        stop();
      }
      rpcObservers.clear();
      for (const entry of tracked.values()) {
        cancelTimer(entry);
      }
      tracked.clear();
    },

    trackedCount() {
      return tracked.size;
    },

    armedTimerCount() {
      let count = 0;
      for (const entry of tracked.values()) {
        if (entry.timer !== undefined) count++;
      }
      return count;
    },
  };

  return reaper;
}

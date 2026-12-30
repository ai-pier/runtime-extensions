import { channel } from 'node:diagnostics_channel';
import { PierError } from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';

const lifecycleDiagnostics = channel('ai-pier.codex.lifecycle');

/** Default idle window (4 minutes) before unsubscribing an idle Codex thread. */
export const DEFAULT_IDLE_THREAD_UNSUBSCRIBE_MS = 4 * 60_000;

export type IdleCheckDecision = 'unsubscribe' | 'defer' | 'already-unloaded';

export interface ThreadIdleReaperOptions {
  /** Idle timeout in milliseconds; <= 0 or non-finite disables automatic reaping. */
  idleMs?: number;
  /** Verify whether the thread is safe to unsubscribe right now. */
  checkBeforeUnsubscribe: (threadId: string, rpc: CodexRpc) => Promise<IdleCheckDecision>;
  /** Called right after a thread is unsubscribed or confirmed unloaded. */
  onUnsubscribed?: (threadId: string, rpc: CodexRpc) => void;
}

interface TrackedThread {
  rpc: CodexRpc;
  active: boolean;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribing: boolean;
}

export interface ThreadIdleReaper {
  /** Track a mounted thread on `rpc`. When `active` is false, starts the idle timer. */
  track(threadId: string, rpc: CodexRpc, options?: { active?: boolean }): void;
  /** Mark a thread as actively executing a turn and cancel any pending idle timer. */
  markActive(threadId: string, rpc?: CodexRpc): void;
  /** Mark a tracked thread as idle and arm the idle unsubscribe timer. */
  markIdle(threadId: string): void;
  /** Stop tracking a thread and clear its timer. */
  forget(threadId: string): void;
  /** Stop tracking all threads belonging to a disconnected/closed RPC. */
  forgetRpc(rpc: CodexRpc): void;
  /** Cancel all timers and clear all tracked state (e.g., on adapter close). */
  clear(): void;
  /** Number of currently tracked threads (for diagnostics/tests). */
  trackedCount(): number;
  /** Number of currently armed idle timers (for diagnostics/tests). */
  armedTimerCount(): number;
}

export function createThreadIdleReaper(options: ThreadIdleReaperOptions): ThreadIdleReaper {
  const rawIdleMs = options.idleMs ?? DEFAULT_IDLE_THREAD_UNSUBSCRIBE_MS;
  const enabled = Number.isFinite(rawIdleMs) && rawIdleMs > 0;
  const idleMs = enabled ? Math.max(1, rawIdleMs) : 0;
  const tracked = new Map<string, TrackedThread>();
  let closed = false;

  function cancelTimer(entry: TrackedThread): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  function armTimer(threadId: string, entry: TrackedThread): void {
    if (!enabled || closed || entry.active || entry.unsubscribing) return;
    cancelTimer(entry);
    const timer = setTimeout(() => {
      entry.timer = undefined;
      void attemptUnsubscribe(threadId, entry);
    }, idleMs);
    timer.unref?.();
    entry.timer = timer;
  }

  async function attemptUnsubscribe(threadId: string, entry: TrackedThread): Promise<void> {
    if (closed || tracked.get(threadId) !== entry || entry.active || entry.unsubscribing) return;
    entry.unsubscribing = true;
    try {
      const decision = await options.checkBeforeUnsubscribe(threadId, entry.rpc);
      if (closed || tracked.get(threadId) !== entry || entry.active) return;
      if (decision === 'already-unloaded') {
        tracked.delete(threadId);
        options.onUnsubscribed?.(threadId, entry.rpc);
        lifecycleDiagnostics.publish({
          stage: 'idle-unsubscribe',
          threadId,
          status: 'already_unloaded',
        });
        return;
      }
      if (decision === 'defer') {
        entry.unsubscribing = false;
        armTimer(threadId, entry);
        return;
      }
      const response = await entry.rpc.request('thread/unsubscribe', { threadId });
      if (closed || tracked.get(threadId) !== entry) return;
      if (entry.active) {
        // A new turn/send activated this thread while unsubscribe was in flight.
        entry.unsubscribing = false;
        return;
      }
      tracked.delete(threadId);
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
        options.onUnsubscribed?.(threadId, entry.rpc);
      } else {
        entry.unsubscribing = false;
        if (!entry.active) armTimer(threadId, entry);
      }
    }
  }

  return {
    track(threadId, rpc, trackOptions) {
      if (closed) return;
      const active = trackOptions?.active ?? true;
      const existing = tracked.get(threadId);
      if (existing) {
        cancelTimer(existing);
        existing.rpc = rpc;
        existing.active = active;
        existing.unsubscribing = false;
        if (!active) armTimer(threadId, existing);
        return;
      }
      const entry: TrackedThread = { rpc, active, unsubscribing: false };
      tracked.set(threadId, entry);
      if (!active) armTimer(threadId, entry);
    },

    markActive(threadId, rpc) {
      if (closed) return;
      const entry = tracked.get(threadId);
      if (!entry) {
        if (rpc) {
          tracked.set(threadId, { rpc, active: true, unsubscribing: false });
        }
        return;
      }
      cancelTimer(entry);
      if (rpc) entry.rpc = rpc;
      entry.active = true;
    },

    markIdle(threadId) {
      if (closed) return;
      const entry = tracked.get(threadId);
      if (!entry) return;
      entry.active = false;
      armTimer(threadId, entry);
    },

    forget(threadId) {
      const entry = tracked.get(threadId);
      if (!entry) return;
      cancelTimer(entry);
      tracked.delete(threadId);
    },

    forgetRpc(rpc) {
      for (const [threadId, entry] of tracked) {
        if (entry.rpc === rpc) {
          cancelTimer(entry);
          tracked.delete(threadId);
        }
      }
    },

    clear() {
      closed = true;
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
}

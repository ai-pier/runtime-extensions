import { LRUCache } from 'lru-cache';
import type { NativeChange } from '@ai-pier/core';

export const DEFAULT_MESSAGES_COALESCE_MS = 1_000;
const COALESCER_SESSIONS_MAX = 4096;

interface CoalescedSessionBucket {
  lastMessagesEmitAt?: number;
  pending?: NativeChange;
  timer?: NodeJS.Timeout;
}

export interface SessionChangeCoalescerOptions {
  /** Minimum spacing between non-structural `messages` hints per session (default 1,000 ms => <=60/min). */
  minMessagesIntervalMs?: number;
  now?: () => number;
  emit: (change: NativeChange) => void;
}

function mergePendingMessageChange(
  prev: NativeChange | undefined,
  next: NativeChange,
): NativeChange {
  if (!prev) return next;
  return {
    nativeId: next.nativeId,
    scope: 'messages',
    ...(next.changedTurn !== undefined
      ? { changedTurn: next.changedTurn }
      : prev.changedTurn !== undefined
        ? { changedTurn: prev.changedTurn }
        : {}),
    ...((prev.historyRewritten || next.historyRewritten) && { historyRewritten: true }),
  };
}

/**
 * Leading+trailing per-session coalescer for high-frequency file watch bursts.
 *
 * - First real change for a session emits immediately on the leading edge.
 * - Subsequent non-structural `messages` bursts within `minMessagesIntervalMs`
 *   collapse into one trailing emission targeting the latest revision (bounding
 *   steady-state hints to <= 60/min per session).
 * - Structural transitions, `historyRewritten`, `liveText`, and `session` scope
 *   events bypass throttling and emit immediately.
 */
export function createSessionChangeCoalescer(options: SessionChangeCoalescerOptions) {
  const minIntervalMs = Math.max(0, options.minMessagesIntervalMs ?? DEFAULT_MESSAGES_COALESCE_MS);
  const now = options.now ?? Date.now;
  let disposed = false;

  const buckets = new LRUCache<string, CoalescedSessionBucket>({
    max: COALESCER_SESSIONS_MAX,
    dispose: (bucket) => {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = undefined;
      }
    },
  });

  function getBucket(nativeId: string): CoalescedSessionBucket {
    let bucket = buckets.get(nativeId);
    if (!bucket) {
      bucket = {};
      buckets.set(nativeId, bucket);
    }
    return bucket;
  }

  function flushBucket(nativeId: string): void {
    const bucket = buckets.get(nativeId);
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    const pending = bucket.pending;
    bucket.pending = undefined;
    if (!pending || disposed) return;
    bucket.lastMessagesEmitAt = now();
    options.emit(pending);
  }

  function submit(change: NativeChange): void {
    if (disposed) return;
    const isUrgent =
      change.scope !== 'messages' ||
      change.transition !== undefined ||
      change.liveText !== undefined ||
      change.historyRewritten === true;

    if (isUrgent) {
      if (change.scope === 'messages') {
        const bucket = getBucket(change.nativeId);
        if (bucket.timer) {
          clearTimeout(bucket.timer);
          bucket.timer = undefined;
        }
        bucket.pending = undefined;
        bucket.lastMessagesEmitAt = now();
      }
      options.emit(change);
      return;
    }

    const bucket = getBucket(change.nativeId);
    const currentNow = now();
    const elapsed =
      bucket.lastMessagesEmitAt === undefined ? Infinity : currentNow - bucket.lastMessagesEmitAt;

    if (minIntervalMs === 0 || elapsed >= minIntervalMs) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = undefined;
      }
      bucket.pending = undefined;
      bucket.lastMessagesEmitAt = currentNow;
      options.emit(change);
      return;
    }

    bucket.pending = mergePendingMessageChange(bucket.pending, change);
    if (!bucket.timer) {
      const delayMs = Math.max(1, minIntervalMs - elapsed);
      bucket.timer = setTimeout(() => {
        flushBucket(change.nativeId);
      }, delayMs);
      bucket.timer.unref?.();
    }
  }

  function flushPending(nativeId?: string): void {
    if (disposed) return;
    if (nativeId !== undefined) {
      flushBucket(nativeId);
      return;
    }
    for (const id of [...buckets.keys()]) {
      flushBucket(id);
    }
  }

  function dispose(): void {
    disposed = true;
    for (const bucket of buckets.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = undefined;
      }
      bucket.pending = undefined;
    }
    buckets.clear();
  }

  return {
    submit,
    flushPending,
    dispose,
    pendingCount: () => {
      let count = 0;
      for (const bucket of buckets.values()) {
        if (bucket.pending) count += 1;
      }
      return count;
    },
  };
}

/**
 * Per-session single-flight async work coalescer: at most one read/reconcile runs
 * per `nativeId` at a time, and any updates arriving mid-flight collapse into at
 * most one follow-up pass targeting the latest merged payload.
 */
export function createSessionWorkCoalescer<TInput>(options: {
  run: (nativeId: string, payload: TInput) => Promise<void>;
  merge: (previous: TInput, next: TInput) => TInput;
  onError?: (nativeId: string, error: unknown) => void;
}) {
  const inFlight = new Map<string, Promise<void>>();
  const queued = new Map<string, TInput>();
  let closed = false;

  function schedule(nativeId: string, payload: TInput): Promise<void> {
    if (closed) return Promise.resolve();
    const existing = inFlight.get(nativeId);
    if (existing) {
      const prev = queued.get(nativeId);
      queued.set(nativeId, prev === undefined ? payload : options.merge(prev, payload));
      return existing;
    }

    const task = (async () => {
      let current: TInput | undefined = payload;
      try {
        while (current !== undefined && !closed) {
          const item = current;
          current = undefined;
          await options.run(nativeId, item);
          if (closed) break;
          const next = queued.get(nativeId);
          if (next !== undefined) {
            queued.delete(nativeId);
            current = next;
          }
        }
      } catch (error) {
        options.onError?.(nativeId, error);
      } finally {
        inFlight.delete(nativeId);
        if (closed) queued.delete(nativeId);
      }
    })();

    inFlight.set(nativeId, task);
    return task;
  }

  function clear(): void {
    closed = true;
    queued.clear();
    inFlight.clear();
  }

  return {
    schedule,
    isInFlight: (nativeId: string) => inFlight.has(nativeId),
    clear,
  };
}

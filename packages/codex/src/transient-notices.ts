import { LRUCache } from 'lru-cache';
import type { Activity, NativeChange } from '@ai-pier/core';
import type { FullThread } from './protocol.ts';
import {
  isRolloutTransientRecoveryFrame,
  parseCodexTransientFrame,
  parseRolloutTransientEvent,
  sanitizeTransientNoticeText,
  withTransientNotice,
  type ActivityWithTransientNotice,
  type ParsedTransientEvent,
  type TransientActivityNotice,
  type TransientActivityNoticeKind,
} from './transient-notice-parse.ts';

export {
  isRolloutTransientRecoveryFrame,
  parseCodexTransientFrame,
  parseRolloutTransientEvent,
  sanitizeTransientNoticeText,
  withTransientNotice,
  type ActivityWithTransientNotice,
  type ParsedTransientEvent,
  type TransientActivityNotice,
  type TransientActivityNoticeKind,
};

export interface TransientNoticeStoreOptions {
  /** Minimum interval between repeated session-scope hints for the same thread. */
  throttleMs?: number;
  /** Maximum concurrently tracked threads. */
  maxEntries?: number;
  /** Idle TTL after the latest transient notice update before auto-expiry. */
  ttlMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface TransientFrameContext {
  publish: (hint: NativeChange) => void;
  willPublish: boolean;
}

export interface TransientObserverHandle {
  handleFrame(frame: unknown, context: TransientFrameContext): void;
  handleDisconnected(publish: (hint: NativeChange) => void): void;
  handleStopped(): void;
}

export interface TransientNoticeStore {
  createObserver(): TransientObserverHandle;
  clearThread(
    threadId: string,
    options?: {
      turnId?: string;
      publish?: (hint: NativeChange) => void;
      notifyIfCleared?: boolean;
    },
  ): boolean;
  resolveForActivity(
    threadId: string,
    activity: Activity,
    options?: {
      activeTurnId?: string;
      turns?: FullThread['turns'];
      fallback?: TransientActivityNotice;
    },
  ): Activity;
  peek(threadId: string): TransientActivityNotice | undefined;
  clear(): void;
}

interface StoredTransientNotice {
  notice: TransientActivityNotice;
  turnId?: string;
  updatedAtMs: number;
  source: symbol;
}

interface PublishThrottleState {
  lastPublishedAtMs: number;
  trailingTimer?: ReturnType<typeof setTimeout>;
  trailingPublish?: (hint: NativeChange) => void;
}

const DEFAULT_THROTTLE_MS = 2_000;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_TTL_MS = 20 * 60_000;

export function createTransientNoticeStore(
  options: TransientNoticeStoreOptions = {},
): TransientNoticeStore {
  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_TTL_MS);
  const now = options.now ?? (() => Date.now());

  const publishStates = new Map<string, PublishThrottleState>();
  const threadsBySource = new Map<symbol, Set<string>>();

  function cancelPublishState(threadId: string): void {
    const state = publishStates.get(threadId);
    if (!state) return;
    if (state.trailingTimer) clearTimeout(state.trailingTimer);
    publishStates.delete(threadId);
  }

  function untrackSourceThread(source: symbol, threadId: string): void {
    const set = threadsBySource.get(source);
    if (!set) return;
    set.delete(threadId);
    if (set.size === 0) threadsBySource.delete(source);
  }

  const entries = new LRUCache<string, StoredTransientNotice>({
    max: maxEntries,
    ttl: ttlMs,
    updateAgeOnGet: false,
    dispose: (value, key, reason) => {
      if (reason === 'set') return;
      untrackSourceThread(value.source, key);
      cancelPublishState(key);
    },
  });

  const clearedAt = new LRUCache<string, number>({
    max: maxEntries,
    ttl: ttlMs,
    updateAgeOnGet: false,
  });

  function scheduleSessionPublish(
    threadId: string,
    publish: (hint: NativeChange) => void,
    immediate: boolean,
  ): void {
    const currentMs = now();
    let state = publishStates.get(threadId);
    if (!state) {
      state = { lastPublishedAtMs: -Infinity };
      publishStates.set(threadId, state);
    }
    const elapsed = currentMs - state.lastPublishedAtMs;
    if (immediate || throttleMs === 0 || elapsed >= throttleMs) {
      if (state.trailingTimer) {
        clearTimeout(state.trailingTimer);
        state.trailingTimer = undefined;
      }
      state.trailingPublish = undefined;
      state.lastPublishedAtMs = currentMs;
      publish({ nativeId: threadId, scope: 'session' });
      return;
    }
    state.trailingPublish = publish;
    if (state.trailingTimer) return;
    const delay = Math.max(1, throttleMs - elapsed);
    state.trailingTimer = setTimeout(() => {
      const latest = publishStates.get(threadId);
      if (!latest) return;
      latest.trailingTimer = undefined;
      const targetPublish = latest.trailingPublish;
      latest.trailingPublish = undefined;
      if (!entries.has(threadId) || !targetPublish) return;
      latest.lastPublishedAtMs = now();
      targetPublish({ nativeId: threadId, scope: 'session' });
    }, delay);
    state.trailingTimer.unref?.();
  }

  function recordEvent(
    source: symbol,
    threadId: string,
    turnId: string | undefined,
    event: ParsedTransientEvent,
    publish: (hint: NativeChange) => void,
  ): void {
    const currentMs = now();
    const existing = entries.get(threadId);
    const sameTurn =
      Boolean(existing) && (!turnId || !existing?.turnId || existing.turnId === turnId);
    // Do not downgrade an active retry/upstream/auth/rate-limit notice to a generic warning.
    if (sameTurn && event.kind === 'warning' && existing && existing.notice.kind !== 'warning') {
      return;
    }
    if (existing && existing.source !== source) {
      untrackSourceThread(existing.source, threadId);
    }
    const prevAttempt = sameTurn ? (existing?.notice.attempt ?? 0) : 0;
    const attempt = event.countAttempt
      ? Math.max(prevAttempt + 1, event.reportedAttempt ?? 0)
      : event.reportedAttempt;
    const notice: TransientActivityNotice = {
      kind: event.kind,
      message: event.message,
      ...(attempt !== undefined && { attempt }),
      at: event.at ?? new Date(currentMs).toISOString(),
    };
    entries.set(threadId, {
      notice,
      turnId: turnId ?? (sameTurn ? existing?.turnId : undefined),
      updatedAtMs: currentMs,
      source,
    });
    let tracked = threadsBySource.get(source);
    if (!tracked) {
      tracked = new Set<string>();
      threadsBySource.set(source, tracked);
    }
    tracked.add(threadId);
    scheduleSessionPublish(threadId, publish, !existing);
  }

  function clearThread(
    threadId: string,
    clearOptions?: {
      turnId?: string;
      publish?: (hint: NativeChange) => void;
      notifyIfCleared?: boolean;
    },
  ): boolean {
    const existing = entries.get(threadId);
    if (
      existing &&
      clearOptions?.turnId &&
      existing.turnId &&
      existing.turnId !== clearOptions.turnId
    ) {
      return false;
    }
    clearedAt.set(threadId, now());
    if (!existing) return false;
    entries.delete(threadId);
    untrackSourceThread(existing.source, threadId);
    cancelPublishState(threadId);
    if (clearOptions?.notifyIfCleared && clearOptions.publish) {
      clearOptions.publish({ nativeId: threadId, scope: 'session' });
    }
    return true;
  }

  function clearSource(
    source: symbol,
    clearOptions?: { publish?: (hint: NativeChange) => void; notifyIfCleared?: boolean },
  ): void {
    const tracked = threadsBySource.get(source);
    if (!tracked) return;
    const threadIds = [...tracked];
    threadsBySource.delete(source);
    for (const threadId of threadIds) {
      const existing = entries.get(threadId);
      if (!existing || existing.source !== source) continue;
      clearThread(threadId, clearOptions);
    }
  }

  function createObserver(): TransientObserverHandle {
    const source = Symbol('codex-transient-observer');
    return {
      handleFrame(frame, context) {
        const action = parseCodexTransientFrame(frame);
        if (!action) return;
        if (action.type === 'set') {
          recordEvent(source, action.threadId, action.turnId, action.event, context.publish);
          return;
        }
        clearThread(action.threadId, {
          turnId: action.turnId,
          publish: context.publish,
          notifyIfCleared: !context.willPublish,
        });
      },
      handleDisconnected(publish) {
        clearSource(source, { publish, notifyIfCleared: true });
      },
      handleStopped() {
        clearSource(source, { notifyIfCleared: false });
      },
    };
  }

  function resolveForActivity(
    threadId: string,
    activity: Activity,
    resolveOptions?: {
      activeTurnId?: string;
      turns?: FullThread['turns'];
      fallback?: TransientActivityNotice;
    },
  ): Activity {
    if (activity.state !== 'running') {
      if (activity.state !== 'unknown' && entries.has(threadId)) {
        clearThread(threadId);
      }
      return activity;
    }

    let live = entries.get(threadId);
    if (live?.turnId && resolveOptions?.turns?.length) {
      const matchedTurn = resolveOptions.turns.find((turn) => turn.id === live!.turnId);
      if (matchedTurn && matchedTurn.status !== 'inProgress') {
        clearThread(threadId, { turnId: live.turnId });
        live = undefined;
      } else {
        const activeInProgress = resolveOptions.turns.findLast(
          (turn) => turn.status === 'inProgress',
        );
        if (activeInProgress && activeInProgress.id !== live.turnId) {
          clearThread(threadId, { turnId: live.turnId });
          live = undefined;
        }
      }
    }
    if (
      live?.turnId &&
      resolveOptions?.activeTurnId &&
      live.turnId !== resolveOptions.activeTurnId
    ) {
      live = undefined;
    }
    if (live) {
      return withTransientNotice(activity, live.notice);
    }

    const fallback = resolveOptions?.fallback;
    if (fallback) {
      const lastClearedMs = clearedAt.get(threadId);
      const fallbackMs = fallback.at ? Date.parse(fallback.at) : Number.NaN;
      if (
        lastClearedMs === undefined ||
        (Number.isFinite(fallbackMs) && fallbackMs > lastClearedMs)
      ) {
        return withTransientNotice(activity, fallback);
      }
    }

    return activity;
  }

  return {
    createObserver,
    clearThread,
    resolveForActivity,
    peek(threadId) {
      return entries.get(threadId)?.notice;
    },
    clear() {
      for (const state of publishStates.values()) {
        if (state.trailingTimer) clearTimeout(state.trailingTimer);
      }
      publishStates.clear();
      threadsBySource.clear();
      entries.clear();
      clearedAt.clear();
    },
  };
}

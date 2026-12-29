import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Activity, ActivityWaitItem, NativeChange, NativeTransition } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import {
  createAppTurnLifecycle,
  isNativeStatusActive,
  parseTimestampMs,
  type ColdStartSessionBaseline,
  type ReconcileTurnInput,
} from './app-turn-lifecycle.ts';
import {
  mapWithConcurrency,
  type ActiveChildSummary,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';

const STAT_CONCURRENCY = 16;

async function statTranscriptBytes(
  profile: string,
  nativeId: string,
  onError?: (stage: string, error: unknown) => void,
): Promise<number> {
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      onError?.('turn-lifecycle-stat', error);
    }
    return 0;
  }
}

export interface AppTurnObserverDeps {
  profile: string;
  now?: () => number;
  hasListeners: () => boolean;
  isClosed: () => boolean;
  publish: (change: NativeChange) => void;
  lookupSession: (nativeId: string) => Promise<StoredSession | undefined>;
  checkWriters: (profile: string, nativeIds: readonly string[]) => Promise<Set<string>>;
  waitingForSession: (
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ) => Promise<ActivityWaitItem[]>;
  hasActivePendingTurn: (nativeId: string, isRunning?: boolean) => boolean;
  snapshotFor: (
    nativeId: string,
    applyOptions?: { isRunning?: boolean; bypassCache?: boolean },
  ) => Promise<TranscriptSnapshot>;
  activityFor: (
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ) => Activity;
  onError?: (stage: string, error: unknown) => void;
}

export function createAppTurnObserver(deps: AppTurnObserverDeps) {
  const lifecycle = createAppTurnLifecycle({ now: deps.now });
  const inFlight = new Set<string>();
  const pendingAgain = new Set<string>();
  let baselineSeeded = false;

  function emitTransitions(nativeId: string, transitions: readonly NativeTransition[]): void {
    if (!transitions.length || deps.isClosed()) return;
    let hasTerminal = false;
    for (const transition of transitions) {
      if (transition.type !== 'turn.started') hasTerminal = true;
      deps.publish({
        nativeId,
        scope: 'messages',
        changedTurn: transition.turnId,
        transition,
      });
    }
    if (hasTerminal) {
      deps.publish({ nativeId, scope: 'session' });
    }
  }

  async function runReconcile(nativeId: string): Promise<void> {
    if (deps.isClosed() || !deps.hasListeners()) return;
    if (inFlight.has(nativeId)) {
      pendingAgain.add(nativeId);
      return;
    }
    inFlight.add(nativeId);
    try {
      do {
        pendingAgain.delete(nativeId);
        if (deps.isClosed() || !deps.hasListeners()) return;
        const session = await deps.lookupSession(nativeId);
        if (!session || deps.isClosed() || !deps.hasListeners()) continue;
        const writers = await deps.checkWriters(deps.profile, [nativeId]);
        const isRunning = isNativeSessionRunning(session, writers);
        const snapshot = await deps.snapshotFor(nativeId, { isRunning });
        const waiting = await deps.waitingForSession(session, undefined, isRunning);
        const activity = deps.activityFor(session, writers, waiting);
        const hasPendingTurn = deps.hasActivePendingTurn(nativeId, isRunning);
        if (deps.isClosed() || !deps.hasListeners()) return;
        const transitions = lifecycle.reconcile({
          nativeId,
          session,
          writers,
          activity,
          snapshot,
          hasPendingTurn,
        });
        emitTransitions(nativeId, transitions);
      } while (pendingAgain.has(nativeId) && !deps.isClosed() && deps.hasListeners());
    } catch (error) {
      deps.onError?.('turn-lifecycle', error);
    } finally {
      inFlight.delete(nativeId);
      if (deps.isClosed() || !deps.hasListeners()) {
        pendingAgain.delete(nativeId);
      }
    }
  }

  function scheduleReconcile(nativeId: string): void {
    if (deps.isClosed() || !deps.hasListeners()) return;
    void runReconcile(nativeId);
  }

  async function seedColdStart(sessions: readonly StoredSession[]): Promise<void> {
    const startedAtMs = (deps.now ?? Date.now)();
    const entries = new Map<string, ColdStartSessionBaseline>();
    const sizes = await mapWithConcurrency(sessions, STAT_CONCURRENCY, (session) =>
      statTranscriptBytes(deps.profile, session.nativeId, deps.onError),
    );
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      entries.set(session.nativeId, {
        updatedAtMs: parseTimestampMs(session.updatedAt),
        initiallyActive:
          session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          session.notFullyIdle === true ||
          isNativeStatusActive(session.nativeStatus),
        initialBytes: sizes[i] ?? 0,
      });
    }
    lifecycle.seedColdStartBaselines(entries, startedAtMs);
    baselineSeeded = true;
  }

  function emitPendingStarted(
    nativeId: string,
    turnId: string | undefined,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
    options?: { isSteer?: boolean },
  ): void {
    if (!options?.isSteer && turnId) {
      const transition = lifecycle.recordStarted(nativeId, turnId, baseSnapshot);
      if (transition) {
        deps.publish({
          nativeId,
          scope: 'messages',
          changedTurn: transition.turnId,
          transition,
        });
      } else {
        deps.publish({ nativeId, scope: 'messages' });
      }
    } else {
      deps.publish({ nativeId, scope: 'messages' });
    }
    deps.publish({ nativeId, scope: 'session' });
    // Follow up asynchronously so an ultra-fast turn that already flushed to disk
    // before bridge.send() returned still reconciles and emits turn.completed.
    if (deps.hasListeners()) {
      queueMicrotask(() => scheduleReconcile(nativeId));
    }
  }

  function handleObservedFileChange(change: NativeChange): void {
    if (deps.isClosed()) return;
    deps.publish(change);
    scheduleReconcile(change.nativeId);
  }

  function handleSummaryChanged(nativeId: string): void {
    if (deps.isClosed()) return;
    deps.publish({ nativeId, scope: 'session' });
    scheduleReconcile(nativeId);
  }

  function reconcileObservedSnapshot(input: ReconcileTurnInput): void {
    if (deps.isClosed() || !deps.hasListeners()) return;
    const transitions = lifecycle.reconcile(input);
    emitTransitions(input.nativeId, transitions);
  }

  function clear(): void {
    inFlight.clear();
    pendingAgain.clear();
    baselineSeeded = false;
    lifecycle.clear();
  }

  return {
    hasColdStartBaseline: () => baselineSeeded,
    seedColdStart,
    emitPendingStarted,
    handleObservedFileChange,
    handleSummaryChanged,
    reconcileObservedSnapshot,
    scheduleReconcile,
    clear,
  };
}

import { LRUCache } from 'lru-cache';
import type { Activity, ActivityWaitItem, NativeChange, NativeTransition } from '@ai-pier/core';
import { emptySnapshot, isNativeSessionRunning } from './app-overlay.ts';
import {
  createAppTurnLifecycle,
  hasTrailingSettledFinalAnswer,
  isNativeStatusActive,
  isPendingTurnId,
  isSessionBlockingTerminal,
  parseTurnNumber,
  type SessionWatermarkSeed,
} from './app-turn-lifecycle.ts';
import {
  BASELINE_CONCURRENCY,
  BASELINE_MAX_INFLIGHT_BYTES,
  createByteBudgetController,
  readColdStartTurnWatermarkBounded,
} from './app-turn-watermark.ts';
import type { CheckWritersOptions } from './locks.ts';
import { createSessionChangeCoalescer, DEFAULT_MESSAGES_COALESCE_MS } from './observation/index.ts';
import { invalidatePresence } from './presence-snapshot.ts';
import {
  mapWithConcurrency,
  readTranscriptSnapshot,
  type ActiveChildSummary,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { readTranscriptTailWindow } from './transcript-tail-reader.ts';

const LAST_SESSION_STATE_MAX = 8192;

export interface AppTurnObserverDeps {
  profile: string;
  now?: () => number;
  coalesceMessagesMs?: number;
  hasListeners: () => boolean;
  isClosed: () => boolean;
  publish: (change: NativeChange) => void;
  lookupSession: (nativeId: string) => Promise<StoredSession | undefined>;
  checkWriters: (
    profile: string,
    nativeIds: readonly string[],
    options?: CheckWritersOptions,
  ) => Promise<Set<string>>;
  waitingForSession: (
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ) => Promise<ActivityWaitItem[]>;
  runtimeFocusForSession?: (
    session: StoredSession,
    isRunning?: boolean,
  ) => Promise<Activity['focus'] | undefined>;
  hydrateOverlay?: (nativeId: string) => Promise<void>;
  hasActivePendingTurn: (nativeId: string, isRunning?: boolean) => boolean;
  earliestPendingAnchorTurnNumber?: (nativeId: string) => number | undefined;
  canOverlayOnTail?: (nativeId: string, hasEarlier: boolean, firstTailTurnId?: string) => boolean;
  applyOverlay: (
    nativeId: string,
    snapshot: TranscriptSnapshot,
    applyOptions?: { isRunning?: boolean },
  ) => TranscriptSnapshot;
  activityFor: (
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
    runtimeFocus?: Activity['focus'],
  ) => Activity;
  onError?: (stage: string, error: unknown) => void;
}

function coldSummarySignature(session: StoredSession): string {
  return [
    session.title,
    session.updatedAt,
    session.nativeStatus ?? '',
    session.notFullyIdle ? '1' : '0',
  ].join('\0');
}

function sessionStateSignature(session: StoredSession, activity: Activity): string {
  const waitSig = activity.waiting
    ? activity.waiting.map((item) => `${item.kind}:${item.id}:${item.label ?? ''}`).join(',')
    : '';
  // Gate on observable session & activity state rather than daemon-level writer
  // presence, which flips across all idle historical sessions on host restart.
  return [
    session.title,
    session.updatedAt,
    session.nativeStatus ?? '',
    session.notFullyIdle ? '1' : '0',
    activity.state,
    activity.focus?.text ?? '',
    waitSig,
  ].join('\0');
}

export function createAppTurnObserver(deps: AppTurnObserverDeps) {
  const lifecycle = createAppTurnLifecycle();
  const inFlight = new Map<string, Promise<void>>();
  const pendingAgain = new Set<string>();
  const pendingSessionPublish = new Set<string>();
  const generations = new Map<string, number>();
  const lastSessionStates = new LRUCache<string, string>({ max: LAST_SESSION_STATE_MAX });
  const coldSessionSummaries = new LRUCache<string, string>({ max: LAST_SESSION_STATE_MAX });
  let baselineSeeded = false;

  const messagesCoalescer = createSessionChangeCoalescer({
    minMessagesIntervalMs: deps.coalesceMessagesMs ?? DEFAULT_MESSAGES_COALESCE_MS,
    now: deps.now,
    emit: (change) => {
      if (deps.isClosed()) return;
      deps.publish(change);
      scheduleReconcile(change.nativeId);
    },
  });

  function bumpGeneration(nativeId: string): number {
    const next = (generations.get(nativeId) ?? 0) + 1;
    generations.set(nativeId, next);
    return next;
  }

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

  function runReconcile(nativeId: string): Promise<void> {
    if (deps.isClosed() || !deps.hasListeners()) return Promise.resolve();
    const existing = inFlight.get(nativeId);
    if (existing) {
      pendingAgain.add(nativeId);
      bumpGeneration(nativeId);
      return existing;
    }

    const work = (async () => {
      try {
        do {
          pendingAgain.delete(nativeId);
          const checkSessionPublish = pendingSessionPublish.delete(nativeId);
          if (deps.isClosed() || !deps.hasListeners()) return;
          const gen = bumpGeneration(nativeId);

          // Sample transcript FIRST, then session/writer/waiting status so an
          // old IDLE session row can never be paired with a newly written turn.
          const [tailResult] = await Promise.all([
            readTranscriptTailWindow(deps.profile, nativeId, { recentTurns: 4 }),
            deps.hydrateOverlay?.(nativeId),
          ]);
          let rawSnapshot = tailResult?.snapshot;
          let isFullTranscript = !tailResult?.hasEarlier;
          if (tailResult?.hasEarlier) {
            const watermark = lifecycle.getWatermarkTurnNumber(nativeId);
            const minAnchorNum = deps.earliestPendingAnchorTurnNumber?.(nativeId);
            const requiredFloor =
              watermark !== undefined && minAnchorNum !== undefined
                ? Math.min(watermark, minAnchorNum)
                : (watermark ?? minAnchorNum);
            const firstDiskRange = tailResult.snapshot.ranges.find(
              (range) => !isPendingTurnId(range.id),
            );
            const firstTurnNum = firstDiskRange ? parseTurnNumber(firstDiskRange.id) : undefined;
            const tailCoveredForOverlay =
              deps.canOverlayOnTail?.(nativeId, tailResult.hasEarlier, firstDiskRange?.id) ?? true;
            if (
              !tailCoveredForOverlay ||
              (requiredFloor !== undefined &&
                (firstTurnNum === undefined || firstTurnNum > requiredFloor))
            ) {
              rawSnapshot = undefined;
            }
          }
          if (!rawSnapshot) {
            rawSnapshot = (await readTranscriptSnapshot(deps.profile, nativeId)) ?? emptySnapshot();
            isFullTranscript = true;
          }
          if (deps.isClosed() || !deps.hasListeners()) return;

          const session = await deps.lookupSession(nativeId);
          if (!session || deps.isClosed() || !deps.hasListeners()) {
            if (
              checkSessionPublish &&
              !session &&
              (lastSessionStates.has(nativeId) || coldSessionSummaries.has(nativeId))
            ) {
              lastSessionStates.delete(nativeId);
              coldSessionSummaries.delete(nativeId);
              deps.publish({ nativeId, scope: 'session' });
            }
            continue;
          }
          const writers = await deps.checkWriters(deps.profile, [nativeId]);
          const isRunning = isNativeSessionRunning(session, writers);
          const snapshot = deps.applyOverlay(nativeId, rawSnapshot, { isRunning });
          const [waiting, runtimeFocus] = await Promise.all([
            deps.waitingForSession(session, undefined, isRunning),
            deps.runtimeFocusForSession?.(session, isRunning) ?? Promise.resolve(undefined),
          ]);
          const activity = deps.activityFor(session, writers, waiting, runtimeFocus);
          const hasPendingTurn = deps.hasActivePendingTurn(nativeId, isRunning);
          const hasSettledFinalAnswer = hasTrailingSettledFinalAnswer(snapshot);

          if (deps.isClosed() || !deps.hasListeners()) return;
          if (generations.get(nativeId) !== gen || pendingAgain.has(nativeId)) {
            pendingAgain.add(nativeId);
            if (checkSessionPublish) pendingSessionPublish.add(nativeId);
            continue;
          }

          let effectiveSession = session;
          let effectiveWriters = writers;
          let effectiveActivity = activity;
          let effectiveHasPendingTurn = hasPendingTurn;

          const blocking = isSessionBlockingTerminal({
            session,
            writers,
            activity,
            hasPendingTurn,
            hasSettledFinalAnswer,
          });
          // Only perform the fresh double-check when a turn could actually emit a terminal transition.
          if (!blocking && lifecycle.hasPendingTerminalCandidate(nativeId, snapshot)) {
            const [freshSession, freshWriters] = await Promise.all([
              deps.lookupSession(nativeId),
              deps.checkWriters(deps.profile, [nativeId], { fresh: true }),
            ]);
            if (deps.isClosed() || !deps.hasListeners()) return;
            if (!freshSession) continue;
            const freshIsRunning = isNativeSessionRunning(freshSession, freshWriters);
            const [freshWaiting, freshRuntimeFocus] = await Promise.all([
              deps.waitingForSession(freshSession, undefined, freshIsRunning),
              deps.runtimeFocusForSession?.(freshSession, freshIsRunning) ??
                Promise.resolve(undefined),
            ]);
            const freshActivity = deps.activityFor(
              freshSession,
              freshWriters,
              freshWaiting,
              freshRuntimeFocus,
            );
            const freshHasPendingTurn = deps.hasActivePendingTurn(nativeId, freshIsRunning);
            if (deps.isClosed() || !deps.hasListeners()) return;
            if (generations.get(nativeId) !== gen || pendingAgain.has(nativeId)) {
              pendingAgain.add(nativeId);
              if (checkSessionPublish) pendingSessionPublish.add(nativeId);
              continue;
            }
            effectiveSession = freshSession;
            effectiveWriters = freshWriters;
            effectiveActivity = freshActivity;
            effectiveHasPendingTurn = freshHasPendingTurn;
          }

          const nextSig = sessionStateSignature(effectiveSession, effectiveActivity);
          const prevSig = lastSessionStates.get(nativeId);
          lastSessionStates.set(nativeId, nextSig);
          const coldSummary = coldSessionSummaries.get(nativeId);
          const matchesColdIdleBaseline =
            prevSig === undefined &&
            coldSummary !== undefined &&
            coldSummary === coldSummarySignature(effectiveSession) &&
            effectiveActivity.state === 'idle' &&
            !(effectiveActivity.waiting && effectiveActivity.waiting.length > 0);
          if (coldSummary !== undefined) {
            coldSessionSummaries.delete(nativeId);
          }

          const transitions = lifecycle.reconcile({
            nativeId,
            session: effectiveSession,
            writers: effectiveWriters,
            activity: effectiveActivity,
            snapshot,
            hasPendingTurn: effectiveHasPendingTurn,
            isFullTranscript,
          });
          const hasTerminalTransition = transitions.some((item) => item.type !== 'turn.started');
          emitTransitions(nativeId, transitions);
          const sessionChanged =
            prevSig !== undefined ? prevSig !== nextSig : !matchesColdIdleBaseline;
          if (checkSessionPublish && !hasTerminalTransition && sessionChanged) {
            deps.publish({ nativeId, scope: 'session' });
          }
        } while (pendingAgain.has(nativeId) && !deps.isClosed() && deps.hasListeners());
      } catch (error) {
        deps.onError?.('turn-lifecycle', error);
      } finally {
        inFlight.delete(nativeId);
        if (deps.isClosed() || !deps.hasListeners()) {
          pendingAgain.delete(nativeId);
          pendingSessionPublish.delete(nativeId);
        }
      }
    })();

    inFlight.set(nativeId, work);
    return work;
  }

  function scheduleReconcile(nativeId: string): void {
    if (deps.isClosed() || !deps.hasListeners()) return;
    void runReconcile(nativeId);
  }

  async function reconcileNow(nativeId: string): Promise<void> {
    if (deps.isClosed() || !deps.hasListeners()) return;
    const running = inFlight.get(nativeId);
    if (running) {
      pendingAgain.add(nativeId);
      bumpGeneration(nativeId);
      await running;
      if (pendingAgain.has(nativeId) && !deps.isClosed() && deps.hasListeners()) {
        await runReconcile(nativeId);
      }
      return;
    }
    await runReconcile(nativeId);
  }

  async function seedColdStart(sessions: readonly StoredSession[]): Promise<void> {
    const budget = createByteBudgetController(BASELINE_MAX_INFLIGHT_BYTES);
    const results = await mapWithConcurrency(sessions, BASELINE_CONCURRENCY, (session) => {
      const mightNeedPendingColdTail =
        session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
        isNativeStatusActive(session.nativeStatus) ||
        session.notFullyIdle === true;
      const resolveInitiallyActive = async (hasSettledFinalAnswer: boolean): Promise<boolean> => {
        if (
          session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          isNativeStatusActive(session.nativeStatus)
        ) {
          return true;
        }
        if (session.notFullyIdle !== true) return false;
        if (session.nativeStatus === 'CASCADE_RUN_STATUS_IDLE' && hasSettledFinalAnswer) {
          const waiting = await deps.waitingForSession(session, undefined, true);
          if (waiting.length > 0) return false;
        }
        return true;
      };
      return readColdStartTurnWatermarkBounded({
        profile: deps.profile,
        nativeId: session.nativeId,
        resolveInitiallyActive,
        mightNeedPendingColdTail,
        budget,
        onError: deps.onError,
      });
    });
    const okEntries = new Map<string, SessionWatermarkSeed>();
    const deferredIds = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      if (!lastSessionStates.has(session.nativeId)) {
        coldSessionSummaries.set(session.nativeId, coldSummarySignature(session));
      }
      const result = results[i];
      if (result.kind === 'ok') {
        okEntries.set(session.nativeId, result.seed);
      } else {
        deferredIds.add(session.nativeId);
      }
    }
    lifecycle.seedColdStartWatermarks(okEntries, deferredIds);
    baselineSeeded = true;
  }

  function prepareSendBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
    isFullTranscript = true,
  ): void {
    bumpGeneration(nativeId);
    if (lifecycle.isSeeded(nativeId)) return;
    if (lifecycle.isBaselineDeferred(nativeId)) {
      lifecycle.seedSessionBaseline(nativeId, baseSnapshot, isFullTranscript);
      return;
    }
    if (baselineSeeded) {
      lifecycle.seedEmptyBaseline(nativeId);
      return;
    }
    lifecycle.seedSessionBaseline(nativeId, baseSnapshot, isFullTranscript);
  }

  function pruneKnownSessions(
    existingIds: ReadonlySet<string>,
    isStillPresentOnDisk?: (nativeId: string) => boolean,
  ): void {
    lifecycle.pruneKnownSessions(existingIds, isStillPresentOnDisk);
    for (const nativeId of [...coldSessionSummaries.keys()]) {
      if (!existingIds.has(nativeId) && !isStillPresentOnDisk?.(nativeId)) {
        coldSessionSummaries.delete(nativeId);
      }
    }
  }

  function prepareCreateBaseline(nativeId: string): void {
    bumpGeneration(nativeId);
    lifecycle.seedEmptyBaseline(nativeId);
  }

  function notifySubmitted(nativeId: string): void {
    if (deps.isClosed()) return;
    invalidatePresence(deps.profile);
    deps.publish({ nativeId, scope: 'messages' });
    deps.publish({ nativeId, scope: 'session' });
    if (deps.hasListeners()) {
      queueMicrotask(() => scheduleReconcile(nativeId));
    }
  }

  function handleObservedFileChange(change: NativeChange): void {
    if (deps.isClosed()) return;
    if (change.historyRewritten) {
      lifecycle.handleHistoryRewritten(change.nativeId);
      messagesCoalescer.submit(change);
      return;
    }
    if (change.scope === 'session') {
      // Gate presence/session file notifications on actual observed session/activity change
      // so repeated no-op presence lock touches never fan out spurious `session.updated` events.
      pendingSessionPublish.add(change.nativeId);
      scheduleReconcile(change.nativeId);
      return;
    }
    messagesCoalescer.submit(change);
  }

  function handleSummaryChanged(nativeId: string): void {
    if (deps.isClosed()) return;
    deps.publish({ nativeId, scope: 'session' });
    scheduleReconcile(nativeId);
  }

  function clear(): void {
    messagesCoalescer.dispose();
    inFlight.clear();
    pendingAgain.clear();
    pendingSessionPublish.clear();
    generations.clear();
    lastSessionStates.clear();
    coldSessionSummaries.clear();
    baselineSeeded = false;
    lifecycle.clear();
  }

  return {
    hasColdStartBaseline: () => baselineSeeded,
    seedColdStart,
    prepareSendBaseline,
    prepareCreateBaseline,
    pruneKnownSessions,
    notifySubmitted,
    handleObservedFileChange,
    handleSummaryChanged,
    reconcileNow,
    scheduleReconcile,
    clear,
  };
}

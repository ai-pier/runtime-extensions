import { LRUCache } from 'lru-cache';
import type { Activity, Message, NativeTransition } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import type { StoredSession, TranscriptSnapshot, TurnRange } from './store.ts';

export const MAX_TRACKED_LIFECYCLE_SESSIONS = 2048;
export const MAX_COLD_WATERMARK_SESSIONS = 8192;

const BLOCKING_NATIVE_STATUS_PATTERN =
  /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS|GENERATING|EXECUTING)/;
const TURN_NUMBER_PATTERN = /^turn-(\d+)$/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

/**
 * Snapshot of the trailing turn when a session was active (RUNNING / WAITING /
 * notFullyIdle) at cold start while already showing a terminal-looking disk row.
 * Until that turn advances (new steps/content/status), it stays withheld from the
 * finalized watermark: no progress before IDLE absorbs it silently (0 replay);
 * any new progress emits its real `turn.started` -> terminal transition.
 */
export interface PendingColdTail {
  turnId: string;
  revision: string;
  messageCount: number;
}

export interface SessionWatermarkSeed {
  /** Highest finalized `turn-<N>` number at baseline; -1 when none finalized. */
  watermarkTurnNumber: number;
  /** Exact number of finalized prefix ranges when seeded from a full transcript. */
  watermarkRangeCount?: number;
  /** Tail `range.id` at the finalized watermark boundary, if any. */
  watermarkTailId?: string;
  /** Latest finalized trailing turn, enabling late native ERROR_MESSAGE upgrade. */
  lastTerminalTurn?: { turnId: string; type: TerminalTurnTransitionType };
  /** Trailing turn observed on an initially-active cold-start session. */
  pendingColdTail?: PendingColdTail;
}

interface SessionLifecycleState {
  seeded: boolean;
  /** Highest monotonically finalized `turn-<N>` number; -1 when none finalized yet. */
  watermarkTurnNumber: number;
  /** Length of the contiguous finalized prefix in `diskRanges` (0 until anchored). */
  watermarkRangeCount: number;
  /** `range.id` at the finalized watermark boundary for prefix stability verification. */
  watermarkTailId?: string;
  /** Currently in-flight native turnIds whose `turn.started` was emitted. */
  activeStartedTurns: Set<string>;
  /** Rare out-of-order terminal turnIds ahead of the contiguous watermark. */
  terminalAfterWatermark: Set<string>;
  /** Most recently finalized trailing turn, enabling late native ERROR_MESSAGE upgrade. */
  lastTerminalTurn?: { turnId: string; type: TerminalTurnTransitionType };
  /** Trailing turn withheld on cold-start active session until progress or idle. */
  pendingColdTail?: PendingColdTail;
}

export interface ReconcileTurnInput {
  nativeId: string;
  session: Pick<StoredSession, 'nativeId' | 'nativeStatus' | 'notFullyIdle' | 'updatedAt'>;
  writers: ReadonlySet<string>;
  activity: Pick<Activity, 'state'>;
  snapshot: Pick<TranscriptSnapshot, 'bytes' | 'messages' | 'ranges'>;
  hasPendingTurn: boolean;
}

export interface AppTurnLifecycleOptions {
  maxSessions?: number;
  maxColdWatermarks?: number;
}

function isPendingTurnId(turnId: string): boolean {
  return turnId.startsWith('pending-');
}

export function parseTurnNumber(turnId: string): number | undefined {
  const match = TURN_NUMBER_PATTERN.exec(turnId);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function isNativeStatusActive(nativeStatus?: string): boolean {
  if (!nativeStatus) return false;
  return BLOCKING_NATIVE_STATUS_PATTERN.test(nativeStatus.toUpperCase());
}

export function isActivityBlockingTerminal(activity: Pick<Activity, 'state'>): boolean {
  return (
    activity.state === 'running' ||
    activity.state === 'waiting-approval' ||
    activity.state === 'waiting-input'
  );
}

export function isSessionBlockingTerminal(input: {
  session: Pick<StoredSession, 'nativeId' | 'nativeStatus' | 'notFullyIdle'>;
  writers: ReadonlySet<string>;
  activity: Pick<Activity, 'state'>;
  hasPendingTurn: boolean;
}): boolean {
  if (input.hasPendingTurn) return true;
  if (isActivityBlockingTerminal(input.activity)) return true;
  if (input.session.notFullyIdle === true) return true;
  if (isNativeSessionRunning(input.session, input.writers)) return true;
  if (isNativeStatusActive(input.session.nativeStatus)) return true;
  return false;
}

export function mapTerminalRangeStatus(
  status: TurnRange['status'] | string,
): TerminalTurnTransitionType | undefined {
  if (status === 'completed') return 'turn.completed';
  if (status === 'failed') return 'turn.failed';
  if (status === 'interrupted') return 'turn.interrupted';
  return undefined;
}

export function hasRangeTerminalEvidence(
  range: TurnRange,
  messages: readonly Message[],
  type: TerminalTurnTransitionType,
): boolean {
  let hasNonUserOutput = false;
  for (let i = range.start; i < range.end && i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.provisional) continue;
    if (message.presentation?.kind === 'tool' && message.presentation.status === 'running') {
      return false;
    }
    if (message.role !== 'user') {
      hasNonUserOutput = true;
    }
  }
  if (type === 'turn.failed' || type === 'turn.interrupted') return true;
  return hasNonUserOutput || range.completedAt !== undefined;
}

/**
 * Derive an authoritative historical watermark seed from parsed native ranges.
 * When `initiallyActive` is true and the trailing turn already looks terminal on
 * disk (e.g., an intermediate DONE reply while the session is still RUNNING /
 * notFullyIdle), keep the finalized watermark at the preceding turn and record
 * `pendingColdTail` so real subsequent progress emits S->C while unchanged
 * coldBusy tails absorb silently at IDLE.
 */
export function extractWatermarkSeedFromSnapshot(
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  isFullTranscript = true,
  initiallyActive = false,
): SessionWatermarkSeed {
  const diskRanges = snapshot.ranges.filter((range) => !isPendingTurnId(range.id));
  let contiguous = 0;
  let highestNum = -1;
  let tailId: string | undefined;
  let lastTerminal: SessionWatermarkSeed['lastTerminalTurn'];
  let pendingColdTail: PendingColdTail | undefined;
  for (let i = 0; i < diskRanges.length; i++) {
    const range = diskRanges[i];
    const isTrailingOverall = i === diskRanges.length - 1;
    const terminalType = mapTerminalRangeStatus(range.status);
    const isTerminal =
      terminalType !== undefined &&
      hasRangeTerminalEvidence(range, snapshot.messages, terminalType);
    if (isTrailingOverall && !isTerminal) {
      break;
    }
    if (isTrailingOverall && initiallyActive && isTerminal) {
      pendingColdTail = {
        turnId: range.id,
        revision: range.revision,
        messageCount: range.end - range.start,
      };
      break;
    }
    contiguous = i + 1;
    tailId = range.id;
    const num = parseTurnNumber(range.id);
    if (num !== undefined && num > highestNum) highestNum = num;
    if (isTerminal) lastTerminal = { turnId: range.id, type: terminalType };
  }
  return {
    watermarkTurnNumber: highestNum,
    ...(isFullTranscript && { watermarkRangeCount: contiguous }),
    ...(tailId !== undefined && { watermarkTailId: tailId }),
    ...(lastTerminal && { lastTerminalTurn: lastTerminal }),
    ...(pendingColdTail && { pendingColdTail }),
  };
}

function isRangeAlreadyTerminal(
  state: SessionLifecycleState,
  range: TurnRange,
  index: number,
  prefixIntact: boolean,
): boolean {
  if (prefixIntact && index < state.watermarkRangeCount) return true;
  const num = parseTurnNumber(range.id);
  if (num !== undefined && num <= state.watermarkTurnNumber) return true;
  return state.terminalAfterWatermark.has(range.id);
}

function anchorAndAdvanceWatermark(
  state: SessionLifecycleState,
  diskRanges: readonly TurnRange[],
  prefixIntact: boolean,
): void {
  if (!prefixIntact) {
    let count = 0;
    if (state.watermarkTailId) {
      const tailIdx = diskRanges.findIndex((range) => range.id === state.watermarkTailId);
      if (tailIdx >= 0) {
        count = tailIdx + 1;
        for (let i = 0; i < count; i++) {
          state.terminalAfterWatermark.delete(diskRanges[i].id);
          const num = parseTurnNumber(diskRanges[i].id);
          if (num !== undefined && num > state.watermarkTurnNumber) {
            state.watermarkTurnNumber = num;
          }
        }
      }
    }
    while (count < diskRanges.length) {
      const range = diskRanges[count];
      const num = parseTurnNumber(range.id);
      const belowNum = num !== undefined && num <= state.watermarkTurnNumber;
      const inAfter = state.terminalAfterWatermark.has(range.id);
      if (!belowNum && !inAfter) break;
      if (inAfter) state.terminalAfterWatermark.delete(range.id);
      if (num !== undefined && num > state.watermarkTurnNumber) {
        state.watermarkTurnNumber = num;
      }
      count++;
    }
    state.watermarkRangeCount = count;
    if (count > 0) {
      state.watermarkTailId = diskRanges[count - 1].id;
    }
    return;
  }

  while (state.watermarkRangeCount < diskRanges.length) {
    const next = diskRanges[state.watermarkRangeCount];
    const num = parseTurnNumber(next.id);
    const belowNum = num !== undefined && num <= state.watermarkTurnNumber;
    const inAfter = state.terminalAfterWatermark.has(next.id);
    if (!belowNum && !inAfter) break;
    if (inAfter) state.terminalAfterWatermark.delete(next.id);
    if (num !== undefined && num > state.watermarkTurnNumber) {
      state.watermarkTurnNumber = num;
    }
    state.watermarkTailId = next.id;
    state.watermarkRangeCount++;
  }
}

function toWatermarkSeed(state: SessionLifecycleState): SessionWatermarkSeed {
  return {
    watermarkTurnNumber: state.watermarkTurnNumber,
    ...(state.watermarkRangeCount > 0 && { watermarkRangeCount: state.watermarkRangeCount }),
    ...(state.watermarkTailId !== undefined && { watermarkTailId: state.watermarkTailId }),
    ...(state.lastTerminalTurn && { lastTerminalTurn: state.lastTerminalTurn }),
    ...(state.pendingColdTail && { pendingColdTail: state.pendingColdTail }),
  };
}

export function createAppTurnLifecycle(options: AppTurnLifecycleOptions = {}) {
  const maxSessions = options.maxSessions ?? MAX_TRACKED_LIFECYCLE_SESSIONS;
  const maxColdWatermarks = Math.max(1, options.maxColdWatermarks ?? MAX_COLD_WATERMARK_SESSIONS);
  /** Bounded hot LRU of active lifecycle states. */
  const states = new Map<string, SessionLifecycleState>();
  /**
   * Compact scalar baseline retained strictly for sessions evicted from the
   * bounded `coldWatermarks` LRU. Preserves exact per-session turn boundaries so:
   * - untouched evicted sessions emit 0 historical replays;
   * - evicted sessions that gained a new turn before first re-read emit that new turn;
   * - brand-new external sessions created after cold start are absent from this map
   *   and still emit their first turn normally.
   * Pruned whenever `pruneKnownSessions()` observes removed sessions from the catalog.
   */
  const evictedColdBaselines = new Map<string, SessionWatermarkSeed>();
  const coldWatermarks = new LRUCache<string, SessionWatermarkSeed>({
    max: maxColdWatermarks,
    dispose: (value, key, reason) => {
      if (reason === 'evict') {
        evictedColdBaselines.set(key, {
          watermarkTurnNumber: value.watermarkTurnNumber,
          ...(value.watermarkRangeCount !== undefined && {
            watermarkRangeCount: value.watermarkRangeCount,
          }),
          ...(value.watermarkTailId !== undefined && { watermarkTailId: value.watermarkTailId }),
          ...(value.lastTerminalTurn && { lastTerminalTurn: value.lastTerminalTurn }),
          ...(value.pendingColdTail && { pendingColdTail: value.pendingColdTail }),
        });
      }
    },
  });
  /** Existing sessions whose cold-start transcript was unreadable/corrupt (deferred). */
  const deferredBaselines = new Set<string>();
  let coldStartReady = false;

  function applySeed(state: SessionLifecycleState, seed: SessionWatermarkSeed): void {
    state.watermarkTurnNumber = seed.watermarkTurnNumber;
    state.watermarkRangeCount = seed.watermarkRangeCount ?? 0;
    state.watermarkTailId = seed.watermarkTailId;
    state.activeStartedTurns.clear();
    state.terminalAfterWatermark.clear();
    state.lastTerminalTurn = seed.lastTerminalTurn;
    state.pendingColdTail = seed.pendingColdTail;
    state.seeded = true;
  }

  function hasDurableWatermark(state: SessionLifecycleState): boolean {
    return (
      state.watermarkTurnNumber >= 0 ||
      state.watermarkRangeCount > 0 ||
      state.watermarkTailId !== undefined ||
      state.lastTerminalTurn !== undefined ||
      state.pendingColdTail !== undefined
    );
  }

  function syncColdWatermark(nativeId: string, state: SessionLifecycleState): void {
    if (coldWatermarks.has(nativeId) || hasDurableWatermark(state)) {
      evictedColdBaselines.delete(nativeId);
      coldWatermarks.set(nativeId, toWatermarkSeed(state));
    }
  }

  function trimHotStates(): void {
    if (states.size <= maxSessions) return;
    for (const [evictedId, evictedState] of states) {
      if (evictedState.seeded && hasDurableWatermark(evictedState)) {
        syncColdWatermark(evictedId, evictedState);
      }
      states.delete(evictedId);
      if (states.size <= maxSessions) break;
    }
  }

  function touchState(nativeId: string): SessionLifecycleState {
    let state = states.get(nativeId);
    if (state) {
      states.delete(nativeId);
      states.set(nativeId, state);
      return state;
    }
    state = {
      seeded: false,
      watermarkTurnNumber: -1,
      watermarkRangeCount: 0,
      activeStartedTurns: new Set(),
      terminalAfterWatermark: new Set(),
    };
    const durableSeed = coldWatermarks.get(nativeId);
    if (durableSeed) {
      applySeed(state, durableSeed);
    } else {
      const evictedSeed = evictedColdBaselines.get(nativeId);
      if (evictedSeed) {
        evictedColdBaselines.delete(nativeId);
        applySeed(state, evictedSeed);
        coldWatermarks.set(nativeId, evictedSeed);
      }
    }
    states.set(nativeId, state);
    trimHotStates();
    return state;
  }

  function recordTerminalAt(
    state: SessionLifecycleState,
    range: TurnRange,
    terminalType: TerminalTurnTransitionType,
    diskRanges: readonly TurnRange[],
    prefixIntact: boolean,
  ): void {
    state.activeStartedTurns.delete(range.id);
    const num = parseTurnNumber(range.id);
    if (num !== undefined && num > state.watermarkTurnNumber) {
      if (prefixIntact && diskRanges[state.watermarkRangeCount]?.id === range.id) {
        state.watermarkTurnNumber = num;
        state.watermarkTailId = range.id;
        state.watermarkRangeCount++;
      } else {
        state.terminalAfterWatermark.add(range.id);
      }
    } else {
      state.terminalAfterWatermark.add(range.id);
    }
    anchorAndAdvanceWatermark(state, diskRanges, prefixIntact);
    state.lastTerminalTurn = { turnId: range.id, type: terminalType };
  }

  function seedColdStartWatermarks(
    entries: ReadonlyMap<string, SessionWatermarkSeed>,
    deferredIds?: ReadonlySet<string>,
  ): void {
    for (const [nativeId, seed] of entries) {
      deferredBaselines.delete(nativeId);
      evictedColdBaselines.delete(nativeId);
      if (!coldWatermarks.has(nativeId)) {
        coldWatermarks.set(nativeId, seed);
      }
      const existing = states.get(nativeId);
      if (existing && !existing.seeded) {
        applySeed(existing, seed);
      }
    }
    if (deferredIds) {
      for (const nativeId of deferredIds) {
        if (
          !coldWatermarks.has(nativeId) &&
          !evictedColdBaselines.has(nativeId) &&
          !states.get(nativeId)?.seeded
        ) {
          deferredBaselines.add(nativeId);
        }
      }
    }
    coldStartReady = true;
  }

  function seedSessionBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ): void {
    const state = touchState(nativeId);
    if (state.seeded) return;
    const wasDeferred = deferredBaselines.delete(nativeId);
    evictedColdBaselines.delete(nativeId);
    const seed = extractWatermarkSeedFromSnapshot(baseSnapshot, true);
    applySeed(state, seed);
    if (wasDeferred || coldWatermarks.has(nativeId)) {
      coldWatermarks.set(nativeId, toWatermarkSeed(state));
    }
  }

  function seedEmptyBaseline(nativeId: string): void {
    const state = touchState(nativeId);
    if (state.seeded) return;
    deferredBaselines.delete(nativeId);
    evictedColdBaselines.delete(nativeId);
    applySeed(state, { watermarkTurnNumber: -1, watermarkRangeCount: 0 });
  }

  /**
   * Reclaim compact baselines in `evictedColdBaselines` for sessions that have
   * been removed. Never drops `coldWatermarks` or `deferredBaselines` so a
   * transient summary DB omission cannot cause historical turn replays.
   */
  function pruneKnownSessions(
    existingIds: ReadonlySet<string>,
    isStillPresentOnDisk?: (nativeId: string) => boolean,
  ): void {
    if (evictedColdBaselines.size === 0) return;
    for (const nativeId of evictedColdBaselines.keys()) {
      if (existingIds.has(nativeId)) continue;
      if (isStillPresentOnDisk?.(nativeId)) continue;
      evictedColdBaselines.delete(nativeId);
    }
  }

  function reconcile(input: ReconcileTurnInput): NativeTransition[] {
    const state = touchState(input.nativeId);
    const blocking = isSessionBlockingTerminal(input);
    const diskRanges = input.snapshot.ranges.filter((range) => !isPendingTurnId(range.id));

    if (!state.seeded) {
      if (deferredBaselines.has(input.nativeId)) {
        // Stay deferred whenever 0 turns are observed (0-byte truncation, transient
        // missing file, or still-corrupt JSONL) until real history is readable again.
        if (diskRanges.length === 0) {
          return [];
        }
        deferredBaselines.delete(input.nativeId);
        // Transcript was unreadable/corrupt at cold start: conservatively absorb all
        // existing history on the first healthy read (0 replay) and persist durably.
        const seed = extractWatermarkSeedFromSnapshot(input.snapshot, true, blocking);
        applySeed(state, seed);
        coldWatermarks.set(input.nativeId, toWatermarkSeed(state));
        return [];
      }
      if (coldStartReady) {
        applySeed(state, { watermarkTurnNumber: -1, watermarkRangeCount: 0 });
      } else {
        applySeed(state, extractWatermarkSeedFromSnapshot(input.snapshot, true, blocking));
      }
    }

    const prefixIntact =
      state.watermarkRangeCount === 0
        ? state.watermarkTurnNumber < 0 && state.watermarkTailId === undefined
        : state.watermarkRangeCount <= diskRanges.length &&
          diskRanges[state.watermarkRangeCount - 1]?.id === state.watermarkTailId;
    if (!prefixIntact) {
      anchorAndAdvanceWatermark(state, diskRanges, false);
    }
    const anchoredPrefixIntact =
      state.watermarkRangeCount === 0
        ? state.watermarkTurnNumber < 0 && state.watermarkTailId === undefined
        : state.watermarkRangeCount <= diskRanges.length &&
          diskRanges[state.watermarkRangeCount - 1]?.id === state.watermarkTailId;

    const transitions: NativeTransition[] = [];
    const { messages } = input.snapshot;

    // Late native ERROR_MESSAGE upgrade for the latest finalized trailing turn.
    const trailing = diskRanges.at(-1);
    if (
      !blocking &&
      trailing &&
      state.lastTerminalTurn &&
      trailing.id === state.lastTerminalTurn.turnId &&
      state.lastTerminalTurn.type !== 'turn.failed' &&
      mapTerminalRangeStatus(trailing.status) === 'turn.failed'
    ) {
      state.lastTerminalTurn = { turnId: trailing.id, type: 'turn.failed' };
      transitions.push({ type: 'turn.failed', turnId: trailing.id });
    }

    const startIdx = anchoredPrefixIntact ? state.watermarkRangeCount : 0;
    for (let i = startIdx; i < diskRanges.length; i++) {
      const range = diskRanges[i];
      if (isRangeAlreadyTerminal(state, range, i, anchoredPrefixIntact)) continue;
      const isLast = i === diskRanges.length - 1;

      if (state.pendingColdTail && range.id === state.pendingColdTail.turnId) {
        const progressed =
          range.revision !== state.pendingColdTail.revision ||
          range.end - range.start !== state.pendingColdTail.messageCount;
        if (!progressed) {
          if (isLast && blocking) continue;
          // Session became idle (or started a newer turn) with zero progress on the
          // cold-start tail -> absorb silently as historical (0 replay).
          const terminalType = mapTerminalRangeStatus(range.status) ?? 'turn.completed';
          state.pendingColdTail = undefined;
          recordTerminalAt(state, range, terminalType, diskRanges, anchoredPrefixIntact);
          continue;
        }
        state.pendingColdTail = undefined;
      }

      if (!state.activeStartedTurns.has(range.id)) {
        state.activeStartedTurns.add(range.id);
        transitions.push({ type: 'turn.started', turnId: range.id });
      }

      const canEmitTerminal = !isLast || !blocking;
      if (!canEmitTerminal) continue;

      const terminalType = mapTerminalRangeStatus(range.status);
      if (!terminalType || !hasRangeTerminalEvidence(range, messages, terminalType)) {
        continue;
      }

      recordTerminalAt(state, range, terminalType, diskRanges, anchoredPrefixIntact);
      transitions.push({ type: terminalType, turnId: range.id });
    }

    // If a pendingColdTail turn disappeared (e.g., compacted away), clear the stale guard.
    if (
      state.pendingColdTail &&
      !diskRanges.some((range) => range.id === state.pendingColdTail?.turnId)
    ) {
      state.pendingColdTail = undefined;
    }

    syncColdWatermark(input.nativeId, state);
    return transitions;
  }

  function clear(): void {
    states.clear();
    coldWatermarks.clear();
    evictedColdBaselines.clear();
    deferredBaselines.clear();
    coldStartReady = false;
  }

  return {
    isColdStartReady: () => coldStartReady,
    isSeeded: (nativeId: string) =>
      states.get(nativeId)?.seeded === true ||
      coldWatermarks.has(nativeId) ||
      evictedColdBaselines.has(nativeId),
    isBaselineDeferred: (nativeId: string) => deferredBaselines.has(nativeId),
    seedColdStartWatermarks,
    seedSessionBaseline,
    seedEmptyBaseline,
    pruneKnownSessions,
    reconcile,
    clear,
    trackedSessionCount: () => states.size,
    coldWatermarkCount: () => coldWatermarks.size,
    evictedColdBaselineCount: () => evictedColdBaselines.size,
  };
}

import type { Activity, Message, NativeTransition } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import type { StoredSession, TranscriptSnapshot, TurnRange } from './store.ts';

export const MAX_TRACKED_LIFECYCLE_SESSIONS = 2048;

const BLOCKING_NATIVE_STATUS_PATTERN =
  /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS|GENERATING|EXECUTING)/;
const TURN_NUMBER_PATTERN = /^turn-(\d+)$/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

export interface SessionWatermarkSeed {
  /** Highest finalized `turn-<N>` number at baseline; -1 when none finalized. */
  watermarkTurnNumber: number;
  /** Exact number of finalized prefix ranges when seeded from a full transcript. */
  watermarkRangeCount?: number;
  /** Tail `range.id` at the finalized watermark boundary, if any. */
  watermarkTailId?: string;
  /** Latest finalized trailing turn, enabling late native ERROR_MESSAGE upgrade. */
  lastTerminalTurn?: { turnId: string; type: TerminalTurnTransitionType };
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

function trimBoundedMap<K, V>(map: Map<K, V>, maxSize: number): void {
  if (map.size <= maxSize) return;
  for (const key of map.keys()) {
    map.delete(key);
    if (map.size <= maxSize) break;
  }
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
 * When `isFullTranscript` is true, `watermarkRangeCount` is also exact; when
 * parsed from a tail window, `watermarkRangeCount` is omitted so the first full
 * reconcile anchors it from `watermarkTurnNumber` / `watermarkTailId`.
 */
export function extractWatermarkSeedFromSnapshot(
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  isFullTranscript = true,
): SessionWatermarkSeed {
  const diskRanges = snapshot.ranges.filter((range) => !isPendingTurnId(range.id));
  let contiguous = 0;
  let highestNum = -1;
  let tailId: string | undefined;
  let lastTerminal: SessionWatermarkSeed['lastTerminalTurn'];
  for (let i = 0; i < diskRanges.length; i++) {
    const range = diskRanges[i];
    const isTrailingOverall = i === diskRanges.length - 1;
    const terminalType = mapTerminalRangeStatus(range.status);
    const isTerminal =
      terminalType !== undefined &&
      hasRangeTerminalEvidence(range, snapshot.messages, terminalType);
    // Keep a still-running or unanswered trailing turn outside the finalized
    // watermark so it emits once finished; all superseded earlier turns count as history.
    if (isTrailingOverall && !isTerminal) {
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
    // Re-anchor contiguous prefix after a tail-seeded start, transcript rewrite,
    // or history compaction (e.g., older turns pruned while newer turns remain).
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

export function createAppTurnLifecycle(options: AppTurnLifecycleOptions = {}) {
  const maxSessions = options.maxSessions ?? MAX_TRACKED_LIFECYCLE_SESSIONS;
  const states = new Map<string, SessionLifecycleState>();
  let coldStartReady = false;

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
    states.set(nativeId, state);
    trimBoundedMap(states, maxSessions);
    return state;
  }

  function applySeed(state: SessionLifecycleState, seed: SessionWatermarkSeed): void {
    state.watermarkTurnNumber = seed.watermarkTurnNumber;
    state.watermarkRangeCount = seed.watermarkRangeCount ?? 0;
    state.watermarkTailId = seed.watermarkTailId;
    state.activeStartedTurns.clear();
    state.terminalAfterWatermark.clear();
    state.lastTerminalTurn = seed.lastTerminalTurn;
    state.seeded = true;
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

  function seedColdStartWatermarks(entries: ReadonlyMap<string, SessionWatermarkSeed>): void {
    for (const [nativeId, seed] of entries) {
      const state = touchState(nativeId);
      if (!state.seeded) {
        applySeed(state, seed);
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
    applySeed(state, extractWatermarkSeedFromSnapshot(baseSnapshot, true));
  }

  function seedEmptyBaseline(nativeId: string): void {
    const state = touchState(nativeId);
    if (state.seeded) return;
    applySeed(state, { watermarkTurnNumber: -1, watermarkRangeCount: 0 });
  }

  function reconcile(input: ReconcileTurnInput): NativeTransition[] {
    const state = touchState(input.nativeId);
    const blocking = isSessionBlockingTerminal(input);
    const diskRanges = input.snapshot.ranges.filter((range) => !isPendingTurnId(range.id));

    if (!state.seeded) {
      if (coldStartReady) {
        // Session did not exist at cold start: it is a brand-new post-observe session,
        // so start from an empty watermark and emit every newly created turn in order.
        applySeed(state, { watermarkTurnNumber: -1, watermarkRangeCount: 0 });
      } else {
        // Cold-start catalog has not succeeded yet: conservatively seed existing history
        // so historical turns are never replayed after a transient startup DB failure.
        applySeed(state, extractWatermarkSeedFromSnapshot(input.snapshot, true));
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

    // If a late native ERROR_MESSAGE step turned the most recently finalized trailing
    // turn into `failed`, emit one authoritative `turn.failed` correction once idle.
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

    return transitions;
  }

  function clear(): void {
    states.clear();
    coldStartReady = false;
  }

  return {
    isColdStartReady: () => coldStartReady,
    isSeeded: (nativeId: string) => states.get(nativeId)?.seeded === true,
    seedColdStartWatermarks,
    seedSessionBaseline,
    seedEmptyBaseline,
    reconcile,
    clear,
    trackedSessionCount: () => states.size,
  };
}

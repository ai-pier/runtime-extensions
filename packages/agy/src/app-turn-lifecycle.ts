import type { Activity, Message, NativeTransition } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import type { StoredSession, TranscriptSnapshot, TurnRange } from './store.ts';

export const MAX_TRACKED_LIFECYCLE_SESSIONS = 2048;

const BLOCKING_NATIVE_STATUS_PATTERN =
  /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS|GENERATING|EXECUTING)/;
const TURN_NUMBER_PATTERN = /^turn-(\d+)$/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

export interface ColdStartSessionBaseline {
  updatedAtMs: number;
  initiallyActive: boolean;
  initialBytes: number;
}

interface SessionLifecycleState {
  seeded: boolean;
  /** Highest monotonically finalized `turn-<N>` number; -1 when none finalized yet. */
  watermarkTurnNumber: number;
  /** Length of the contiguous finalized prefix in `diskRanges`. */
  watermarkRangeCount: number;
  /** `range.id` at index `watermarkRangeCount - 1` for prefix stability verification. */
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
  now?: () => number;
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

export function parseTimestampMs(value?: string): number {
  if (!value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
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

function hasRangeTerminalEvidence(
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

function rangeTimestampMs(range: TurnRange): number {
  const completed = parseTimestampMs(range.completedAt);
  if (Number.isFinite(completed)) return completed;
  return parseTimestampMs(range.startedAt);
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

function advanceContiguousWatermark(
  state: SessionLifecycleState,
  diskRanges: readonly TurnRange[],
  prefixIntact: boolean,
): void {
  if (!prefixIntact) {
    // Re-anchor prefix length from turn numbers after a transcript rewrite/truncation.
    let count = 0;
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
    state.watermarkTailId = count > 0 ? diskRanges[count - 1].id : undefined;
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
  const now = options.now ?? Date.now;
  const maxSessions = options.maxSessions ?? MAX_TRACKED_LIFECYCLE_SESSIONS;
  const states = new Map<string, SessionLifecycleState>();
  const coldStartBaselines = new Map<string, ColdStartSessionBaseline>();
  let observeStartedAtMs: number | undefined;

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
      // Only bump numeric watermark when contiguous with prefix; otherwise park in set
      // until earlier ranges finalize so earlier turns are never skipped.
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
    advanceContiguousWatermark(state, diskRanges, prefixIntact);
    state.lastTerminalTurn = { turnId: range.id, type: terminalType };
  }

  function seedWatermarkFromRanges(
    state: SessionLifecycleState,
    diskRanges: readonly TurnRange[],
    messages: readonly Message[],
    maxCount = diskRanges.length,
  ): void {
    let contiguous = 0;
    let highestNum = state.watermarkTurnNumber;
    let tailId: string | undefined;
    let lastTerminal: SessionLifecycleState['lastTerminalTurn'];
    const limit = Math.min(maxCount, diskRanges.length);
    for (let i = 0; i < limit; i++) {
      const range = diskRanges[i];
      const isTrailingOverall = i === diskRanges.length - 1;
      const terminalType = mapTerminalRangeStatus(range.status);
      const isTerminal =
        terminalType !== undefined && hasRangeTerminalEvidence(range, messages, terminalType);
      // Only a live trailing turn that is still running/unanswered stays outside
      // the historical watermark; all earlier turns are already superseded.
      if (isTrailingOverall && !isTerminal) {
        break;
      }
      contiguous = i + 1;
      tailId = range.id;
      const num = parseTurnNumber(range.id);
      if (num !== undefined && num > highestNum) highestNum = num;
      if (isTerminal) lastTerminal = { turnId: range.id, type: terminalType };
    }
    state.watermarkRangeCount = contiguous;
    state.watermarkTailId = tailId;
    state.watermarkTurnNumber = highestNum;
    state.activeStartedTurns.clear();
    state.terminalAfterWatermark.clear();
    if (lastTerminal) state.lastTerminalTurn = lastTerminal;
    state.seeded = true;
  }

  function seedColdStartBaselines(
    entries: ReadonlyMap<string, ColdStartSessionBaseline>,
    startedAtMs = now(),
  ): void {
    if (observeStartedAtMs === undefined) {
      observeStartedAtMs = startedAtMs;
    }
    for (const [nativeId, baseline] of entries) {
      if (!coldStartBaselines.has(nativeId)) {
        coldStartBaselines.set(nativeId, baseline);
      }
    }
    trimBoundedMap(coldStartBaselines, maxSessions);
  }

  function seedSessionBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ): void {
    const state = touchState(nativeId);
    if (state.seeded) return;
    const diskRanges = baseSnapshot.ranges.filter((range) => !isPendingTurnId(range.id));
    seedWatermarkFromRanges(state, diskRanges, baseSnapshot.messages);
  }

  function needsColdStartPrefixBaseline(
    nativeId: string,
    snapshotBytes: number,
  ): number | undefined {
    const state = states.get(nativeId);
    if (state?.seeded) return undefined;
    const coldMeta = coldStartBaselines.get(nativeId);
    if (!coldMeta || coldMeta.initialBytes <= 0) return undefined;
    return snapshotBytes > coldMeta.initialBytes ? coldMeta.initialBytes : undefined;
  }

  function countHistoricalRangesFallback(
    diskRanges: readonly TurnRange[],
    coldMeta: ColdStartSessionBaseline | undefined,
  ): number {
    if (observeStartedAtMs === undefined) return diskRanges.length;
    const cutoff =
      coldMeta && Number.isFinite(coldMeta.updatedAtMs)
        ? Math.max(observeStartedAtMs, coldMeta.updatedAtMs)
        : observeStartedAtMs;
    // Keep any suffix of turns whose timestamp proves creation at/after observe() started.
    let firstNewIdx = diskRanges.length;
    while (firstNewIdx > 0) {
      const candidate = diskRanges[firstNewIdx - 1];
      const ts = rangeTimestampMs(candidate);
      if (Number.isFinite(ts) && ts >= cutoff) {
        firstNewIdx--;
      } else {
        break;
      }
    }
    return firstNewIdx;
  }

  function seedInitialStateOnReconcile(
    state: SessionLifecycleState,
    input: ReconcileTurnInput,
    diskRanges: readonly TurnRange[],
  ): void {
    const coldMeta = coldStartBaselines.get(input.nativeId);
    const { messages, bytes } = input.snapshot;
    if (coldMeta) {
      if (bytes <= coldMeta.initialBytes) {
        // No new bytes written since cold start: every already-terminal range on disk
        // (whether cold-start summary said IDLE or RUNNING) is historical and must never replay.
        seedWatermarkFromRanges(state, diskRanges, messages);
        return;
      }
      if (coldMeta.initialBytes === 0) {
        // Transcript file did not exist at cold start -> empty historical watermark.
        seedWatermarkFromRanges(state, [], messages);
        return;
      }
      // Fallback when caller did not pre-seed from initialBytes prefix: partition by timestamp.
      const histCount = countHistoricalRangesFallback(diskRanges, coldMeta);
      seedWatermarkFromRanges(state, diskRanges, messages, histCount);
      return;
    }

    // Session was absent from cold-start catalog (or cold-start baseline unavailable).
    if (observeStartedAtMs === undefined) {
      seedWatermarkFromRanges(state, diskRanges, messages);
      return;
    }
    const histCount = countHistoricalRangesFallback(diskRanges, undefined);
    seedWatermarkFromRanges(state, diskRanges, messages, histCount);
  }

  function reconcile(input: ReconcileTurnInput): NativeTransition[] {
    const state = touchState(input.nativeId);
    const blocking = isSessionBlockingTerminal(input);
    const diskRanges = input.snapshot.ranges.filter((range) => !isPendingTurnId(range.id));

    if (!state.seeded) {
      seedInitialStateOnReconcile(state, input, diskRanges);
    }

    const prefixIntact =
      state.watermarkRangeCount === 0 ||
      (state.watermarkRangeCount <= diskRanges.length &&
        diskRanges[state.watermarkRangeCount - 1]?.id === state.watermarkTailId);
    if (!prefixIntact) {
      advanceContiguousWatermark(state, diskRanges, false);
    }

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

    const startIdx = prefixIntact ? state.watermarkRangeCount : 0;
    for (let i = startIdx; i < diskRanges.length; i++) {
      const range = diskRanges[i];
      if (isRangeAlreadyTerminal(state, range, i, prefixIntact)) continue;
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

      recordTerminalAt(state, range, terminalType, diskRanges, prefixIntact);
      transitions.push({ type: terminalType, turnId: range.id });
    }

    return transitions;
  }

  function clear(): void {
    states.clear();
    coldStartBaselines.clear();
    observeStartedAtMs = undefined;
  }

  return {
    seedColdStartBaselines,
    seedSessionBaseline,
    needsColdStartPrefixBaseline,
    reconcile,
    clear,
    trackedSessionCount: () => states.size,
  };
}

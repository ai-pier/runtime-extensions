import type { Activity, Message, NativeTransition } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import type { StoredSession, TranscriptSnapshot, TurnRange } from './store.ts';

export const MAX_TRACKED_LIFECYCLE_SESSIONS = 2048;
export const MAX_EMITTED_TURNS_PER_SESSION = 512;

const BLOCKING_NATIVE_STATUS_PATTERN = /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS)/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

export interface ColdStartSessionBaseline {
  updatedAtMs: number;
  initiallyActive: boolean;
  initialBytes: number;
}

interface SessionLifecycleState {
  seeded: boolean;
  wasActive: boolean;
  managedTurnInFlight: boolean;
  knownTerminalTurns: Set<string>;
  startedTurnIds: Set<string>;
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
  maxTurnsPerSession?: number;
}

function isPendingTurnId(turnId: string): boolean {
  return turnId.startsWith('pending-');
}

export function parseTimestampMs(value?: string): number {
  if (!value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function trimBoundedSet<T>(set: Set<T>, maxSize: number): void {
  if (set.size <= maxSize) return;
  for (const item of set) {
    set.delete(item);
    if (set.size <= maxSize) break;
  }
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

export function createAppTurnLifecycle(options: AppTurnLifecycleOptions = {}) {
  const now = options.now ?? Date.now;
  const maxSessions = options.maxSessions ?? MAX_TRACKED_LIFECYCLE_SESSIONS;
  const maxTurnsPerSession = options.maxTurnsPerSession ?? MAX_EMITTED_TURNS_PER_SESSION;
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
      wasActive: false,
      managedTurnInFlight: false,
      knownTerminalTurns: new Set(),
      startedTurnIds: new Set(),
    };
    states.set(nativeId, state);
    trimBoundedMap(states, maxSessions);
    return state;
  }

  function rememberTerminal(state: SessionLifecycleState, turnId: string): void {
    state.knownTerminalTurns.add(turnId);
    trimBoundedSet(state.knownTerminalTurns, maxTurnsPerSession);
  }

  function rememberStarted(state: SessionLifecycleState, turnId: string): void {
    state.startedTurnIds.add(turnId);
    trimBoundedSet(state.startedTurnIds, maxTurnsPerSession);
  }

  function seedFromRanges(
    state: SessionLifecycleState,
    ranges: readonly TurnRange[],
    messages: readonly Message[],
    excludeLast = false,
  ): void {
    const limit = excludeLast ? Math.max(0, ranges.length - 1) : ranges.length;
    for (let i = 0; i < limit; i++) {
      const range = ranges[i];
      if (isPendingTurnId(range.id)) continue;
      const terminalType = mapTerminalRangeStatus(range.status);
      if (terminalType && hasRangeTerminalEvidence(range, messages, terminalType)) {
        rememberTerminal(state, range.id);
      }
    }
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

  function recordStarted(
    nativeId: string,
    turnId: string,
    baseSnapshot?: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ): NativeTransition | undefined {
    const state = touchState(nativeId);
    if (!state.seeded) {
      if (baseSnapshot) {
        seedFromRanges(state, baseSnapshot.ranges, baseSnapshot.messages, false);
      }
      state.seeded = true;
    }
    state.wasActive = true;
    state.managedTurnInFlight = true;
    if (state.startedTurnIds.has(turnId)) return undefined;
    rememberStarted(state, turnId);
    return { type: 'turn.started', turnId };
  }

  function seedInitialStateOnReconcile(
    state: SessionLifecycleState,
    input: ReconcileTurnInput,
    diskRanges: readonly TurnRange[],
    blocking: boolean,
  ): boolean {
    const coldMeta = coldStartBaselines.get(input.nativeId);
    const { messages, bytes } = input.snapshot;
    if (coldMeta) {
      if (!blocking) {
        if (!coldMeta.initiallyActive) {
          const last = diskRanges.at(-1);
          const lastTs = last ? rangeTimestampMs(last) : Number.NaN;
          if (
            bytes > coldMeta.initialBytes &&
            observeStartedAtMs !== undefined &&
            last !== undefined &&
            Number.isFinite(lastTs) &&
            lastTs >= observeStartedAtMs
          ) {
            seedFromRanges(state, diskRanges, messages, true);
            state.seeded = true;
            state.wasActive = false;
            return false;
          }
          seedFromRanges(state, diskRanges, messages, false);
          state.seeded = true;
          state.wasActive = false;
          return true;
        }
        // Session was already running at cold start and has now finished.
        seedFromRanges(state, diskRanges, messages, true);
        state.seeded = true;
        state.wasActive = true;
        return false;
      }
      if (!coldMeta.initiallyActive) {
        // Transitioned from cold-start idle into active: preserve any new trailing turn.
        const last = diskRanges.at(-1);
        const lastIsNewOrActive =
          last !== undefined &&
          (bytes > coldMeta.initialBytes ||
            mapTerminalRangeStatus(last.status) === undefined ||
            !hasRangeTerminalEvidence(
              last,
              messages,
              mapTerminalRangeStatus(last.status) ?? 'turn.completed',
            ) ||
            (Number.isFinite(coldMeta.updatedAtMs) &&
              parseTimestampMs(last.startedAt) > coldMeta.updatedAtMs));
        seedFromRanges(state, diskRanges, messages, lastIsNewOrActive);
      } else {
        seedFromRanges(state, diskRanges, messages, true);
      }
      state.seeded = true;
      state.wasActive = true;
      return false;
    }

    if (blocking) {
      seedFromRanges(state, diskRanges, messages, true);
      state.seeded = true;
      state.wasActive = true;
      return false;
    }

    // Newly discovered session that is already idle: only emit for turns created after observe().
    const last = diskRanges.at(-1);
    const lastTs = last ? rangeTimestampMs(last) : Number.NaN;
    if (
      observeStartedAtMs !== undefined &&
      last !== undefined &&
      Number.isFinite(lastTs) &&
      lastTs >= observeStartedAtMs
    ) {
      seedFromRanges(state, diskRanges, messages, true);
      state.seeded = true;
      state.wasActive = false;
      return false;
    }

    seedFromRanges(state, diskRanges, messages, false);
    state.seeded = true;
    state.wasActive = false;
    return true;
  }

  function reconcile(input: ReconcileTurnInput): NativeTransition[] {
    const state = touchState(input.nativeId);
    const blocking = isSessionBlockingTerminal(input);
    const diskRanges = input.snapshot.ranges.filter((range) => !isPendingTurnId(range.id));

    if (!state.seeded) {
      const baselineOnly = seedInitialStateOnReconcile(state, input, diskRanges, blocking);
      if (baselineOnly) return [];
    }

    const transitions: NativeTransition[] = [];
    const { messages } = input.snapshot;

    if (blocking) {
      // Earlier turns truncated by a newer user turn may already be terminal,
      // but the trailing active turn must never emit a terminal transition yet.
      for (let i = 0; i < diskRanges.length - 1; i++) {
        const range = diskRanges[i];
        if (state.knownTerminalTurns.has(range.id)) continue;
        const terminalType = mapTerminalRangeStatus(range.status);
        if (!terminalType || !hasRangeTerminalEvidence(range, messages, terminalType)) continue;
        rememberTerminal(state, range.id);
        transitions.push({ type: terminalType, turnId: range.id });
      }

      const last = diskRanges.at(-1);
      if (
        !state.managedTurnInFlight &&
        last !== undefined &&
        !state.knownTerminalTurns.has(last.id) &&
        !state.startedTurnIds.has(last.id)
      ) {
        rememberStarted(state, last.id);
        transitions.push({ type: 'turn.started', turnId: last.id });
      }
      state.wasActive = true;
      return transitions;
    }

    let hasUnfinishedRange = false;
    for (const range of diskRanges) {
      if (state.knownTerminalTurns.has(range.id)) continue;
      const terminalType = mapTerminalRangeStatus(range.status);
      if (!terminalType || !hasRangeTerminalEvidence(range, messages, terminalType)) {
        hasUnfinishedRange = true;
        continue;
      }
      rememberTerminal(state, range.id);
      transitions.push({ type: terminalType, turnId: range.id });
    }

    if (transitions.length > 0 || !hasUnfinishedRange) {
      state.wasActive = false;
      state.managedTurnInFlight = false;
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
    recordStarted,
    reconcile,
    clear,
    trackedSessionCount: () => states.size,
  };
}

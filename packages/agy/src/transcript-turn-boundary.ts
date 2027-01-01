import type { StepStatus } from '@ai-pier/core';
import type { RawTranscriptRow } from './transcript.ts';

export interface TurnBoundaryState {
  afterFinal: boolean;
}

export type TurnBoundaryKind = 'user' | 'system-wakeup';

export interface TurnBoundaryDecision {
  boundary?: TurnBoundaryKind;
  next: TurnBoundaryState;
}

export interface ProvedTurnBoundary {
  lineIndex: number;
  kind: TurnBoundaryKind;
  beforeState: TurnBoundaryState;
}

export const INITIAL_TURN_BOUNDARY_STATE: TurnBoundaryState = Object.freeze({
  afterFinal: false,
});

/** Strip any collision disambiguation suffix (`turn-168#2` -> `turn-168`). */
export function baseTurnIdOf(turnId: string): string {
  const hashIdx = turnId.indexOf('#');
  return hashIdx > 0 ? turnId.slice(0, hashIdx) : turnId;
}

/**
 * Allocate a strictly unique turn ID within a single transcript projection.
 * Normal monotonic step indices keep their exact `turn-<stepIndex>` ID; rare
 * native transcripts with duplicated `step_index` values disambiguate repeat
 * occurrences deterministically (`turn-168#2`, `turn-168#3`, ...).
 */
export function allocateUniqueTurnId(baseTurnId: string, usedCounts: Map<string, number>): string {
  const count = usedCounts.get(baseTurnId) ?? 0;
  usedCounts.set(baseTurnId, count + 1);
  return count === 0 ? baseTurnId : `${baseTurnId}#${count + 1}`;
}

export function seedUsedTurnIdCounts(turnIds: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of turnIds) {
    const base = baseTurnIdOf(id);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return counts;
}

export function stepStatusFromTranscript(
  status: string | undefined,
  exitCode?: number,
  output?: string,
): StepStatus {
  const upper = (status ?? '').trim().toUpperCase();
  if (
    upper === 'RUNNING' ||
    upper === 'IN_PROGRESS' ||
    upper === 'PENDING' ||
    upper === 'GENERATING' ||
    upper === 'EXECUTING'
  ) {
    return 'running';
  }
  if (upper === 'CANCELLED' || upper === 'CANCELED' || upper === 'INTERRUPTED') {
    return 'interrupted';
  }
  if (upper === 'ERROR' || upper === 'FAILED') return 'failed';
  if (exitCode !== undefined && exitCode !== 0) return 'failed';
  if (output && /^Encountered error\b/i.test(output.trim())) return 'failed';
  if (upper === 'DONE' || upper === 'COMPLETED' || upper === 'SUCCESS') return 'completed';
  return 'unknown';
}

export function isUserBoundaryRow(row: RawTranscriptRow): boolean {
  return row.type === 'USER_INPUT' || row.source === 'USER_EXPLICIT';
}

function hasNonEmptyToolCalls(row: RawTranscriptRow): boolean {
  return Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
}

function hasNonEmptyContent(row: RawTranscriptRow): boolean {
  return typeof row.content === 'string' && row.content.trim().length > 0;
}

/**
 * Pure turn-boundary state machine derived solely from persisted JSONL rows.
 *
 * Rules:
 * 1. `USER_INPUT` or `source === 'USER_EXPLICIT'` -> boundary `'user'`, `afterFinal = false`
 * 2. `PLANNER_RESPONSE` with non-empty `tool_calls` -> no boundary, `afterFinal = false`
 * 3. `PLANNER_RESPONSE` without `tool_calls`, terminal completed status, and non-empty text ->
 *    no boundary, `afterFinal = true`
 * 4. Other `PLANNER_RESPONSE` (running/failed/cancelled/thinking-only/empty) -> `afterFinal = false`
 * 5. `GENERIC` -> no boundary, `afterFinal = false`
 * 6. `row.type === 'SYSTEM_MESSAGE'` when `afterFinal === true` -> boundary `'system-wakeup'`, `afterFinal = false`
 * 7. `row.type === 'SYSTEM_MESSAGE'` when `afterFinal === false` -> no boundary, `afterFinal = false`
 * 8. Metadata / non-execution rows -> preserve current state unchanged
 */
export function advanceTurnBoundary(
  state: TurnBoundaryState,
  row: RawTranscriptRow,
): TurnBoundaryDecision {
  if (isUserBoundaryRow(row)) {
    return { boundary: 'user', next: { afterFinal: false } };
  }

  if (row.type === 'PLANNER_RESPONSE') {
    if (hasNonEmptyToolCalls(row)) {
      return { next: { afterFinal: false } };
    }
    if (stepStatusFromTranscript(row.status) === 'completed' && hasNonEmptyContent(row)) {
      return { next: { afterFinal: true } };
    }
    return { next: { afterFinal: false } };
  }

  if (row.type === 'GENERIC') {
    return { next: { afterFinal: false } };
  }

  if (row.type === 'SYSTEM_MESSAGE') {
    if (state.afterFinal) {
      return { boundary: 'system-wakeup', next: { afterFinal: false } };
    }
    return { next: { afterFinal: false } };
  }

  return { next: state };
}

/**
 * A row whose outcome resets/determines `afterFinal` independently of earlier history.
 * Any `SYSTEM_MESSAGE` appearing after the first anchor row in a truncated tail window
 * has a mathematically proven `beforeState`.
 */
export function isTurnBoundaryStateAnchor(row: RawTranscriptRow): boolean {
  return isUserBoundaryRow(row) || row.type === 'PLANNER_RESPONSE' || row.type === 'GENERIC';
}

/**
 * Discover all provably valid turn boundaries within a contiguous slice of transcript rows.
 * When `fromFileStart` is false, scanning begins at the first state-anchor row so no
 * `SYSTEM_MESSAGE` with an unproven prior state is misclassified.
 */
export function findProvedTurnBoundaries(
  rows: readonly RawTranscriptRow[],
  fromFileStart: boolean,
): ProvedTurnBoundary[] {
  let startIdx = 0;
  if (!fromFileStart) {
    startIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (isTurnBoundaryStateAnchor(rows[i])) {
        startIdx = i;
        break;
      }
    }
    if (startIdx < 0) return [];
  }

  const boundaries: ProvedTurnBoundary[] = [];
  let state: TurnBoundaryState = INITIAL_TURN_BOUNDARY_STATE;
  for (let i = startIdx; i < rows.length; i++) {
    const beforeState = state;
    const decision = advanceTurnBoundary(beforeState, rows[i]);
    if (decision.boundary) {
      boundaries.push({ lineIndex: i, kind: decision.boundary, beforeState });
    }
    state = decision.next;
  }
  return boundaries;
}

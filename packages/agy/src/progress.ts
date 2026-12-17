import type {
  Activity,
  DetailReadOptions,
  HistoryObservationRequest,
  Message,
} from '@ai-pier/core';
import { isStepsPlan } from '@ai-pier/core/timeline';
import {
  projectSnapshot,
  type TranscriptSnapshot,
  type TurnRange,
} from '@ai-pier/adapter-acp/core';

export function runningRange(range: TurnRange): TurnRange {
  if (range.status === 'running') return range;
  return { ...range, status: 'running', revision: `${range.revision}:running` };
}

/** A native writer can still be running after an intermediate reply.
 * Keep its activity overlay out of the cached transcript. */
export function alignActiveTurnRanges(
  snapshot: TranscriptSnapshot,
  activity: Pick<Activity, 'state'>,
): TranscriptSnapshot {
  const last = snapshot.ranges.at(-1);
  if (activity.state !== 'running' || !last || last.status === 'running') return snapshot;
  return { ...snapshot, ranges: [...snapshot.ranges.slice(0, -1), runningRange(last)] };
}

export function projectAgySnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  activity: Activity,
  selection?: DetailReadOptions | { observe: HistoryObservationRequest },
) {
  return projectSnapshot(nativeId, alignActiveTurnRanges(snapshot, activity), activity, selection);
}

/** ACP may include extra native plan events. Match persisted calls in order,
 * so a repeated checklist cannot rewind the boundary and reopen older work. */
export function unpersistedPlans(live: readonly Message[], persisted: readonly Message[]) {
  const plans = live.filter(isStepsPlan);
  if (!plans.length) return [];
  const keys = plans.map((plan) => JSON.stringify(plan.presentation.steps));
  let cursor = 0;
  for (const message of persisted) {
    if (!isStepsPlan(message)) continue;
    const key = JSON.stringify(message.presentation.steps);
    const match = keys.indexOf(key, cursor);
    if (match < 0) continue;
    cursor = match + 1;
    // A tool call and its corresponding native ACP plan may report the same change.
    while (keys[cursor] === key) cursor++;
    if (cursor === plans.length) break;
  }
  return plans.slice(cursor);
}

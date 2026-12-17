import type {
  Activity,
  DetailReadOptions,
  HistoryObservationRequest,
  Message,
} from '@ai-pier/core';
import { isStepsPlan } from '@ai-pier/core/timeline';
import { projectSnapshot, type TranscriptSnapshot } from '@ai-pier/adapter-acp/core';

export function projectAgySnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  activity: Activity,
  selection?: DetailReadOptions | { observe: HistoryObservationRequest },
) {
  const { ranges } = snapshot;
  const last = ranges.at(-1);
  // DONE on a planner/tool row describes that step. The native writer still
  // owns the turn until its answer or a terminal session state arrives.
  if (
    activity.state === 'running' &&
    last?.status === 'completed' &&
    snapshot.messages[last.end - 1]?.phase !== 'final_answer'
  ) {
    const { completedAt: _completedAt, ...turn } = last;
    snapshot = {
      ...snapshot,
      ranges: [
        ...ranges.slice(0, -1),
        { ...turn, status: 'running', revision: last.revision + ':running' },
      ],
    };
  }
  return projectSnapshot(nativeId, snapshot, activity, selection);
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

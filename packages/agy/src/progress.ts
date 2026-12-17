import type { Activity, Message, StepStatus } from '@ai-pier/core';
import { isStepsPlan } from '@ai-pier/core/timeline';

type Focus = NonNullable<Activity['focus']>;
export type TurnFocus = Focus & { turnId: string; position: number };
export type ProgressItem = Message | { turnId: string; focus: Focus };

// Both projections start at the user input. Count accepted calls in native order,
// independently of text (the same phase can occur more than once).
export function advanceFocus(
  previous: TurnFocus | undefined,
  turnId: string,
  phase: Focus,
): TurnFocus {
  return { ...phase, turnId, position: previous?.turnId === turnId ? previous.position + 1 : 1 };
}

export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

export function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const token =
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  switch (token) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'success':
      return 'completed';
    case 'skipped':
    case 'skip':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted':
      return 'cancelled';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'queued':
    default:
      return 'pending';
  }
}

export function parsePlanSteps(rawSteps: unknown): PlanStep[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const text = [item.title, item.text, item.content, item.step]
      .find((field): field is string => typeof field === 'string' && !!field.trim())
      ?.trim();
    if (!text) return [];
    return [{ text, status: normalizePlanStatus(item.status) }];
  });
}

// A failed or malformed call remains a normal inspectable tool, including its body.
export function parseProgress(
  name: string,
  args: Record<string, unknown>,
  status: StepStatus,
  title?: string,
) {
  if (status === 'failed' || status === 'interrupted') return;
  for (const candidate of [name, title]) {
    const tool = candidate?.trim().split(/[.:]/).at(-1);
    if (tool === 'update_focus' && typeof args.focus === 'string') {
      const text = args.focus.trim();
      if (text) return { kind: 'focus' as const, text };
    }
    if (tool === 'update_steps') {
      const steps = parsePlanSteps(args.steps);
      if (steps.length) return { kind: 'plan' as const, steps };
    }
  }
}

/** ACP updates replace the original call slot. Only project the final value of
 * each slot, so a late failure retracts its focus without reordering calls. */
export function projectAcpItems(items: readonly ProgressItem[], currentTurnId: string) {
  const messages: Message[] = [];
  let focus: TurnFocus | undefined;
  const lastToolIndexByTurn = new Map<string, number>();
  for (const item of items) {
    if ('focus' in item) {
      if (item.turnId === currentTurnId) focus = advanceFocus(focus, item.turnId, item.focus);
      lastToolIndexByTurn.set(item.turnId, messages.length);
      continue;
    }
    if (item.turnId && (item.presentation?.kind === 'tool' || item.presentation?.kind === 'plan')) {
      lastToolIndexByTurn.set(item.turnId, messages.length);
    }
    messages.push(item);
  }
  // Text preceding a tool (including a hidden focus change) is commentary.
  for (const [index, msg] of messages.entries()) {
    if (msg.nativeType !== 'agentMessage' || msg.phase === 'commentary') continue;
    const lastTool = msg.turnId ? lastToolIndexByTurn.get(msg.turnId) : undefined;
    msg.phase = lastTool !== undefined && index < lastTool ? 'commentary' : 'final_answer';
  }
  return { messages, focus };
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

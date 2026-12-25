import type { Activity, Message, StepStatus } from '@ai-pier/core';
import type { AcpSessionUpdate } from './protocol.ts';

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

function toolName(name: string | undefined) {
  return name?.trim().split(/[.:]/).at(-1);
}

export function isUpdateStepsName(name: string | undefined) {
  return toolName(name) === 'update_steps';
}

export function recordLiveUpdate(update: AcpSessionUpdate, receivedAt: string): AcpSessionUpdate {
  const kind = update.sessionUpdate;
  return kind === 'tool_call' || kind === 'tool_call_update' ? { ...update, receivedAt } : update;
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
    if (toolName(candidate) === 'update_focus' && typeof args.focus === 'string') {
      const text = args.focus.trim();
      if (text) return { kind: 'focus' as const, text };
    }
    if (isUpdateStepsName(candidate)) {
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
    if (
      item.turnId &&
      (item.presentation?.kind === 'tool' ||
        item.presentation?.kind === 'plan' ||
        item.presentation?.kind === 'questions')
    ) {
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

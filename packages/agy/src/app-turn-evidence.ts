import type { Activity, Message } from '@ai-pier/core';
import type { StoredSession, TranscriptSnapshot, TurnRange } from './store.ts';

const BLOCKING_NATIVE_STATUS_PATTERN =
  /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS|GENERATING|EXECUTING)/;
const TURN_NUMBER_PATTERN = /^turn-(\d+)$/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

export interface TerminalContext {
  session: Pick<StoredSession, 'nativeId' | 'nativeStatus' | 'notFullyIdle'>;
  writers: ReadonlySet<string>;
  activity: Pick<Activity, 'state' | 'waiting'>;
  hasPendingTurn: boolean;
  hasSettledFinalAnswer: boolean;
}

export function isPendingTurnId(turnId: string): boolean {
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

export function hasWaiting(activity: Pick<Activity, 'waiting'>): boolean {
  return Array.isArray(activity.waiting) && activity.waiting.length > 0;
}

export function isSessionBlockingTerminal(ctx: TerminalContext): boolean {
  if (ctx.hasPendingTurn) return true;
  if (isActivityBlockingTerminal(ctx.activity)) return true;
  if (isNativeStatusActive(ctx.session.nativeStatus)) return true;
  if (ctx.session.notFullyIdle === true) {
    const backgroundOnly =
      ctx.session.nativeStatus === 'CASCADE_RUN_STATUS_IDLE' &&
      ctx.activity.state === 'idle' &&
      hasWaiting(ctx.activity) &&
      ctx.hasSettledFinalAnswer;
    return !backgroundOnly;
  }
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

function isTerminalFinalAnswer(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    message.presentation?.kind !== 'reasoning' &&
    message.presentation?.kind !== 'plan' &&
    message.presentation?.kind !== 'notice' &&
    message.presentation?.kind !== 'tool' &&
    (message.phase === 'final_answer' ||
      (message.phase === undefined && message.nativeType !== 'thinking'))
  );
}

function isSettledFinalAnswerMessage(message: Message): boolean {
  return (
    !message.provisional &&
    message.role === 'assistant' &&
    message.phase === 'final_answer' &&
    message.text.trim().length > 0 &&
    message.presentation?.kind !== 'reasoning' &&
    message.presentation?.kind !== 'plan' &&
    message.presentation?.kind !== 'notice' &&
    message.presentation?.kind !== 'tool'
  );
}

/**
 * Determine whether a persisted turn range has a settled, non-provisional
 * `final_answer` with non-empty text and no subsequent unsettled execution
 * evidence after it.
 */
export function hasRangeSettledFinalAnswer(
  range: TurnRange,
  messages: readonly Message[],
): boolean {
  if (range.status !== 'completed') return false;
  let settled = false;
  for (let i = range.start; i < range.end && i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.provisional) continue;
    if (isSettledFinalAnswerMessage(message)) {
      settled = true;
      continue;
    }
    if (message.role !== 'user') {
      // Any execution output / tool / commentary / reasoning / notice after a
      // final answer invalidates settled status until another final answer lands.
      settled = false;
    }
  }
  return settled;
}

/**
 * Inspect the real persisted trailing turn (excluding `pending-*` overlays)
 * to determine whether the main turn has a settled `final_answer`.
 */
export function hasTrailingSettledFinalAnswer(
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
): boolean {
  for (let i = snapshot.ranges.length - 1; i >= 0; i--) {
    const range = snapshot.ranges[i];
    if (isPendingTurnId(range.id)) continue;
    return hasRangeSettledFinalAnswer(range, snapshot.messages);
  }
  return false;
}

export function hasRangeTerminalEvidence(
  range: TurnRange,
  messages: readonly Message[],
  type: TerminalTurnTransitionType,
  options?: { isTrailing?: boolean },
): boolean {
  const isTrailing = options?.isTrailing !== false;
  let hasNonUserOutput = false;
  let hasTrailingRunningTool = false;
  for (let i = range.start; i < range.end && i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.provisional) continue;
    // A systemWakeup notice only marks the start of a background-triggered turn
    // and never counts as completed turn output evidence.
    if (message.nativeType === 'systemWakeup') continue;
    if (message.presentation?.kind === 'tool' && message.presentation.status === 'running') {
      hasNonUserOutput = true;
      hasTrailingRunningTool = true;
      continue;
    }
    if (message.role !== 'user') {
      hasNonUserOutput = true;
      // Append-only Agy App JSONL keeps status='RUNNING' on backgrounded tool steps
      // (run_command / schedule / invoke_subagent) even after the task completes.
      // A subsequent non-provisional final assistant answer proves the turn settled.
      if (isTerminalFinalAnswer(message)) {
        hasTrailingRunningTool = false;
      }
    }
  }
  if (type === 'turn.completed' && isTrailing && hasTrailingRunningTool) return false;
  if (type === 'turn.failed' || type === 'turn.interrupted') return true;
  return hasNonUserOutput || range.completedAt !== undefined;
}

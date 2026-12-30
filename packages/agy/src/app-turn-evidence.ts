import type { Activity, Message } from '@ai-pier/core';
import { isNativeSessionRunning } from './app-overlay.ts';
import type { StoredSession, TurnRange } from './store.ts';

const BLOCKING_NATIVE_STATUS_PATTERN =
  /(?:RUNNING|WAITING|APPROVAL|INPUT|PENDING|IN_PROGRESS|GENERATING|EXECUTING)/;
const TURN_NUMBER_PATTERN = /^turn-(\d+)$/;

export type TerminalTurnTransitionType = 'turn.completed' | 'turn.failed' | 'turn.interrupted';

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

function isTerminalFinalAnswer(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    message.presentation?.kind !== 'reasoning' &&
    message.presentation?.kind !== 'plan' &&
    message.presentation?.kind !== 'notice' &&
    (message.phase === 'final_answer' ||
      (message.phase === undefined && message.nativeType !== 'thinking'))
  );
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

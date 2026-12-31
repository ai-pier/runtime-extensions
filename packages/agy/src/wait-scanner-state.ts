import { estimateStringBytes, estimateUnknownBytes } from './transcript-memory.ts';
import type { PendingTaskHint } from './wait-task-label.ts';

export interface OpenSubagent {
  id?: string;
  role?: string;
  typeName?: string;
  since?: string;
}

export interface OpenTask {
  id: string;
  label?: string;
  hasSummary?: boolean;
  since?: string;
}

export interface OpenTimer {
  key: string;
  prompt: string;
  durationSeconds?: number;
  since?: string;
  sinceMs?: number;
  backingTaskId?: string;
}

export interface PendingRawHint {
  call: { name?: string; args?: Record<string, unknown> };
  ordinal: number;
  extracted: boolean;
}

export interface PendingTaskStart {
  taskId: string;
  ordinal: number;
  content: string;
}

export interface WaitScannerState {
  sessionId?: string;
  ordinal: number;
  pendingInvokes: OpenSubagent[];
  pendingRawHints: PendingRawHint[];
  pendingTaskHints: PendingTaskHint[];
  pendingTaskStarts: PendingTaskStart[];
  subagents: Map<string, OpenSubagent>;
  tasks: Map<string, OpenTask>;
  openTimers: Map<string, OpenTimer>;
  scheduleSeq: number;
  taskListCallOrdinal?: number;
  lastScheduleOrdinal?: number;
  lastScheduleTimer?: OpenTimer;
}

export function estimateWaitScannerStateBytes(state: WaitScannerState): number {
  let bytes = 512 + estimateStringBytes(state.sessionId);
  for (const sub of state.pendingInvokes) {
    bytes +=
      128 +
      estimateStringBytes(sub.id) +
      estimateStringBytes(sub.role) +
      estimateStringBytes(sub.typeName) +
      estimateStringBytes(sub.since);
  }
  for (const raw of state.pendingRawHints) {
    bytes += 96 + estimateStringBytes(raw.call.name) + estimateUnknownBytes(raw.call.args);
  }
  for (const hint of state.pendingTaskHints) {
    bytes +=
      160 +
      estimateStringBytes(hint.toolSummary) +
      estimateStringBytes(hint.commandLine) +
      estimateStringBytes(hint.fallbackLabel);
    for (const fp of hint.matchFingerprints) bytes += estimateStringBytes(fp);
  }
  for (const start of state.pendingTaskStarts) {
    bytes += 96 + estimateStringBytes(start.taskId) + estimateStringBytes(start.content);
  }
  for (const [key, sub] of state.subagents) {
    bytes +=
      160 +
      estimateStringBytes(key) +
      estimateStringBytes(sub.role) +
      estimateStringBytes(sub.typeName) +
      estimateStringBytes(sub.since);
  }
  for (const [key, task] of state.tasks) {
    bytes +=
      160 +
      estimateStringBytes(key) +
      estimateStringBytes(task.label) +
      estimateStringBytes(task.since);
  }
  for (const [key, timer] of state.openTimers) {
    bytes +=
      192 +
      estimateStringBytes(key) +
      estimateStringBytes(timer.prompt) +
      estimateStringBytes(timer.since) +
      estimateStringBytes(timer.backingTaskId);
  }
  return bytes;
}

const TERMINAL_TRANSCRIPT_STEP_STATUSES = new Set([
  'DONE',
  'COMPLETED',
  'ERROR',
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'INTERRUPTED',
  'INVALID',
]);
const TASK_STEP_SUFFIX_RE = /\/task-(\d+)$/;
const STILL_RUNNING_NOTICE_RE =
  /(?:^|\bcontent=)\s*Background\s+(?:command|task|workflow)\s+is\s+still\s+running\b/i;

export function isTerminalTranscriptStepStatus(status: string | undefined): boolean {
  if (!status) return false;
  return TERMINAL_TRANSCRIPT_STEP_STATUSES.has(status.trim().toUpperCase());
}

export function extractTaskStepNumber(taskId: string): number | undefined {
  const match = TASK_STEP_SUFFIX_RE.exec(taskId);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * True when the `[Message]` segment starting at `senderMatchIndex` contains a
 * `NotificationTimeoutSeconds` progress reminder ("Background command is still
 * running after ...") rather than a terminal task completion receipt.
 */
export function isStillRunningSenderSegment(
  content: string,
  senderMatchIndex: number,
  terminalRe: RegExp,
): boolean {
  const nextBoundary = content.indexOf('\n[Message]', senderMatchIndex);
  const segment =
    nextBoundary === -1
      ? content.slice(senderMatchIndex)
      : content.slice(senderMatchIndex, nextBoundary);
  if (!STILL_RUNNING_NOTICE_RE.test(segment)) return false;
  terminalRe.lastIndex = 0;
  const hasTerminal = terminalRe.test(segment);
  terminalRe.lastIndex = 0;
  return !hasTerminal;
}

export function hasOpenTaskStepNeedleInBuffer(
  tasks: ReadonlyMap<string, OpenTask>,
  buf: Buffer,
): boolean {
  for (const id of tasks.keys()) {
    const stepNum = extractTaskStepNumber(id);
    if (stepNum !== undefined && buf.indexOf(String(stepNum)) !== -1) return true;
  }
  return false;
}

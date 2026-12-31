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

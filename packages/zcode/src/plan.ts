import type { Message } from '@ai-pier/core';
import { normalizePlanStepStatus, type ActivePlan } from '@ai-pier/core/timeline';
import { z } from 'zod';
import { decodeJson, type EntryRow, type todoRow } from './schema.ts';

export function projectPlan(
  nativeId: string,
  rows: z.infer<typeof todoRow>[],
): ActivePlan | undefined {
  if (!rows.length) return;
  return {
    messageId: `todo-${nativeId}`,
    exchangeId: `todo-${nativeId}`,
    text: 'Plan',
    steps: rows.map(({ content, status }) => ({
      text: content,
      status: normalizePlanStepStatus(status),
    })),
  };
}
// Session entries are historical display/configuration facts, not hooks to replay.
const displayTypes = new Set([
  'target_completion_verification',
  'runtime/bash_shell_selection',
  'runtime/model_selection',
  'runtime/execution_state',
  'runtime/user_input_auto_resolution',
  'runtime/workspace_checkpoint',
  'runtime/workspace_file_rewind',
]);
const displayData = z.record(z.string(), z.unknown());
export function projectEntry(row: EntryRow, turnId?: string): Message | undefined {
  if (!displayTypes.has(row.type)) return;
  const data = decodeJson(displayData, row.data, 'session entry');
  const text =
    typeof data.text === 'string'
      ? data.text
      : typeof data.summary === 'string'
        ? data.summary
        : JSON.stringify(data);
  return {
    id: `entry-${row.id}`,
    role: 'system',
    text,
    turnId,
    at: new Date(row.time_created).toISOString(),
    nativeType: `session_entry.${row.type}`,
    presentation: { kind: 'notice', title: row.type },
  };
}

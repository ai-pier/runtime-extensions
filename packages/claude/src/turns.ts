import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { TurnSummary } from '@ai-pier/core';
import { classifyMessage, type NativeMetadata } from './synthetic-messages.ts';
import { object, string } from './tool-step.ts';

/** SDK-selected rows with native facts restored by UUID within their own segment. */
export interface HistoryRow extends SessionMessage, NativeMetadata {
  timestamp?: string;
  history_gap?: boolean;
  isApiErrorMessage?: boolean;
  apiFailure?: string;
  endByte?: number;
  tool_result_meta?: {
    id: string;
    non_execution_kind?: string;
    call_ended?: string;
    input_invalid?: boolean;
    input_changed?: boolean;
    rewritten_by_plugin?: boolean;
  }[];
}

export const terminalStops = new Set([
  'end_turn',
  'stop_sequence',
  'max_tokens',
  'refusal',
  'model_context_window_exceeded',
]);

interface OpenTurn {
  id: string;
  startedAt: string;
  changedAt: string;
  compacted?: true;
}

/** Input owns turn identity. A late notification can open a display cycle in
 * selectExchanges, but does not by itself indicate a running native turn. */
export function projectTurns(rows: readonly HistoryRow[]) {
  const turns = new Map<string, TurnSummary>();
  const terminalEnds = new Map<string, number | undefined>();
  const pendingTools = new Set<string>();
  const inputs = new Map<HistoryRow, ReturnType<typeof classifyMessage>>();
  const turnIds: (string | undefined)[] = [];
  let current: TurnSummary | undefined;
  let openTurn: OpenTurn | undefined;
  let compacted: OpenTurn | undefined;
  for (const row of rows) {
    const { timestamp, uuid } = row;
    const input = row.type !== 'assistant' ? classifyMessage(row) : undefined;
    if (input) inputs.set(row, input);
    const child = row.parent_agent_id || row.parent_tool_use_id;
    if (row.history_gap) {
      current = openTurn = compacted = undefined;
    } else if (!child && row.type === 'user' && row.isCompactSummary) {
      if (openTurn && timestamp) openTurn.changedAt = timestamp;
      else if (timestamp)
        compacted = { id: uuid, startedAt: timestamp, changedAt: timestamp, compacted: true };
    } else if (!child && input?.isPrompt) {
      current = { id: uuid, status: 'incomplete', ...(timestamp && { startedAt: timestamp }) };
      turns.set(uuid, current);
      openTurn = timestamp ? { id: uuid, startedAt: timestamp, changedAt: timestamp } : undefined;
      compacted = undefined;
    } else if (!child && input?.interrupted) {
      if (current && current.id === openTurn?.id) {
        current.status = 'interrupted';
        terminalEnds.set(current.id, row.endByte);
        if (timestamp) current.completedAt = timestamp;
        pendingTools.delete(current.id);
      }
      openTurn = compacted = undefined;
    } else if (!child && row.type === 'assistant' && !row.is_meta) {
      const stop = string(object(row.message).stop_reason);
      if (terminalStops.has(stop ?? '') || row.isApiErrorMessage) {
        if (current) {
          current.status = row.isApiErrorMessage ? 'failed' : 'completed';
          // A background task can reopen a turn that already ended before observation began.
          if (!terminalEnds.has(current.id)) terminalEnds.set(current.id, row.endByte);
          if (timestamp) current.completedAt = timestamp;
          pendingTools.delete(current.id);
        }
        openTurn = compacted = undefined;
      } else {
        // A compacted prefix alone is not evidence of a continuation.
        openTurn ??= compacted;
        compacted = undefined;
        // A task wakeup may perform real work after a final answer. Only a
        // persisted tool stop can reopen that closed turn, never the notice.
        if (current && stop === 'tool_use') {
          pendingTools.add(current.id);
          current.status = 'incomplete';
          delete current.completedAt;
          if (!openTurn && timestamp)
            openTurn = { id: current.id, startedAt: timestamp, changedAt: timestamp };
        }
        if (openTurn && timestamp) openTurn.changedAt = timestamp;
      }
    } else if (
      !child &&
      openTurn &&
      timestamp &&
      input?.blocks.some((b) => b.type === 'tool_result')
    ) {
      openTurn.changedAt = timestamp;
    }
    turnIds.push(current?.id);
  }
  if (current && openTurn?.id === current.id) current.status = 'running';
  const unfinishedTurns = [...pendingTools].map((id) => ({ id, latest: id === current?.id }));
  return { turns, terminalEnds, turnIds, inputs, openTurn, unfinishedTurns };
}

export const latestOpenTurn = (rows: readonly HistoryRow[]) => projectTurns(rows).openTurn;
export const unfinishedTurns = (rows: readonly HistoryRow[]) => projectTurns(rows).unfinishedTurns;

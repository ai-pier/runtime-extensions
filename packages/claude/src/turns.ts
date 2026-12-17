import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { classifyMessage, type NativeMetadata } from './synthetic-messages.ts';
import { object, string } from './tool-step.ts';

/** SDK-selected rows with native facts restored by UUID within their own segment. */
export interface HistoryRow extends SessionMessage, NativeMetadata {
  timestamp?: string;
  history_gap?: boolean;
  isApiErrorMessage?: boolean;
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
  const turns: { id: string; lastStop?: string }[] = [];
  const inputs = new Map<HistoryRow, ReturnType<typeof classifyMessage>>();
  const turnIds: (string | undefined)[] = [];
  let current: (typeof turns)[number] | undefined;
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
      current = { id: uuid };
      turns.push(current);
      openTurn = timestamp ? { id: uuid, startedAt: timestamp, changedAt: timestamp } : undefined;
      compacted = undefined;
    } else if (!child && input?.interrupted) {
      openTurn = compacted = undefined;
    } else if (!child && row.type === 'assistant' && !row.is_meta) {
      const stop = string(object(row.message).stop_reason);
      if (current) current.lastStop = stop;
      if (terminalStops.has(stop ?? '') || row.isApiErrorMessage) {
        openTurn = compacted = undefined;
      } else {
        // A compacted prefix alone is not evidence of a continuation.
        openTurn ??= compacted;
        compacted = undefined;
        // A task wakeup may perform real work after a final answer. Only a
        // persisted tool stop can reopen that closed turn, never the notice.
        if (!openTurn && current && timestamp && stop === 'tool_use')
          openTurn = { id: current.id, startedAt: timestamp, changedAt: timestamp };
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
  const unfinishedTurns = turns.flatMap((turn, index) =>
    turn.lastStop === 'tool_use' ? [{ id: turn.id, latest: index === turns.length - 1 }] : [],
  );
  return { turnIds, inputs, openTurn, unfinishedTurns };
}

export const latestOpenTurn = (rows: readonly HistoryRow[]) => projectTurns(rows).openTurn;
export const unfinishedTurns = (rows: readonly HistoryRow[]) => projectTurns(rows).unfinishedTurns;

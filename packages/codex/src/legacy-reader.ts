import { open } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { PierError } from '@ai-pier/core';
import { recordPlanCall, recordPlanEvent, applyUpdatePlanOutput } from './legacy-plan.ts';
import {
  applyLegacyToolOutput,
  assistantTextHash,
  isRolloutTool,
  legacyToolCall,
  markRolloutTool,
  objectValue,
  recordedTime,
  validPhase,
  type LegacyItem,
} from './legacy-tools.ts';
import type { AssistantRecord, TurnFacts } from './legacy-projection.ts';
import { isUpdatePlanTool } from './plan.ts';
import { isChatAgentEvent } from './questions.ts';
import {
  captureRolloutFingerprint,
  isIgnorableRolloutLine,
  scanRolloutLines,
  verifyRolloutFingerprint,
  type RolloutFingerprint,
} from './rollout-scan.ts';

const diagnostics = channel('ai-pier.codex.legacy-history');

const LEGACY_ALLOWED_EVENTS = new Set([
  'task_started',
  'turn_started',
  'user_message',
  'agent_message',
  'plan_update',
  'task_complete',
  'turn_complete',
  'turn_aborted',
]);
const LEGACY_ALLOWED_RESPONSE_ITEMS = new Set([
  'function_call',
  'custom_tool_call',
  'function_call_output',
  'custom_tool_call_output',
]);

export interface LegacyScanState {
  identified: boolean;
  turnId: string;
  facts?: TurnFacts;
  emittedAssistant?: AssistantRecord;
  chat: number;
  byTurn: Map<string, TurnFacts>;
}

export interface LegacyHistorySnapshot {
  fingerprint?: RolloutFingerprint;
  state: LegacyScanState;
  turns: Map<string, TurnFacts>;
}

function createLegacyState(): LegacyScanState {
  return {
    identified: false,
    turnId: '',
    chat: 0,
    byTurn: new Map(),
  };
}

export async function readLegacyHistorySnapshot(
  file: string,
  nativeId: string,
  end: number,
  previous?: { fingerprint: RolloutFingerprint; state: LegacyScanState },
): Promise<LegacyHistorySnapshot> {
  if (!end) {
    const empty = createLegacyState();
    return { state: empty, turns: empty.byTurn };
  }
  // Consume only newline-terminated facts; the writer may still be appending a record.
  const handle = await open(file, 'r');
  try {
    let state: LegacyScanState;
    let startOffset = 0;
    let baseFingerprint: RolloutFingerprint | undefined;
    if (
      previous &&
      previous.state.identified &&
      end >= previous.fingerprint.completeOffset &&
      (await verifyRolloutFingerprint(handle, previous.fingerprint))
    ) {
      state = previous.state;
      startOffset = previous.fingerprint.completeOffset;
      baseFingerprint = previous.fingerprint;
    } else {
      state = createLegacyState();
    }

    const scannedOffset = await scanRolloutLines(handle, startOffset, end, (rawLine) => {
      if (!rawLine.length) return;
      if (
        state.identified &&
        !state.emittedAssistant &&
        isIgnorableRolloutLine(rawLine, LEGACY_ALLOWED_EVENTS, LEGACY_ALLOWED_RESPONSE_ITEMS)
      ) {
        return;
      }
      const rowText = rawLine.toString('utf8');
      if (!rowText.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rowText);
      } catch {
        // A torn or corrupt record must not discard every later fact in the rollout.
        diagnostics.publish({
          stage: 'legacy-record',
          code: 'invalid_json',
          bytes: rawLine.length,
        });
        return;
      }
      const record = objectValue(parsed);
      const p = objectValue(record?.payload);
      const previousAssistant = state.emittedAssistant;
      state.emittedAssistant = undefined;
      if (!state.identified) {
        if (record?.type !== 'session_meta' || p?.id !== nativeId) {
          throw new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);
        }
        state.identified = true;
        return;
      }
      if (!record || !p) return;
      if (
        (record.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) ||
        record.type === 'turn_context'
      ) {
        if (typeof p.turn_id === 'string' && p.turn_id !== state.turnId) {
          state.turnId = p.turn_id;
          state.chat = 0;
          const existing = state.byTurn.get(state.turnId) ?? {
            calls: new Map(),
            chat: [],
            plans: [],
            nextPlanEventSeq: 0,
          };
          state.facts = existing;
          state.byTurn.set(state.turnId, existing);
        }
        return;
      }
      if (!state.facts) return;
      if (record.type === 'event_msg') {
        if (p.type === 'user_message') {
          state.chat++;
          state.facts.chat.push({
            type: 'userMessage',
            clientId: typeof p.client_id === 'string' && p.client_id ? p.client_id : undefined,
            at: recordedTime(record.timestamp),
          });
        }
        // Async question events (`request_user_input_async`, `delivery: 'async'` with
        // structured `questions`) occupy the tool call's ordered slot, not a chatOffset.
        // Async message notifications (`send_message_to_user_async`, `delivery: 'async'`
        // without `questions`) project as ordinary RPC `agentMessage` chat slots, but have
        // no adjacent assistant `response_item`.
        if (isChatAgentEvent(p)) {
          state.chat++;
          if (typeof p.message === 'string') {
            const assistant: AssistantRecord = {
              type: 'agentMessage',
              at: recordedTime(record.timestamp),
              phase: validPhase(p.phase),
              textHash: assistantTextHash(p.message),
              ...(p.message.length === 0 && { empty: true }),
              ...(p.delivery === 'async' && { asyncDelivery: true }),
            };
            state.facts.chat.push(assistant);
            if (p.delivery !== 'async') {
              state.emittedAssistant = assistant;
            }
          }
        }
        if (p.type === 'plan_update') {
          const currentFacts = state.facts;
          recordPlanEvent(
            currentFacts.calls,
            currentFacts.plans,
            p,
            record.timestamp,
            state.chat,
            () => currentFacts.nextPlanEventSeq++,
          );
        }
        if (p.type === 'task_complete' || p.type === 'turn_complete' || p.type === 'turn_aborted') {
          state.turnId = '';
          state.chat = 0;
          state.facts = undefined;
        }
        return;
      }
      if (record.type !== 'response_item') return;
      if (
        previousAssistant &&
        p.type === 'message' &&
        p.role === 'assistant' &&
        Array.isArray(p.content)
      ) {
        // The adjacent event and persisted response are the two native message projections.
        if (typeof p.id === 'string' && p.id) previousAssistant.id = p.id;
        const phase = validPhase(p.phase);
        if (phase && !previousAssistant.phase) previousAssistant.phase = phase;
      }
      if (typeof p.call_id !== 'string') return;
      const item = legacyToolCall(p, record.timestamp);
      if (item) {
        if (isUpdatePlanTool(item.tool)) {
          recordPlanCall(state.facts.calls, state.facts.plans, item, state.chat);
        } else {
          state.facts.calls.set(item.id, { chatOffset: state.chat, item });
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const call = state.facts.calls.get(p.call_id);
        if (!call) return;
        const updated: LegacyItem = { ...call.item };
        if (isRolloutTool(call.item)) markRolloutTool(updated);
        applyLegacyToolOutput(updated, p, record.timestamp);
        if (isUpdatePlanTool(updated.tool)) {
          applyUpdatePlanOutput(updated, p, p.output, record.timestamp);
        }
        call.item = updated;
      }
    });

    const completeOffset = Math.max(startOffset, scannedOffset);
    const fingerprint = state.identified
      ? completeOffset > startOffset
        ? await captureRolloutFingerprint(handle, completeOffset)
        : baseFingerprint
      : undefined;
    return { fingerprint, state, turns: state.byTurn };
  } finally {
    await handle.close();
  }
}

export async function readLegacyHistory(
  file: string,
  nativeId: string,
  end: number,
): Promise<Map<string, TurnFacts>> {
  return (await readLegacyHistorySnapshot(file, nativeId, end)).turns;
}

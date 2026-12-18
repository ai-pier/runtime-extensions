import { createReadStream } from 'node:fs';
import { PierError } from '@ai-pier/core';
import { recordPlanCall, recordPlanEvent, applyUpdatePlanOutput } from './legacy-plan.ts';
import { applyLegacyToolOutput, legacyToolCall, objectValue, validPhase } from './legacy-tools.ts';
import type { AssistantRecord, TurnFacts } from './legacy-projection.ts';
import { isUpdatePlanTool } from './plan.ts';

export async function readLegacyHistory(file: string, nativeId: string, end: number) {
  const byTurn = new Map<string, TurnFacts>();
  if (!end) return byTurn;
  // Consume only newline-terminated facts; the writer may still be appending a record.
  const stream = createReadStream(file, { encoding: 'utf8', start: 0, end: end - 1 });
  let carry = '';
  let identified = false;
  let turnId = '';
  let facts: TurnFacts | undefined;
  let emittedAssistant: AssistantRecord | undefined;
  let chat = 0;
  for await (const chunk of stream) {
    const rows = (carry + chunk).split('\n');
    carry = rows.pop()!;
    for (const row of rows) {
      if (!row.trim()) continue;
      const record = objectValue(JSON.parse(row) as unknown);
      const p = objectValue(record?.payload);
      const previousAssistant = emittedAssistant;
      emittedAssistant = undefined;
      if (!identified) {
        if (record?.type !== 'session_meta' || p?.id !== nativeId)
          throw new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);
        identified = true;
        continue;
      }
      if (!record || !p) continue;
      if (
        (record.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) ||
        record.type === 'turn_context'
      ) {
        if (typeof p.turn_id === 'string' && p.turn_id !== turnId) {
          turnId = p.turn_id;
          chat = 0;
          facts = byTurn.get(turnId) ?? {
            calls: new Map(),
            assistant: [],
            plans: [],
            nextPlanEventSeq: 0,
          };
          byTurn.set(turnId, facts);
        }
        continue;
      }
      if (!facts) continue;
      if (record.type === 'event_msg') {
        if (p.type === 'user_message') chat++;
        // An async question event is synthesized from a tool call; it has no model message.
        // Its RPC card occupies the call's ordered slot, not a chatOffset of its own.
        if (p.type === 'agent_message' && p.delivery !== 'async') {
          chat++;
          if (typeof p.message === 'string') {
            emittedAssistant = { text: p.message, phase: validPhase(p.phase) };
            facts.assistant.push(emittedAssistant);
          }
        }
        if (p.type === 'plan_update') {
          const currentFacts = facts;
          recordPlanEvent(
            currentFacts.calls,
            currentFacts.plans,
            p,
            record.timestamp,
            chat,
            () => currentFacts.nextPlanEventSeq++,
          );
        }
        if (p.type === 'task_complete' || p.type === 'turn_complete' || p.type === 'turn_aborted') {
          turnId = '';
          chat = 0;
          facts = undefined;
        }
        continue;
      }
      if (record.type !== 'response_item') continue;
      if (
        previousAssistant &&
        p.type === 'message' &&
        p.role === 'assistant' &&
        Array.isArray(p.content)
      ) {
        // The adjacent event and persisted response are the two native message projections.
        const text = p.content
          .map((raw: unknown) => {
            const part = objectValue(raw);
            return part?.type === 'output_text' && typeof part.text === 'string' ? part.text : '';
          })
          .join('');
        if (text && text === previousAssistant.text) {
          if (typeof p.id === 'string' && p.id) previousAssistant.id = p.id;
          const phase = validPhase(p.phase);
          if (phase && !previousAssistant.phase) previousAssistant.phase = phase;
        }
      }
      if (typeof p.call_id !== 'string') continue;
      const item = legacyToolCall(p, record.timestamp);
      if (item) {
        if (isUpdatePlanTool(item.tool)) recordPlanCall(facts.calls, facts.plans, item, chat);
        else facts.calls.set(item.id, { chatOffset: chat, item });
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const call = facts.calls.get(p.call_id);
        if (!call) continue;
        applyLegacyToolOutput(call.item, p, record.timestamp);
        if (isUpdatePlanTool(call.item.tool)) {
          applyUpdatePlanOutput(call.item, p, p.output, record.timestamp);
        }
      }
    }
  }
  return byTurn;
}

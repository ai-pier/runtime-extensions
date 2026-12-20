import { createReadStream } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import type { Readable } from 'node:stream';
import { PierError } from '@ai-pier/core';
import { recordPlanCall, recordPlanEvent, applyUpdatePlanOutput } from './legacy-plan.ts';
import {
  applyLegacyToolOutput,
  legacyToolCall,
  objectValue,
  recordedTime,
  validPhase,
} from './legacy-tools.ts';
import type { AssistantRecord, TurnFacts } from './legacy-projection.ts';
import { isUpdatePlanTool } from './plan.ts';

const diagnostics = channel('ai-pier.codex.legacy-history');

// Yield LF-terminated records as byte buffers. Newline positions are scanned per
// chunk and only the current line's pieces are concatenated once per record, so a
// very long record cannot make every chunk re-split an ever-growing string (O(n²)).
// The final unterminated fragment is dropped: the writer may still be appending it.
async function* newlineRecords(stream: Readable): AsyncGenerator<Buffer> {
  let pieces: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] !== 0x0a) continue;
      const line = Buffer.concat([...pieces, chunk.subarray(start, i)]);
      pieces = [];
      start = i + 1;
      yield line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line;
    }
    const tail = chunk.subarray(start);
    if (tail.length) pieces.push(tail);
  }
}

export async function readLegacyHistory(file: string, nativeId: string, end: number) {
  const byTurn = new Map<string, TurnFacts>();
  if (!end) return byTurn;
  // Consume only newline-terminated facts; the writer may still be appending a record.
  const stream = createReadStream(file, { start: 0, end: end - 1 });
  let identified = false;
  let turnId = '';
  let facts: TurnFacts | undefined;
  let emittedAssistant: AssistantRecord | undefined;
  let chat = 0;
  for await (const rawLine of newlineRecords(stream)) {
    if (!rawLine.length) continue;
    const rowText = rawLine.toString('utf8');
    if (!rowText.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rowText);
    } catch {
      // A torn or corrupt record must not discard every later fact in the rollout.
      diagnostics.publish({ stage: 'legacy-record', code: 'invalid_json', bytes: rawLine.length });
      continue;
    }
    const record = objectValue(parsed);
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
          chat: [],
          plans: [],
          nextPlanEventSeq: 0,
        };
        byTurn.set(turnId, facts);
      }
      continue;
    }
    if (!facts) continue;
    if (record.type === 'event_msg') {
      if (p.type === 'user_message') {
        chat++;
        facts.chat.push({
          type: 'userMessage',
          clientId: typeof p.client_id === 'string' && p.client_id ? p.client_id : undefined,
          at: recordedTime(record.timestamp),
        });
      }
      // An async question event is synthesized from a tool call; it has no model message.
      // Its RPC card occupies the call's ordered slot, not a chatOffset of its own.
      if (p.type === 'agent_message' && p.delivery !== 'async') {
        chat++;
        if (typeof p.message === 'string') {
          emittedAssistant = {
            type: 'agentMessage',
            at: recordedTime(record.timestamp),
            phase: validPhase(p.phase),
          };
          facts.chat.push(emittedAssistant);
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
      if (typeof p.id === 'string' && p.id) previousAssistant.id = p.id;
      const phase = validPhase(p.phase);
      if (phase && !previousAssistant.phase) previousAssistant.phase = phase;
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
  return byTurn;
}

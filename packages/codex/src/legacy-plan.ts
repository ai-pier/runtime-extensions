import { createReadStream } from 'node:fs';
import { PierError } from '@ai-pier/core';
import { isUpdatePlanTool, planExplanation, planFingerprint, planSteps } from './plan.ts';
import {
  argumentsOf,
  markRolloutTool,
  objectValue,
  recordedTime,
  type LegacyCall as Call,
  type LegacyItem as Item,
} from './legacy-tools.ts';
import type { PlanEntry } from './legacy-projection.ts';

interface PlanTurnFacts {
  calls: Map<string, Call>;
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}

export function itemPlanFingerprint(item: Item): string | undefined {
  if (item.type !== 'dynamicToolCall' || !isUpdatePlanTool(item.tool)) return undefined;
  const steps = planSteps(item.arguments);
  return steps ? planFingerprint(steps, planExplanation(item.arguments)) : undefined;
}

export function recordPlanCall(
  calls: Map<string, Call>,
  plans: PlanEntry[],
  item: Item,
  chatOffset: number,
) {
  const fp = itemPlanFingerprint(item);
  if (fp) {
    for (let i = plans.length - 1; i >= 0; i--) {
      const entry = plans[i];
      if (
        !entry.paired &&
        entry.fromEventMsg &&
        entry.chatOffset === chatOffset &&
        entry.fingerprint === fp
      ) {
        const prev = calls.get(entry.callId);
        if (prev && item.startedAtMs === undefined && prev.item.startedAtMs !== undefined) {
          item.startedAtMs = prev.item.startedAtMs;
        }
        calls.delete(entry.callId);
        calls.set(item.id, { chatOffset, item });
        entry.callId = item.id;
        entry.fromEventMsg = false;
        entry.paired = true;
        return;
      }
    }
  }
  calls.set(item.id, { chatOffset, item });
  plans.push({
    callId: item.id,
    chatOffset,
    fingerprint: fp,
    fromEventMsg: false,
    paired: false,
  });
}

export function recordPlanEvent(
  calls: Map<string, Call>,
  plans: PlanEntry[],
  p: Record<string, unknown>,
  timestamp: unknown,
  chatOffset: number,
  nextSeq: () => number,
) {
  const steps = planSteps(p);
  if (!steps?.length) return;
  const explanation = planExplanation(p);
  const fp = planFingerprint(steps, explanation);
  const at = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
  const explicitCallId = typeof p.call_id === 'string' && p.call_id ? p.call_id : undefined;
  if (explicitCallId && calls.has(explicitCallId)) return;
  for (let i = plans.length - 1; i >= 0; i--) {
    const entry = plans[i];
    if (!entry.fromEventMsg && !entry.paired && entry.fingerprint === fp) {
      entry.paired = true;
      const existing = calls.get(entry.callId)?.item;
      if (existing && existing.startedAtMs === undefined && Number.isFinite(at)) {
        existing.startedAtMs = at;
      }
      return;
    }
  }
  const id = explicitCallId ?? `plan-update-${nextSeq()}`;
  const item: Item = {
    id,
    type: 'dynamicToolCall',
    tool: 'update_plan',
    status: 'completed',
    arguments: {
      ...(explanation && { explanation }),
      plan: steps.map((s) => ({ step: s.text, status: s.status })),
    },
    ...(Number.isFinite(at) && { startedAtMs: at }),
  };
  markRolloutTool(item);
  calls.set(id, { chatOffset, item });
  plans.push({
    callId: id,
    chatOffset,
    fingerprint: fp,
    fromEventMsg: true,
    paired: false,
  });
}

export function applyUpdatePlanOutput(
  item: Item,
  p: Record<string, unknown>,
  output: unknown,
  timestamp?: unknown,
) {
  const doneAt = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
  if (Number.isFinite(doneAt)) item.completedAtMs = doneAt;
  const failed =
    p.success === false ||
    p.is_error === true ||
    p.status === 'failed' ||
    p.status === 'error' ||
    p.status === 'declined' ||
    (typeof output === 'string' &&
      /^(?:error\b|failed\b|invalid\b|rejected\b|denied\b)/i.test(output.trim()));
  if (failed) {
    item.status = 'failed';
  } else if (typeof output === 'string' && output.trim() === 'Plan updated') {
    item.status = 'completed';
  }
}

export async function readPaginatedPlanHistory(
  file: string,
  nativeId: string,
  end: number,
): Promise<Map<string, Call[]>> {
  const turns = new Map<string, PlanTurnFacts>();
  if (!end) return new Map();
  const stream = createReadStream(file, { encoding: 'utf8', start: 0, end: end - 1 });
  const carryParts: string[] = [];
  let identified = false;
  let turnId = '';
  let facts: PlanTurnFacts | undefined;
  let chat = 0;
  const pendingPlanCalls = new Set<string>();

  for await (const chunk of stream) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx = text.indexOf('\n');
    if (newlineIdx === -1) {
      carryParts.push(text);
      continue;
    }
    const rows: string[] = [];
    carryParts.push(text.slice(0, newlineIdx));
    rows.push(carryParts.join(''));
    carryParts.length = 0;
    let start = newlineIdx + 1;
    while ((newlineIdx = text.indexOf('\n', start)) !== -1) {
      rows.push(text.slice(start, newlineIdx));
      start = newlineIdx + 1;
    }
    if (start < text.length) carryParts.push(text.slice(start));
    for (const row of rows) {
      if (!row.trim()) continue;
      if (!identified) {
        const first = objectValue(JSON.parse(row) as unknown);
        if (first?.type !== 'session_meta') {
          // Activity-only or partial fixtures without session_meta have no verified rollout header.
          return new Map();
        }
        if (objectValue(first?.payload)?.id !== nativeId) {
          throw new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);
        }
        identified = true;
        continue;
      }
      const relevant =
        row.includes('"task_started"') ||
        row.includes('"turn_started"') ||
        row.includes('"turn_context"') ||
        row.includes('"task_complete"') ||
        row.includes('"turn_complete"') ||
        row.includes('"turn_aborted"') ||
        row.includes('"user_message"') ||
        row.includes('"agent_message"') ||
        row.includes('"plan_update"') ||
        row.includes('update_plan') ||
        (pendingPlanCalls.size > 0 &&
          (row.includes('"function_call_output"') || row.includes('"custom_tool_call_output"')));
      if (!relevant) continue;

      const record = objectValue(JSON.parse(row) as unknown);
      const p = objectValue(record?.payload);
      if (!record || !p) continue;
      if (
        (record?.type === 'event_msg' &&
          (p?.type === 'task_started' || p?.type === 'turn_started')) ||
        record?.type === 'turn_context'
      ) {
        if (typeof p?.turn_id === 'string' && p.turn_id !== turnId) {
          turnId = p.turn_id;
          chat = 0;
          facts = turns.get(turnId) ?? { calls: new Map(), plans: [], nextPlanEventSeq: 0 };
          turns.set(turnId, facts);
        }
        continue;
      }
      if (!facts) continue;
      if (record?.type === 'event_msg') {
        if (p.type === 'user_message' || (p.type === 'agent_message' && p.delivery !== 'async'))
          chat++;
        if (p?.type === 'plan_update' && p && typeof p === 'object') {
          const currentFacts = facts;
          recordPlanEvent(
            currentFacts.calls,
            currentFacts.plans,
            p as Record<string, unknown>,
            record.timestamp,
            chat,
            () => currentFacts.nextPlanEventSeq++,
          );
        }
        if (
          p?.type === 'task_complete' ||
          p?.type === 'turn_complete' ||
          p?.type === 'turn_aborted'
        ) {
          turnId = '';
          chat = 0;
          facts = undefined;
        }
        continue;
      }
      if (record?.type !== 'response_item' || typeof p?.call_id !== 'string') continue;
      if (
        (p.type === 'function_call' || p.type === 'custom_tool_call') &&
        isUpdatePlanTool(p.name)
      ) {
        const args = argumentsOf(p.type === 'function_call' ? p.arguments : p.input);
        const item: Item = {
          id: p.call_id,
          type: 'dynamicToolCall',
          tool: p.name,
          namespace: p.namespace,
          arguments: args,
        };
        const at = recordedTime(record.timestamp);
        if (at !== undefined) item.startedAtMs = at;
        markRolloutTool(item);
        recordPlanCall(facts.calls, facts.plans, item, chat);
        pendingPlanCalls.add(p.call_id);
      } else if (
        (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') &&
        pendingPlanCalls.has(p.call_id)
      ) {
        pendingPlanCalls.delete(p.call_id);
        const call = facts.calls.get(p.call_id);
        if (!call) continue;
        call.item.contentItems = p.output;
        applyUpdatePlanOutput(call.item, p as Record<string, unknown>, p.output, record.timestamp);
      }
    }
  }

  const result = new Map<string, Call[]>();
  for (const [id, entry] of turns) {
    if (entry.calls.size > 0) {
      result.set(id, [...entry.calls.values()]);
    }
  }
  return result;
}

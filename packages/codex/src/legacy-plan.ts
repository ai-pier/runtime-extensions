import { open, type FileHandle } from 'node:fs/promises';
import { PierError } from '@ai-pier/core';
import { isUpdatePlanTool, planExplanation, planFingerprint, planSteps } from './plan.ts';
import { isChatAgentEvent } from './questions.ts';
import {
  argumentsOf,
  isRolloutTool,
  markRolloutTool,
  objectValue,
  recordedTime,
  type LegacyCall as Call,
  type LegacyItem as Item,
} from './legacy-tools.ts';
import type { PlanEntry } from './legacy-projection.ts';
import {
  captureRolloutFingerprint,
  isIgnorableRolloutLine,
  scanRolloutForNeedles,
  scanRolloutLines,
  verifyRolloutFingerprint,
  type RolloutFingerprint,
} from './rollout-scan.ts';

interface PlanTurnFacts {
  calls: Map<string, Call>;
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}

export interface PlanScanState {
  mode: 'non-meta' | 'no-plans' | 'parsed';
  turnId: string;
  chat: number;
  facts?: PlanTurnFacts;
  turns: Map<string, PlanTurnFacts>;
  pendingPlanCalls: Set<string>;
}

export interface PaginatedPlanSnapshot {
  fingerprint?: RolloutFingerprint;
  state?: PlanScanState;
  result: Map<string, Call[]>;
}

const PLAN_FAST_NEEDLES: readonly Buffer[] = [
  Buffer.from('plan_update'),
  Buffer.from('update_plan'),
];
const PLAN_RELEVANT_NEEDLES: readonly Buffer[] = [
  Buffer.from('"task_started"'),
  Buffer.from('"turn_started"'),
  Buffer.from('"turn_context"'),
  Buffer.from('"task_complete"'),
  Buffer.from('"turn_complete"'),
  Buffer.from('"turn_aborted"'),
  Buffer.from('"user_message"'),
  Buffer.from('"agent_message"'),
  Buffer.from('"plan_update"'),
  Buffer.from('update_plan'),
];
const PLAN_OUTPUT_NEEDLES: readonly Buffer[] = [
  Buffer.from('"function_call_output"'),
  Buffer.from('"custom_tool_call_output"'),
];
const PLAN_ALLOWED_EVENTS = new Set([
  'task_started',
  'turn_started',
  'task_complete',
  'turn_complete',
  'turn_aborted',
  'user_message',
  'agent_message',
  'plan_update',
]);
const PLAN_ALLOWED_RESPONSE_ITEMS = new Set(['function_call', 'custom_tool_call']);
const PLAN_ALLOWED_RESPONSE_ITEMS_WITH_OUTPUT = new Set([
  'function_call',
  'custom_tool_call',
  'function_call_output',
  'custom_tool_call_output',
]);

function createPlanState(mode: PlanScanState['mode']): PlanScanState {
  return {
    mode,
    turnId: '',
    chat: 0,
    turns: new Map(),
    pendingPlanCalls: new Set(),
  };
}

function hasRelevantPlanToken(line: Buffer, hasPendingOutputs: boolean): boolean {
  for (const needle of PLAN_RELEVANT_NEEDLES) {
    if (line.indexOf(needle) !== -1) return true;
  }
  if (hasPendingOutputs) {
    for (const needle of PLAN_OUTPUT_NEEDLES) {
      if (line.indexOf(needle) !== -1) return true;
    }
  }
  return false;
}

function materializePlanTurns(turns: ReadonlyMap<string, PlanTurnFacts>): Map<string, Call[]> {
  const result = new Map<string, Call[]>();
  for (const [id, entry] of turns) {
    if (entry.calls.size > 0) {
      result.set(id, [...entry.calls.values()]);
    }
  }
  return result;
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
      const existingCall = calls.get(entry.callId);
      if (existingCall && existingCall.item.startedAtMs === undefined && Number.isFinite(at)) {
        const updated: Item = { ...existingCall.item, startedAtMs: at };
        if (isRolloutTool(existingCall.item)) markRolloutTool(updated);
        existingCall.item = updated;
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

async function consumePlanLines(
  handle: FileHandle,
  startOffset: number,
  end: number,
  state: PlanScanState,
): Promise<number> {
  return scanRolloutLines(handle, startOffset, end, (rawLine) => {
    if (!rawLine.length) return;
    const hasPendingOutputs = state.pendingPlanCalls.size > 0;
    if (
      isIgnorableRolloutLine(
        rawLine,
        PLAN_ALLOWED_EVENTS,
        hasPendingOutputs ? PLAN_ALLOWED_RESPONSE_ITEMS_WITH_OUTPUT : PLAN_ALLOWED_RESPONSE_ITEMS,
      )
    ) {
      return;
    }
    if (!hasRelevantPlanToken(rawLine, hasPendingOutputs)) return;
    const row = rawLine.toString('utf8');
    if (!row.trim()) return;

    const record = objectValue(JSON.parse(row) as unknown);
    const p = objectValue(record?.payload);
    if (!record || !p) return;
    if (
      (record.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) ||
      record.type === 'turn_context'
    ) {
      if (typeof p.turn_id === 'string' && p.turn_id !== state.turnId) {
        state.turnId = p.turn_id;
        state.chat = 0;
        const existing = state.turns.get(state.turnId) ?? {
          calls: new Map(),
          plans: [],
          nextPlanEventSeq: 0,
        };
        state.facts = existing;
        state.turns.set(state.turnId, existing);
      }
      return;
    }
    if (!state.facts) return;
    if (record.type === 'event_msg') {
      if (p.type === 'user_message' || isChatAgentEvent(p)) {
        state.chat++;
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
    if (record.type !== 'response_item' || typeof p.call_id !== 'string') return;
    if ((p.type === 'function_call' || p.type === 'custom_tool_call') && isUpdatePlanTool(p.name)) {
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
      recordPlanCall(state.facts.calls, state.facts.plans, item, state.chat);
      state.pendingPlanCalls.add(p.call_id);
    } else if (
      (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') &&
      state.pendingPlanCalls.has(p.call_id)
    ) {
      state.pendingPlanCalls.delete(p.call_id);
      const call = state.facts.calls.get(p.call_id);
      if (!call) return;
      const updated: Item = { ...call.item, contentItems: p.output };
      if (isRolloutTool(call.item)) markRolloutTool(updated);
      applyUpdatePlanOutput(updated, p, p.output, record.timestamp);
      call.item = updated;
    }
  });
}

export async function readPaginatedPlanSnapshot(
  file: string,
  nativeId: string,
  end: number,
  previous?: { fingerprint: RolloutFingerprint; state: PlanScanState },
): Promise<PaginatedPlanSnapshot> {
  if (!end) return { result: new Map() };
  const handle = await open(file, 'r');
  try {
    if (
      previous &&
      end >= previous.fingerprint.completeOffset &&
      (await verifyRolloutFingerprint(handle, previous.fingerprint))
    ) {
      if (previous.state.mode === 'non-meta') {
        return { fingerprint: previous.fingerprint, state: previous.state, result: new Map() };
      }
      if (previous.state.mode === 'no-plans') {
        const delta = await scanRolloutForNeedles(
          handle,
          previous.fingerprint.completeOffset,
          end,
          PLAN_FAST_NEEDLES,
        );
        if (!delta.found) {
          const completeOffset = Math.max(
            previous.fingerprint.completeOffset,
            delta.lastNewlineOffset,
          );
          const fingerprint =
            completeOffset > previous.fingerprint.completeOffset
              ? await captureRolloutFingerprint(handle, completeOffset)
              : previous.fingerprint;
          return { fingerprint, state: previous.state, result: new Map() };
        }
        // First plan appeared in an append: upgrade once via full parse so active turn/chat offsets match.
      } else {
        const scannedOffset = await consumePlanLines(
          handle,
          previous.fingerprint.completeOffset,
          end,
          previous.state,
        );
        const completeOffset = Math.max(previous.fingerprint.completeOffset, scannedOffset);
        const fingerprint =
          completeOffset > previous.fingerprint.completeOffset
            ? await captureRolloutFingerprint(handle, completeOffset)
            : previous.fingerprint;
        return {
          fingerprint,
          state: previous.state,
          result: materializePlanTurns(previous.state.turns),
        };
      }
    }

    let firstRow: string | undefined;
    let firstNextOffset = 0;
    await scanRolloutLines(handle, 0, end, (rawLine, nextOffset) => {
      if (!rawLine.length) return;
      const text = rawLine.toString('utf8');
      if (!text.trim()) return;
      firstRow = text;
      firstNextOffset = nextOffset;
      return false;
    });
    if (firstRow === undefined) return { result: new Map() };

    const first = objectValue(JSON.parse(firstRow) as unknown);
    if (first?.type !== 'session_meta') {
      // Activity-only or partial fixtures without session_meta have no verified rollout header.
      const fingerprint = await captureRolloutFingerprint(handle, firstNextOffset);
      return { fingerprint, state: createPlanState('non-meta'), result: new Map() };
    }
    if (objectValue(first.payload)?.id !== nativeId) {
      throw new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);
    }

    const precheck = await scanRolloutForNeedles(handle, firstNextOffset, end, PLAN_FAST_NEEDLES);
    if (!precheck.found) {
      const completeOffset = Math.max(firstNextOffset, precheck.lastNewlineOffset);
      const fingerprint = await captureRolloutFingerprint(handle, completeOffset);
      return { fingerprint, state: createPlanState('no-plans'), result: new Map() };
    }

    const state = createPlanState('parsed');
    const scannedOffset = await consumePlanLines(handle, firstNextOffset, end, state);
    const completeOffset = Math.max(firstNextOffset, scannedOffset);
    const fingerprint = await captureRolloutFingerprint(handle, completeOffset);
    return { fingerprint, state, result: materializePlanTurns(state.turns) };
  } finally {
    await handle.close();
  }
}

export async function readPaginatedPlanHistory(
  file: string,
  nativeId: string,
  end: number,
): Promise<Map<string, Call[]>> {
  return (await readPaginatedPlanSnapshot(file, nativeId, end)).result;
}

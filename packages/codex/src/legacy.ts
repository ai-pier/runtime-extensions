import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { PierError } from '@ai-pier/core';
import { rolloutFile } from './activity.ts';
import { isUpdatePlanTool, planExplanation, planFingerprint, planSteps } from './plan.ts';
import { legacyQuestionIds } from './questions.ts';
import type { FullThread, Thread } from './protocol.ts';

const PERMISSION_TAIL_BYTES = 256 * 1024;

export function inferCodexPermissionMode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const approvalPolicy =
    typeof record.approval_policy === 'string' ? record.approval_policy : undefined;
  const sandboxRaw = record.sandbox_policy;
  const sandboxType =
    typeof sandboxRaw === 'string'
      ? sandboxRaw
      : sandboxRaw &&
          typeof sandboxRaw === 'object' &&
          typeof (sandboxRaw as { type?: unknown }).type === 'string'
        ? (sandboxRaw as { type: string }).type
        : undefined;
  const approvalsReviewer =
    typeof record.approvals_reviewer === 'string' ? record.approvals_reviewer : undefined;
  if (sandboxType === 'read-only' || sandboxType === 'readOnly') {
    return 'read-only';
  }
  if (
    approvalPolicy === 'never' ||
    sandboxType === 'danger-full-access' ||
    sandboxType === 'dangerFullAccess'
  ) {
    return 'full-access';
  }
  if (approvalsReviewer === 'auto_review') {
    return 'auto-review';
  }
  if (approvalPolicy === 'on-request') {
    return 'ask-user';
  }
  return undefined;
}

function scanPermissionModeFromChunk(
  raw: string,
  skipLeadingPartial: boolean,
): {
  foundTurnContext: boolean;
  permissionMode?: string;
} {
  const start = skipLeadingPartial ? raw.indexOf('\n') + 1 : 0;
  const end = raw.lastIndexOf('\n');
  if (end < start || (skipLeadingPartial && start === 0)) {
    return { foundTurnContext: false };
  }
  const rows = raw.slice(start, end).split('\n');
  let foundTurnContext = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.includes('"turn_context"')) continue;
    let parsed: { type?: unknown; payload?: unknown };
    try {
      parsed = JSON.parse(row) as { type?: unknown; payload?: unknown };
    } catch {
      continue;
    }
    if (parsed?.type !== 'turn_context') continue;
    foundTurnContext = true;
    const mode = inferCodexPermissionMode(parsed.payload);
    if (mode) return { foundTurnContext: true, permissionMode: mode };
  }
  return { foundTurnContext };
}

async function readPermissionModeFromFile(file: string, size: number): Promise<string | undefined> {
  if (!size) return undefined;
  const handle = await open(file, 'r');
  try {
    const length = Math.min(PERMISSION_TAIL_BYTES, size);
    const offset = size - length;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    const tail = scanPermissionModeFromChunk(
      buf.subarray(0, bytesRead).toString('utf8'),
      offset > 0,
    );
    if (tail.permissionMode || tail.foundTurnContext || offset === 0) {
      return tail.permissionMode;
    }
  } finally {
    await handle.close();
  }
  // Fallback: if the latest turn_context predates the tail window, stream from start.
  const stream = createReadStream(file, { encoding: 'utf8', start: 0, end: size - 1 });
  let carry = '';
  let latestMode: string | undefined;
  for await (const chunk of stream) {
    const rows = (carry + chunk).split('\n');
    carry = rows.pop()!;
    for (const row of rows) {
      if (!row.includes('"turn_context"')) continue;
      let parsed: { type?: unknown; payload?: unknown };
      try {
        parsed = JSON.parse(row) as { type?: unknown; payload?: unknown };
      } catch {
        continue;
      }
      if (parsed?.type !== 'turn_context') continue;
      const mode = inferCodexPermissionMode(parsed.payload);
      if (mode) latestMode = mode;
    }
  }
  return latestMode;
}

type Item = FullThread['turns'][number]['items'][number];
const rolloutTools = new WeakSet<Item>();
export const isRolloutTool = (item: Item) => rolloutTools.has(item);
interface Call {
  chatOffset: number;
  item: Item;
}
type MessagePhase = 'commentary' | 'final_answer';
function validPhase(value: unknown): MessagePhase | undefined {
  return value === 'commentary' || value === 'final_answer' ? value : undefined;
}
interface AssistantRecord {
  text: string;
  id?: string;
  phase?: MessagePhase;
}
interface PlanEntry {
  callId: string;
  chatOffset: number;
  fingerprint?: string;
  fromEventMsg: boolean;
  paired: boolean;
}
interface TurnFacts {
  calls: Map<string, Call>;
  assistant: AssistantRecord[];
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}
interface PlanTurnFacts {
  calls: Map<string, Call>;
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}

function itemPlanFingerprint(item: Item): string | undefined {
  if (item.type !== 'dynamicToolCall' || !isUpdatePlanTool(item.tool)) return undefined;
  const steps = planSteps(item.arguments);
  return steps ? planFingerprint(steps, planExplanation(item.arguments)) : undefined;
}

function recordPlanCall(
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

function recordPlanEvent(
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
  rolloutTools.add(item);
  calls.set(id, { chatOffset, item });
  plans.push({
    callId: id,
    chatOffset,
    fingerprint: fp,
    fromEventMsg: true,
    paired: false,
  });
}

function applyUpdatePlanOutput(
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

function argumentsOf(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Legacy chat items use generated IDs and omit recorded function/custom calls.
 * The original message identities and tool results are in the native rollout.
 */
export class LegacyHistory {
  private readonly home: string;
  private readonly cache = new Map<string, { revision: string; turns: Map<string, TurnFacts> }>();
  private readonly planCache = new Map<string, { revision: string; turns: Map<string, Call[]> }>();
  private readonly permissionCache = new Map<
    string,
    { revision: string; permissionMode?: string }
  >();

  constructor(home: string) {
    this.home = home;
  }

  private async resolveRollout(
    t: Thread,
  ): Promise<{ file: string; revision: string; size: number } | undefined> {
    if (!t.path) return undefined;
    let file: string | undefined;
    try {
      file = await rolloutFile(this.home, t);
    } catch (error) {
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return undefined;
      throw error;
    }
    if (!file) return undefined;
    let st;
    try {
      st = await stat(file, { bigint: true });
    } catch (error) {
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return undefined;
      throw error;
    }
    return {
      file,
      revision: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('.'),
      size: Number(st.size),
    };
  }

  async readPermissionMode(t: Thread): Promise<string | undefined> {
    const located = await this.resolveRollout(t);
    if (!located) return undefined;
    const { file, revision, size } = located;
    const cached = this.permissionCache.get(file);
    if (cached?.revision === revision) return cached.permissionMode;
    const permissionMode = await readPermissionModeFromFile(file, size);
    if (this.permissionCache.size >= 64) {
      this.permissionCache.delete(this.permissionCache.keys().next().value!);
    }
    this.permissionCache.set(file, { revision, permissionMode });
    return permissionMode;
  }

  private async facts(t: Thread) {
    if (t.historyMode !== 'legacy') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, revision, size } = located;
    const previous = this.cache.get(file);
    let byTurn: Map<string, TurnFacts>;
    if (previous?.revision === revision) byTurn = previous.turns;
    else {
      byTurn = await readLegacyHistory(file, t.id, size);
      // Only retain a bounded working set of transcripts with expanded rich history.
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(file, { revision, turns: byTurn });
    }
    return byTurn;
  }

  private async planFacts(t: Thread) {
    if (t.historyMode !== 'paginated') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, revision, size } = located;
    const previous = this.planCache.get(file);
    if (previous?.revision === revision) return previous.turns;
    const byTurn = await readPaginatedPlanHistory(file, t.id, size);
    if (this.planCache.size >= 32) this.planCache.delete(this.planCache.keys().next().value!);
    this.planCache.set(file, { revision, turns: byTurn });
    return byTurn;
  }

  private async projectPaginatedPlans(t: FullThread): Promise<FullThread> {
    const byTurn = await this.planFacts(t);
    if (!byTurn?.size) return t;
    let changed = false;
    const turns = t.turns.map((turn) => {
      const rolloutPlans = byTurn.get(turn.id);
      if (!rolloutPlans?.length) return turn;
      const existingIds = new Set(turn.items.map((i) => i.id));
      const existingFpToItemId = new Map<string, string>();
      for (const item of turn.items) {
        const fp = itemPlanFingerprint(item);
        if (fp && !existingFpToItemId.has(fp)) existingFpToItemId.set(fp, item.id);
      }
      const anchorOrderByItemId = new Map<string, number>();
      const missing: Array<Call & { order: number }> = [];
      for (let order = 0; order < rolloutPlans.length; order++) {
        const c = rolloutPlans[order];
        if (existingIds.has(c.item.id)) {
          anchorOrderByItemId.set(c.item.id, order);
          continue;
        }
        if (c.item.id.startsWith('plan-update-')) {
          const fp = itemPlanFingerprint(c.item);
          const matchedId = fp ? existingFpToItemId.get(fp) : undefined;
          if (matchedId) {
            if (!anchorOrderByItemId.has(matchedId)) anchorOrderByItemId.set(matchedId, order);
            continue;
          }
        }
        missing.push({ ...c, order });
      }
      if (!missing.length) return turn;
      changed = true;
      let chat = 0;
      let index = 0;
      const items: Item[] = [];
      const flushBeforeChat = () => {
        while (index < missing.length && missing[index].chatOffset <= chat) {
          items.push(missing[index++].item);
        }
      };
      for (const item of turn.items) {
        if (item.type === 'userMessage' || item.type === 'agentMessage') {
          flushBeforeChat();
          chat++;
        } else {
          const anchorOrder = anchorOrderByItemId.get(item.id);
          if (anchorOrder !== undefined) {
            while (
              index < missing.length &&
              missing[index].chatOffset <= chat &&
              missing[index].order < anchorOrder
            ) {
              items.push(missing[index++].item);
            }
          } else if (typeof item.startedAtMs === 'number') {
            while (index < missing.length && missing[index].chatOffset === chat) {
              const candidateAt = missing[index].item.startedAtMs;
              if (typeof candidateAt !== 'number' || candidateAt > item.startedAtMs) break;
              items.push(missing[index++].item);
            }
          }
        }
        items.push(item);
      }
      items.push(...missing.slice(index).map((c) => c.item));
      return { ...turn, items };
    });
    return changed ? { ...t, turns } : t;
  }

  async readItem(t: Thread, turnId: string, itemId: string) {
    return (await this.facts(t))?.get(turnId)?.calls.get(itemId)?.item;
  }

  async project(t: FullThread): Promise<FullThread> {
    if (!t.turns.length) return t;
    if (t.historyMode === 'paginated') return this.projectPaginatedPlans(t);
    const byTurn = await this.facts(t);
    if (!byTurn) return t;
    return {
      ...t,
      turns: t.turns.map((turn) => {
        const facts = byTurn.get(turn.id);
        if (!facts) return turn;
        const { calls, assistant } = facts;
        const projected = turn.items.filter(({ type }) => type === 'agentMessage');
        // Both projections must describe the same ordered messages. Equal text may
        // occur more than once, and is never used to find an item outside its position.
        const sameOrder =
          projected.length === assistant.length &&
          projected.every((item, index) => item.text === assistant[index].text);
        const questionIds = legacyQuestionIds(
          projected,
          [...calls.values()].map((c) => c.item),
        );
        const nativeIds = new Set([...turn.items.map((i) => i.id), ...questionIds.values()]);
        const missing = [...calls.values()].filter((c) => !nativeIds.has(c.item.id));
        let chat = 0;
        let index = 0;
        let answer = 0;
        const items: Item[] = [];
        const insertBeforeNextMessage = () => {
          while (index < missing.length && missing[index].chatOffset <= chat) {
            items.push(missing[index++].item);
          }
        };
        for (const item of turn.items) {
          if (item.type === 'userMessage' || item.type === 'agentMessage') {
            insertBeforeNextMessage();
            chat++;
          }
          const recorded =
            sameOrder && item.type === 'agentMessage' ? assistant[answer++] : undefined;
          const sourceMessageId = questionIds.get(item.id) ?? recorded?.id;
          const explicitPhase = validPhase(item.phase);
          const phase = explicitPhase ?? recorded?.phase;
          const needsPhase = phase !== undefined && !explicitPhase;
          items.push(
            sourceMessageId || needsPhase
              ? {
                  ...item,
                  ...(sourceMessageId && { sourceMessageId }),
                  ...(needsPhase && { phase }),
                }
              : item,
          );
        }
        items.push(...missing.slice(index).map((c) => c.item));
        return { ...turn, items };
      }),
    };
  }
}

async function readLegacyHistory(file: string, nativeId: string, end: number) {
  const byTurn = new Map<string, TurnFacts>();
  if (!end) return byTurn;
  // Consume only newline-terminated facts. The writer can be in the middle of appending its next record.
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
      const record = JSON.parse(row);
      const p = record?.payload;
      const previousAssistant = emittedAssistant;
      emittedAssistant = undefined;
      if (!identified) {
        if (record?.type !== 'session_meta' || p?.id !== nativeId)
          throw new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);
        identified = true;
        continue;
      }
      if (
        (record.type === 'event_msg' &&
          (p?.type === 'task_started' || p?.type === 'turn_started')) ||
        record.type === 'turn_context'
      ) {
        if (typeof p?.turn_id === 'string' && p.turn_id !== turnId) {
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
        if (p?.type === 'user_message' || p?.type === 'agent_message') chat++;
        if (p?.type === 'agent_message' && typeof p.message === 'string') {
          emittedAssistant = { text: p.message, phase: validPhase(p.phase) };
          facts.assistant.push(emittedAssistant);
        }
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
      if (record.type !== 'response_item') continue;
      if (
        previousAssistant &&
        p?.type === 'message' &&
        p.role === 'assistant' &&
        Array.isArray(p.content)
      ) {
        // Legacy emits the visible agent_message followed by its persisted model response.
        const parts: { type?: string; text?: string }[] = p.content;
        const text = parts
          .map((part) =>
            part?.type === 'output_text' && typeof part.text === 'string' ? part.text : '',
          )
          .join('');
        if (text && text === previousAssistant.text) {
          if (typeof p.id === 'string' && p.id) previousAssistant.id = p.id;
          const phase = validPhase(p.phase);
          if (phase && !previousAssistant.phase) previousAssistant.phase = phase;
        }
      }
      if (typeof p?.call_id !== 'string') continue;
      const { calls } = facts;
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const args = argumentsOf(p.type === 'function_call' ? p.arguments : p.input);
        const item: Item = {
          id: p.call_id,
          type: 'dynamicToolCall',
          tool: p.name,
          namespace: p.namespace,
          arguments: args,
        };
        if (p.name === 'exec_command' && args && typeof args === 'object' && 'cmd' in args) {
          Object.assign(item, {
            type: 'commandExecution',
            command: args.cmd,
            cwd: 'workdir' in args ? args.workdir : undefined,
          });
        }
        const at = Date.parse(record.timestamp);
        if (Number.isFinite(at)) item.startedAtMs = at;
        rolloutTools.add(item);
        if (isUpdatePlanTool(p.name)) {
          recordPlanCall(calls, facts.plans, item, chat);
        } else {
          calls.set(p.call_id, { chatOffset: chat, item });
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const call = calls.get(p.call_id);
        if (!call) continue;
        const item = call.item;
        const output = p.output;
        if (item.type === 'commandExecution') item.aggregatedOutput = output;
        else item.contentItems = output;
        // Tool output is a recorded result. A shell's nested process outcome needs a native exit code.
        if (isUpdatePlanTool(item.tool)) {
          applyUpdatePlanOutput(item, p as Record<string, unknown>, output, record.timestamp);
        }
      }
    }
  }
  return byTurn;
}

async function readPaginatedPlanHistory(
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
        let first;
        try {
          first = JSON.parse(row);
        } catch {
          return new Map();
        }
        if (first?.type !== 'session_meta') {
          // Activity-only or partial fixtures without session_meta have no verified rollout header.
          return new Map();
        }
        if (first?.payload?.id !== nativeId) {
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

      let record;
      try {
        record = JSON.parse(row);
      } catch {
        continue;
      }
      const p = record?.payload;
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
        if (p?.type === 'user_message' || p?.type === 'agent_message') chat++;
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
        const at = Date.parse(record.timestamp);
        if (Number.isFinite(at)) item.startedAtMs = at;
        rolloutTools.add(item);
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

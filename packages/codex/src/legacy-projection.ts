import { asyncQuestions, legacyQuestionIds } from './questions.ts';
import {
  markRolloutTool,
  validPhase,
  type LegacyCall,
  type LegacyItem,
  type MessagePhase,
} from './legacy-tools.ts';
import type { FullThread } from './protocol.ts';

export interface AssistantRecord {
  type: 'agentMessage';
  at?: number;
  id?: string;
  phase?: MessagePhase;
}
export interface PlanEntry {
  callId: string;
  chatOffset: number;
  fingerprint?: string;
  fromEventMsg: boolean;
  paired: boolean;
}
export interface TurnFacts {
  calls: Map<string, LegacyCall>;
  chat: (AssistantRecord | { type: 'userMessage'; clientId?: string; at?: number })[];
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}

/** Active RPC pages can contain uncommitted output placeholders. A rollout
 * gap after a client input starts at that input in the RPC projection, even
 * when the two snapshots have different numbers of chat items. */
function recordedGaps(messages: readonly LegacyItem[], records: TurnFacts['chat']) {
  const users = new Map<string, number>();
  const replies = new Map<string, number>();
  for (const [i, m] of messages.entries()) {
    if (m.type === 'userMessage' && typeof m.clientId === 'string') users.set(m.clientId, i + 1);
    if (m.type === 'agentMessage')
      replies.set(typeof m.sourceMessageId === 'string' ? m.sourceMessageId : m.id, i + 1);
  }
  const offsets: (number | undefined)[] = [0];
  let bound = false;
  for (const [i, record] of records.entries()) {
    if (record.type === 'userMessage') {
      bound = !!record.clientId;
      offsets.push(record.clientId ? users.get(record.clientId) : i + 1);
    } else if (!bound) {
      offsets.push(i + 1);
    } else {
      const after = record.id ? replies.get(record.id) : undefined;
      const previous = offsets[i];
      offsets.push(
        previous !== undefined && after !== undefined && after > previous ? after : undefined,
      );
    }
  }
  return offsets;
}

/** RPC question cards are a projection of a tool, not an extra native chat boundary. */
export function projectLegacyTurn(
  turn: FullThread['turns'][number],
  facts: TurnFacts,
): FullThread['turns'][number] {
  const calls = [...facts.calls.values()].map((call, order) => ({ ...call, order }));
  const questionIds = legacyQuestionIds(
    turn.items,
    calls.map((call) => call.item),
  );
  const messages = turn.items.filter(
    (item) =>
      item.type === 'userMessage' ||
      (item.type === 'agentMessage' && !questionIds.has(item.id) && !asyncQuestions(item)),
  );
  const assistantById = new Map<string, AssistantRecord>();
  const inputs = new Map<string, number | undefined>();
  for (const record of facts.chat) {
    if (record.type === 'agentMessage' && record.id) assistantById.set(record.id, record);
    if (record.type === 'userMessage' && record.clientId) inputs.set(record.clientId, record.at);
  }
  // Legacy replay regenerates item IDs. Its chat offsets are usable only for a
  // complete, aligned projection with every available native anchor intact.
  const aligned =
    messages.length === facts.chat.length &&
    messages.every((item, index) => {
      const record = facts.chat[index];
      if (record.type !== item.type) return false;
      if (record.type === 'userMessage') return (item.clientId ?? undefined) === record.clientId;
      if (item.sourceMessageId != null) return item.sourceMessageId === record.id;
      if (assistantById.has(item.id) || item.startedAtMs != null) return item.id === record.id;
      return true;
    });
  const nativeIds = new Set([...turn.items.map((item) => item.id), ...questionIds.values()]);
  const gaps = aligned ? undefined : recordedGaps(messages, facts.chat);
  const missing = calls.flatMap((call) => {
    if (nativeIds.has(call.item.id)) return [];
    const chatOffset = gaps ? gaps[call.chatOffset] : call.chatOffset;
    // No RPC input yet: the next read joins the call once its boundary exists.
    return chatOffset === undefined ? [] : [{ ...call, chatOffset }];
  });
  const callById = new Map(calls.map((call) => [call.item.id, call.item]));
  const orderById = new Map(calls.map((call) => [call.item.id, call.order]));
  let chat = 0;
  let index = 0;
  const items: LegacyItem[] = [];
  function flush(order = Number.POSITIVE_INFINITY) {
    while (
      index < missing.length &&
      missing[index].chatOffset <= chat &&
      missing[index].order < order
    ) {
      items.push(missing[index++].item);
    }
  }
  for (const item of turn.items) {
    const questionId = questionIds.get(item.id);
    const question = questionId !== undefined || !!asyncQuestions(item);
    if (item.type === 'userMessage' || (item.type === 'agentMessage' && !question)) {
      flush();
      chat++;
    } else {
      // A known native call or question call anchors other tools in the same chat gap.
      // exec-* command IDs and call_* tool IDs do not establish a shared identity.
      const order = orderById.get(questionId ?? item.id);
      if (order !== undefined) {
        flush(order);
      } else if (typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)) {
        while (index < missing.length && missing[index].chatOffset <= chat) {
          const candidate = missing[index];
          if (candidate.chatOffset === chat) {
            const at = candidate.item.startedAtMs;
            // Equal or absent times establish no cross-source order. Keep the RPC sequence.
            if (typeof at !== 'number' || !Number.isFinite(at) || at >= item.startedAtMs) break;
          }
          items.push(missing[index++].item);
        }
      }
    }
    // Only identical native call IDs permit combining RPC execution fields and persisted bodies.
    const nativeCall = !question && callById.get(item.id);
    const projected = nativeCall ? { ...item, ...nativeCall } : item;
    if (nativeCall) markRolloutTool(projected, nativeCall);
    const slot = aligned ? facts.chat[chat - 1] : undefined;
    const identity = typeof item.sourceMessageId === 'string' ? item.sourceMessageId : item.id;
    const recorded =
      item.type === 'agentMessage' && !question
        ? (assistantById.get(identity) ?? (slot?.type === 'agentMessage' ? slot : undefined))
        : undefined;
    const at =
      item.type === 'userMessage'
        ? typeof item.clientId === 'string'
          ? inputs.get(item.clientId)
          : slot?.type === 'userMessage'
            ? slot.at
            : undefined
        : recorded?.at;
    const stamp = item.startedAtMs == null && at !== undefined;
    const sourceMessageId = questionId ?? recorded?.id;
    const explicitPhase = validPhase(item.phase);
    const phase = explicitPhase ?? recorded?.phase;
    const finalItem =
      stamp || sourceMessageId || (phase !== undefined && !explicitPhase)
        ? {
            ...projected,
            ...(stamp && { startedAtMs: at }),
            ...(sourceMessageId && { sourceMessageId }),
            ...(phase !== undefined && !explicitPhase && { phase }),
          }
        : projected;
    if (nativeCall && finalItem !== projected) markRolloutTool(finalItem, nativeCall);
    items.push(finalItem);
  }
  items.push(...missing.slice(index).map((call) => call.item));
  return { ...turn, items };
}

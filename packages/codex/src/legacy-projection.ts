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
  text: string;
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
  assistant: AssistantRecord[];
  plans: PlanEntry[];
  nextPlanEventSeq: number;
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
  const ordinary = turn.items.filter(
    (item) => item.type === 'agentMessage' && !questionIds.has(item.id) && !asyncQuestions(item),
  );
  // Text is only an equality guard for the entire ordered projection, not an identity lookup.
  const sameOrder =
    ordinary.length === facts.assistant.length &&
    ordinary.every((item, index) => item.text === facts.assistant[index].text);
  const assistantById = new Map(
    facts.assistant.flatMap((record) => (record.id ? [[record.id, record] as const] : [])),
  );
  const nativeIds = new Set([...turn.items.map((item) => item.id), ...questionIds.values()]);
  const missing = calls.filter((call) => !nativeIds.has(call.item.id));
  const callById = new Map(calls.map((call) => [call.item.id, call.item]));
  const orderById = new Map(calls.map((call) => [call.item.id, call.order]));
  let chat = 0;
  let index = 0;
  let answer = 0;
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
    if (nativeCall) markRolloutTool(projected);
    const ordered =
      sameOrder && item.type === 'agentMessage' && !question
        ? facts.assistant[answer++]
        : undefined;
    const identity = typeof item.sourceMessageId === 'string' ? item.sourceMessageId : item.id;
    const recorded =
      item.type === 'agentMessage' && !question
        ? (assistantById.get(identity) ?? ordered)
        : undefined;
    const sourceMessageId = questionId ?? recorded?.id;
    const explicitPhase = validPhase(item.phase);
    const phase = explicitPhase ?? recorded?.phase;
    items.push(
      sourceMessageId || (phase !== undefined && !explicitPhase)
        ? {
            ...projected,
            ...(sourceMessageId && { sourceMessageId }),
            ...(phase !== undefined && !explicitPhase && { phase }),
          }
        : projected,
    );
  }
  items.push(...missing.slice(index).map((call) => call.item));
  return { ...turn, items };
}

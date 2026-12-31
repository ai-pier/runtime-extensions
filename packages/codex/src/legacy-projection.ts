import { asyncQuestions, isChatAgentItem, legacyQuestionIds } from './questions.ts';
import {
  assistantTextHash,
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
  textHash?: string;
  empty?: boolean;
  asyncDelivery?: boolean;
}
export interface UserRecord {
  type: 'userMessage';
  clientId?: string;
  at?: number;
}
export type ChatRecord = AssistantRecord | UserRecord;

export interface PlanEntry {
  callId: string;
  chatOffset: number;
  fingerprint?: string;
  fromEventMsg: boolean;
  paired: boolean;
}
export interface TurnFacts {
  calls: Map<string, LegacyCall>;
  chat: ChatRecord[];
  plans: PlanEntry[];
  nextPlanEventSeq: number;
}

interface RolloutSegment {
  user?: { record: UserRecord; chatIndex: number };
  assistants: { record: AssistantRecord; chatIndex: number }[];
}

interface RpcSegment {
  user?: { item: LegacyItem; messageIndex: number };
  assistants: { item: LegacyItem; messageIndex: number }[];
}

interface ChatAlignment {
  matchedRecords: (ChatRecord | undefined)[];
  gaps: (number | undefined)[];
}

function normalizedClientId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isEmptyAssistantPlaceholder(item: LegacyItem): boolean {
  return item.type === 'agentMessage' && (typeof item.text !== 'string' || item.text.length === 0);
}

function buildClaimedAssistantIds(
  messages: readonly LegacyItem[],
  assistantById: ReadonlyMap<string, AssistantRecord>,
): Map<string, number | 'ambiguous'> {
  const claimed = new Map<string, number | 'ambiguous'>();
  for (const [index, item] of messages.entries()) {
    if (item.type !== 'agentMessage') continue;
    const explicitId =
      typeof item.sourceMessageId === 'string'
        ? item.sourceMessageId
        : assistantById.has(item.id)
          ? item.id
          : undefined;
    if (!explicitId) continue;
    claimed.set(explicitId, claimed.has(explicitId) ? 'ambiguous' : index);
  }
  return claimed;
}

function chatItemMatchesRecord(
  messageIndex: number,
  item: LegacyItem,
  record: ChatRecord,
  assistantById: ReadonlyMap<string, AssistantRecord>,
  claimedAssistantIds: ReadonlyMap<string, number | 'ambiguous'>,
): boolean {
  if (record.type !== item.type) return false;
  if (record.type === 'userMessage') {
    return normalizedClientId(item.clientId) === record.clientId;
  }
  if (item.sourceMessageId != null) return item.sourceMessageId === record.id;
  if (
    assistantById.has(item.id) ||
    (item.startedAtMs != null && !(record.asyncDelivery && item.delivery === 'async'))
  ) {
    return item.id === record.id;
  }
  if (record.id !== undefined) {
    const claimedBy = claimedAssistantIds.get(record.id);
    if (claimedBy !== undefined && claimedBy !== messageIndex) return false;
  }
  if (isEmptyAssistantPlaceholder(item) && !record.empty) return false;
  const itemPhase = validPhase(item.phase);
  if (itemPhase && record.phase && itemPhase !== record.phase) return false;
  if (record.textHash !== undefined && typeof item.text === 'string') {
    if (assistantTextHash(item.text) !== record.textHash) return false;
  }
  return true;
}

function splitRolloutSegments(records: readonly ChatRecord[]): RolloutSegment[] {
  const segments: RolloutSegment[] = [];
  for (const [chatIndex, record] of records.entries()) {
    if (record.type === 'userMessage') {
      segments.push({ user: { record, chatIndex }, assistants: [] });
    } else {
      if (!segments.length) segments.push({ assistants: [] });
      segments[segments.length - 1].assistants.push({ record, chatIndex });
    }
  }
  return segments;
}

function splitRpcSegments(messages: readonly LegacyItem[]): RpcSegment[] {
  const segments: RpcSegment[] = [];
  for (const [messageIndex, item] of messages.entries()) {
    if (item.type === 'userMessage') {
      segments.push({ user: { item, messageIndex }, assistants: [] });
    } else {
      if (!segments.length) segments.push({ assistants: [] });
      segments[segments.length - 1].assistants.push({ item, messageIndex });
    }
  }
  return segments;
}

function countClientIds(clientIds: Iterable<string | undefined>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of clientIds) {
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** Active RPC pages can contain uncommitted output placeholders. A rollout
 * gap after a client input starts at that input in the RPC projection, even
 * when the two snapshots have different numbers of chat items. */
function recordedGaps(
  messages: readonly LegacyItem[],
  records: TurnFacts['chat'],
  recordToMessageIndex?: readonly (number | undefined)[],
) {
  const users = new Map<string, number>();
  const replies = new Map<string, number>();
  for (const [i, m] of messages.entries()) {
    const clientId = m.type === 'userMessage' ? normalizedClientId(m.clientId) : undefined;
    if (clientId) users.set(clientId, i + 1);
    if (m.type === 'agentMessage') {
      replies.set(typeof m.sourceMessageId === 'string' ? m.sourceMessageId : m.id, i + 1);
    }
  }
  const offsets: (number | undefined)[] = [0];
  let bound = false;
  for (const [i, record] of records.entries()) {
    const matched = recordToMessageIndex?.[i];
    if (matched !== undefined) {
      if (record.type === 'userMessage') bound = !!record.clientId;
      offsets.push(matched + 1);
      continue;
    }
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

function alignLegacyChat(
  turn: FullThread['turns'][number],
  messages: readonly LegacyItem[],
  records: TurnFacts['chat'],
  assistantById: ReadonlyMap<string, AssistantRecord>,
): ChatAlignment {
  const claimedAssistantIds = buildClaimedAssistantIds(messages, assistantById);

  // Legacy replay regenerates item IDs. Full exact alignment applies to any turn status
  // when every available native anchor, phase, and message digest agrees.
  if (
    messages.length === records.length &&
    messages.every((item, index) =>
      chatItemMatchesRecord(index, item, records[index], assistantById, claimedAssistantIds),
    )
  ) {
    return {
      matchedRecords: [...records],
      gaps: Array.from({ length: records.length + 1 }, (_, index) => index),
    };
  }

  const matchedRecords: (ChatRecord | undefined)[] = Array.from(
    { length: messages.length },
    () => undefined,
  );
  if (turn.status !== 'inProgress') {
    return {
      matchedRecords,
      gaps: recordedGaps(messages, records),
    };
  }

  // Active turns can include trailing uncommitted placeholders, newly steered user inputs,
  // or in-flight replies not yet flushed to rollout. Anchor by user input segments so
  // committed prefixes retain native sourceMessageId/at/phase without risking misbinding.
  const recordToMessageIndex: (number | undefined)[] = Array.from(
    { length: records.length },
    () => undefined,
  );
  const rolloutSegments = splitRolloutSegments(records);
  const rpcSegments = splitRpcSegments(messages);
  const rolloutClientCounts = countClientIds(
    rolloutSegments.map((segment) => segment.user?.record.clientId),
  );
  const rpcClientCounts = countClientIds(
    rpcSegments.map((segment) => normalizedClientId(segment.user?.item.clientId)),
  );
  const isUniqueAnchor = (clientId: string | undefined): clientId is string =>
    !!clientId && rolloutClientCounts.get(clientId) === 1 && rpcClientCounts.get(clientId) === 1;

  let rpcSegIndex = 0;
  if (
    rolloutSegments.length > 0 &&
    rolloutSegments[0].user &&
    rpcSegments.length > 1 &&
    !rpcSegments[0].user &&
    rpcSegments[0].assistants.every((entry) => isEmptyAssistantPlaceholder(entry.item)) &&
    isUniqueAnchor(rolloutSegments[0].user.record.clientId) &&
    normalizedClientId(rpcSegments[1].user?.item.clientId) ===
      rolloutSegments[0].user.record.clientId
  ) {
    rpcSegIndex = 1;
  }

  let previousSegmentClean = true;
  for (let rolloutSegIndex = 0; rolloutSegIndex < rolloutSegments.length; rolloutSegIndex++) {
    if (rpcSegIndex >= rpcSegments.length) break;
    const rSeg = rolloutSegments[rolloutSegIndex];
    const mSeg = rpcSegments[rpcSegIndex];

    const rHasUser = rSeg.user !== undefined;
    const mHasUser = mSeg.user !== undefined;
    if (rHasUser !== mHasUser) break;

    if (rSeg.user && mSeg.user) {
      const rClientId = rSeg.user.record.clientId;
      const mClientId = normalizedClientId(mSeg.user.item.clientId);
      if (rClientId !== mClientId) break;
      if (!previousSegmentClean && !isUniqueAnchor(rClientId)) break;
      matchedRecords[mSeg.user.messageIndex] = rSeg.user.record;
      recordToMessageIndex[rSeg.user.chatIndex] = mSeg.user.messageIndex;
    } else if (!previousSegmentClean) {
      break;
    }
    rpcSegIndex++;

    const ra = rSeg.assistants.length;
    const ma = mSeg.assistants.length;
    const isTailRolloutSegment = rolloutSegIndex === rolloutSegments.length - 1;

    let committedCount = ma;
    while (
      committedCount > 0 &&
      isEmptyAssistantPlaceholder(mSeg.assistants[committedCount - 1].item)
    ) {
      committedCount--;
    }
    const trailingEmptyCount = ma - committedCount;

    if (ra === 0) {
      previousSegmentClean = isTailRolloutSegment || committedCount === 0;
      continue;
    }
    if (ra > ma) {
      previousSegmentClean = false;
      continue;
    }

    const bindCount =
      ra === committedCount
        ? ra
        : isTailRolloutSegment && ra < committedCount
          ? ra
          : isTailRolloutSegment && ra > committedCount && ra <= committedCount + trailingEmptyCount
            ? committedCount
            : 0;
    if (bindCount === 0) {
      previousSegmentClean = false;
      continue;
    }

    const prefixMatches = rSeg.assistants.slice(0, bindCount).every((rEntry, k) => {
      const mEntry = mSeg.assistants[k];
      return chatItemMatchesRecord(
        mEntry.messageIndex,
        mEntry.item,
        rEntry.record,
        assistantById,
        claimedAssistantIds,
      );
    });
    if (!prefixMatches) {
      previousSegmentClean = false;
      continue;
    }

    const allowedTailIds = new Set(
      rSeg.assistants
        .slice(bindCount)
        .flatMap((entry) => (entry.record.id ? [entry.record.id] : [])),
    );
    const unmatchedTailConflicts = mSeg.assistants.slice(bindCount).some((entry) => {
      const explicitId =
        typeof entry.item.sourceMessageId === 'string' ? entry.item.sourceMessageId : entry.item.id;
      return assistantById.has(explicitId) && !allowedTailIds.has(explicitId);
    });
    if (unmatchedTailConflicts) {
      previousSegmentClean = false;
      continue;
    }

    for (let k = 0; k < bindCount; k++) {
      matchedRecords[mSeg.assistants[k].messageIndex] = rSeg.assistants[k].record;
      recordToMessageIndex[rSeg.assistants[k].chatIndex] = mSeg.assistants[k].messageIndex;
    }
    previousSegmentClean = ra === committedCount;
  }

  return {
    matchedRecords,
    gaps: recordedGaps(messages, records, recordToMessageIndex),
  };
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
    (item) => item.type === 'userMessage' || (isChatAgentItem(item) && !questionIds.has(item.id)),
  );
  const assistantById = new Map<string, AssistantRecord>();
  const inputs = new Map<string, number | undefined>();
  for (const record of facts.chat) {
    if (record.type === 'agentMessage' && record.id) assistantById.set(record.id, record);
    if (record.type === 'userMessage' && record.clientId) inputs.set(record.clientId, record.at);
  }
  const alignment = alignLegacyChat(turn, messages, facts.chat, assistantById);
  const nativeIds = new Set([...turn.items.map((item) => item.id), ...questionIds.values()]);
  const missing = calls.flatMap((call) => {
    if (nativeIds.has(call.item.id)) return [];
    const chatOffset = alignment.gaps[call.chatOffset];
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
    const isChatBoundary =
      item.type === 'userMessage' || (item.type === 'agentMessage' && !question);
    if (isChatBoundary) {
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
    const slot = isChatBoundary ? alignment.matchedRecords[chat - 1] : undefined;
    const identity = typeof item.sourceMessageId === 'string' ? item.sourceMessageId : item.id;
    const recorded =
      item.type === 'agentMessage' && !question
        ? (assistantById.get(identity) ?? (slot?.type === 'agentMessage' ? slot : undefined))
        : undefined;
    const clientId = item.type === 'userMessage' ? normalizedClientId(item.clientId) : undefined;
    const at =
      item.type === 'userMessage'
        ? slot?.type === 'userMessage'
          ? slot.at
          : clientId
            ? inputs.get(clientId)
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

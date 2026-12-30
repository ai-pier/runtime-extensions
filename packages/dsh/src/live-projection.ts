import { createHash, randomUUID } from 'node:crypto';
import type { JSONRPCID } from 'json-rpc-2.0';
import type {
  Activity,
  Approval,
  Decision,
  Message,
  NativeSession,
  ReplySettings,
  SessionTurnFailure,
  StepStatus,
  ToolBody,
  TurnSummary,
} from '@ai-pier/core';
import {
  parseDshConfigOptions,
  type DshConfigOption,
  type DshPermissionResponse,
} from './acp-protocol.ts';
import { activityFromTurnStatus, type DshLastTurnFact } from './storage-jsonl.ts';
import { buildTurnRanges, type DshTranscriptSnapshot, type StoredToolBody } from './transcript.ts';

export { applyLiveSessionUpdate, buildApprovalCard } from './live-updates.ts';

export interface PendingApprovalEntry {
  readonly key: string;
  readonly sessionId: string;
  readonly toolCallId?: string;
  readonly createdAt: string;
  readonly card: Approval;
  readonly optionFor: Partial<Record<Decision, string>>;
  resolve(response: DshPermissionResponse): void;
}

export interface LiveToolEntry {
  readonly callId: string;
  readonly name: string;
  status: StepStatus;
  input?: unknown;
  output?: unknown;
  at: string;
  completedAt?: string;
}

export interface LiveAssistantEntry {
  readonly id: string;
  readonly kind: 'reasoning' | 'text';
  text: string;
  at: string;
  phase?: 'commentary' | 'final_answer';
}

export interface LiveTurnState {
  readonly turnId: string;
  readonly turnNumber: number;
  readonly localAttemptId: string;
  /** Cold turn ID already anchored to this live turn for stable 1:1 matching across reads. */
  matchedColdTurnId?: string;
  readonly startedAt: string;
  readonly userText: string;
  readonly clientMessageId?: string;
  /** Cold turn count observed right before this turn began (lower bound for matching). */
  readonly coldTurnIndexBeforeStart: number;
  promptRequestId?: JSONRPCID;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  completedAt?: string;
  failure?: SessionTurnFailure;
  cancelling: boolean;
  textSegmentIndex: number;
  entries: Array<
    { kind: 'assistant'; item: LiveAssistantEntry } | { kind: 'tool'; item: LiveToolEntry }
  >;
  readonly toolByCallId: Map<string, LiveToolEntry>;
  readonly assistantByKey: Map<string, LiveAssistantEntry>;
  readonly approvals: Map<string, PendingApprovalEntry>;
  completion: Promise<void>;
  resolveCompletion: () => void;
}

export interface LiveSessionState {
  readonly nativeId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  recencyAt: string;
  activatedOnClient: boolean;
  busy: boolean;
  /** Monotonic lower-bound index of cold turns already consumed by pruned completed live turns. */
  consumedColdTurnCount: number;
  configOptions?: DshConfigOption[];
  staleApproval?: { at: string };
  lastFailure?: SessionTurnFailure;
  /** Event timestamp (ms) of the latest in-memory turn lifecycle transition (never bumped by session/title). */
  lastTurnTimeMs?: number;
  /** Terminal status of the latest in-memory turn (survives completedTurns pruning). */
  lastTerminalStatus?: 'completed' | 'failed' | 'interrupted';
  activeTurn?: LiveTurnState;
  completedTurns: LiveTurnState[];
}

function isUnpersistedFailedAttempt(turn: LiveTurnState, hasColdStorage: boolean): boolean {
  if (turn.status !== 'failed' && turn.status !== 'interrupted') return false;
  if (turn.matchedColdTurnId) return false;
  return hasColdStorage || turn.entries.length === 0;
}

/**
 * Retire local pre-persistence failed/interrupted attempts and compute the next canonical
 * 1-based turn number strictly from persisted storage plus committed live turns.
 */
export function allocateNextLiveTurn(
  session: LiveSessionState,
  persistedMaxTurnNumber: number,
  hasColdStorage: boolean,
): { turnId: string; turnNumber: number } {
  session.completedTurns = session.completedTurns.filter(
    (completed) => !isUnpersistedFailedAttempt(completed, hasColdStorage),
  );
  let maxTurnNo = Math.max(0, persistedMaxTurnNumber);
  const scanTurnId = (id: string | undefined) => {
    if (!id) return;
    const match = /^turn-(\d+)$/.exec(id);
    if (match) maxTurnNo = Math.max(maxTurnNo, Number(match[1]));
  };
  for (const completed of session.completedTurns) {
    maxTurnNo = Math.max(maxTurnNo, completed.turnNumber);
    scanTurnId(completed.matchedColdTurnId);
  }
  if (session.activeTurn) {
    maxTurnNo = Math.max(maxTurnNo, session.activeTurn.turnNumber);
    scanTurnId(session.activeTurn.matchedColdTurnId);
  }
  const turnNumber = maxTurnNo + 1;
  return { turnId: `turn-${turnNumber}`, turnNumber };
}

export function createLiveTurnState(params: {
  turnId: string;
  turnNumber: number;
  startedAt: string;
  userText: string;
  coldTurnIndexBeforeStart: number;
  requestId?: string;
}): LiveTurnState {
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  return {
    turnId: params.turnId,
    turnNumber: params.turnNumber,
    localAttemptId: randomUUID().slice(0, 8),
    startedAt: params.startedAt,
    userText: params.userText,
    ...(params.requestId && { clientMessageId: params.requestId }),
    coldTurnIndexBeforeStart: params.coldTurnIndexBeforeStart,
    status: 'running',
    cancelling: false,
    textSegmentIndex: 0,
    entries: [],
    toolByCallId: new Map(),
    assistantByKey: new Map(),
    approvals: new Map(),
    completion,
    resolveCompletion,
  };
}

function appendLiveEntries(
  turnId: string,
  turn: LiveTurnState,
  existingMessages: readonly Message[],
  outMessages: Message[],
  toolBodies: Map<string, StoredToolBody>,
): void {
  const existingToolIds = new Set(
    existingMessages
      .filter((m) => m.turnId === turnId && m.presentation?.kind === 'tool')
      .map((m) => (m.presentation?.kind === 'tool' ? m.presentation.callId : undefined))
      .filter((v): v is string => Boolean(v)),
  );
  const existingAssistantTexts = new Set(
    existingMessages
      .filter((m) => m.turnId === turnId && m.role === 'assistant')
      .map((m) => `${m.presentation?.kind ?? 'text'}:${m.text}`),
  );
  const existingAssistantSourceIds = new Set(
    existingMessages
      .filter((m) => m.turnId === turnId && m.role === 'assistant' && m.sourceMessageId)
      .map((m) => `${m.presentation?.kind ?? 'text'}:${m.sourceMessageId}`),
  );

  for (const entry of turn.entries) {
    if (entry.kind === 'assistant') {
      const item = entry.item;
      const kindKey = item.kind === 'reasoning' ? 'reasoning' : 'text';
      const sourceMessageId = item.kind === 'reasoning' ? `${item.id}:reasoning` : item.id;
      if (
        existingAssistantSourceIds.has(`${kindKey}:${sourceMessageId}`) ||
        existingAssistantTexts.has(`${kindKey}:${item.text}`)
      ) {
        continue;
      }
      const isProvisionalText = turn.status === 'running' && item.kind === 'text';
      outMessages.push({
        id: isProvisionalText ? `live:${turnId}:${item.id}` : `${turnId}:${kindKey}:${item.id}`,
        sourceMessageId,
        turnId,
        nativeType: item.kind === 'reasoning' ? 'assistant/reasoning' : 'assistant/message',
        role: 'assistant',
        text: item.text,
        at: item.at,
        ...(item.kind === 'reasoning' && { presentation: { kind: 'reasoning' } }),
        ...(item.phase && { phase: item.phase }),
        ...(isProvisionalText && { provisional: true }),
      });
    } else {
      const tool = entry.item;
      if (existingToolIds.has(tool.callId)) continue;
      const body: ToolBody = {
        ...(tool.input !== undefined && { input: tool.input }),
        ...(tool.output !== undefined && { output: tool.output }),
      };
      const revision = createHash('sha256')
        .update(JSON.stringify([turnId, tool.callId, tool.status, body]))
        .digest('base64url');
      toolBodies.set(`${turnId}/${tool.callId}`, {
        turnId,
        itemId: tool.callId,
        revision,
        body,
      });
      outMessages.push({
        id: `${turnId}:tool:${tool.callId}`,
        turnId,
        nativeType: 'tool/call',
        role: 'tool',
        text: tool.name,
        at: tool.at,
        ...(tool.completedAt && { completedAt: tool.completedAt }),
        presentation: {
          kind: 'tool',
          name: tool.name,
          callId: tool.callId,
          status: tool.status,
          ...body,
        },
      });
    }
  }
}

/**
 * Single source of truth for projecting a DSH session's activity state across
 * both directory listing (`list()`) and merged detail reads (`read()` / `lookup()`).
 * Uses turn-level facts exclusively so non-turn metadata updates (e.g. `session/title`)
 * and empty-message turns never cause drift between `list()` and `read()`.
 */
export function projectSessionActivity(options: {
  live?: LiveSessionState;
  coldLastTurn?: DshLastTurnFact;
}): Activity {
  const { live, coldLastTurn } = options;
  const activeTurn = live?.activeTurn;
  const firstApproval = activeTurn?.approvals.values().next().value;
  if (firstApproval) {
    return { state: 'waiting-approval', since: firstApproval.createdAt };
  }
  if (activeTurn) {
    return { state: 'running', since: activeTurn.startedAt };
  }
  if (live?.lastTurnTimeMs !== undefined) {
    if (coldLastTurn?.timeMs !== undefined && coldLastTurn.timeMs > live.lastTurnTimeMs) {
      return coldLastTurn.activity;
    }
    const liveStatus = live.lastTerminalStatus ?? live.completedTurns.at(-1)?.status;
    if (liveStatus !== undefined) {
      return activityFromTurnStatus(liveStatus);
    }
    if (live.lastFailure) {
      return { state: 'failed' };
    }
  }
  return coldLastTurn?.activity ?? { state: 'idle' };
}

export function mergeColdAndLive(
  nativeId: string,
  cold: DshTranscriptSnapshot | undefined,
  live: LiveSessionState | undefined,
  supportsImageInput: boolean,
):
  | {
      snapshot: DshTranscriptSnapshot;
      activity: Activity;
      approvals: Approval[];
      staleApproval?: { at: string };
      interruptibleTurnId?: string;
      replySelection?: ReplySettings;
      lastFailure?: SessionTurnFailure;
    }
  | undefined {
  if (!cold && !live) return undefined;

  const coldMessages = cold ? [...cold.messages] : [];
  const coldRanges = cold ? [...cold.ranges] : [];
  const toolBodies = new Map<string, StoredToolBody>(cold ? cold.toolBodies : []);
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string; durationMs?: number }
  >();
  for (const range of coldRanges) {
    turnMeta.set(range.id, {
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
      ...(range.durationMs !== undefined && { durationMs: range.durationMs }),
    });
  }

  const coldUserTextByRangeIndex = coldRanges.map((range) => {
    for (let i = range.start; i < range.end; i++) {
      const m = coldMessages[i];
      if (m?.role === 'user') return m.text;
    }
    return undefined;
  });

  const liveTurns: LiveTurnState[] = live
    ? [...live.completedTurns, ...(live.activeTurn ? [live.activeTurn] : [])]
    : [];
  const consumedColdIndices = new Set<number>();
  const matchedColdIndexByTurn = new Map<LiveTurnState, number>();
  const fullyPersistedCompleted = new Set<LiveTurnState>();

  let searchStart = live?.consumedColdTurnCount ?? 0;
  let nextConsumedColdTurnCount = searchStart;
  for (const turn of liveTurns) {
    let matchedIdx = -1;
    const minIndex = Math.max(searchStart, turn.coldTurnIndexBeforeStart);
    if (turn.matchedColdTurnId) {
      const byId = coldRanges.findIndex(
        (r, idx) =>
          idx >= minIndex && !consumedColdIndices.has(idx) && r.id === turn.matchedColdTurnId,
      );
      if (byId >= 0) matchedIdx = byId;
    }
    if (matchedIdx < 0) {
      for (let idx = minIndex; idx < coldRanges.length; idx++) {
        if (consumedColdIndices.has(idx)) continue;
        if (coldUserTextByRangeIndex[idx] === turn.userText) {
          matchedIdx = idx;
          break;
        }
      }
    }
    if (matchedIdx >= 0) {
      consumedColdIndices.add(matchedIdx);
      matchedColdIndexByTurn.set(turn, matchedIdx);
      searchStart = matchedIdx + 1;
      const coldRange = coldRanges[matchedIdx]!;
      turn.matchedColdTurnId = coldRange.id;
      if (turn.status !== 'running' && coldRange.status !== 'running') {
        fullyPersistedCompleted.add(turn);
        nextConsumedColdTurnCount = Math.max(nextConsumedColdTurnCount, matchedIdx + 1);
      }
    }
  }

  if (live && fullyPersistedCompleted.size > 0) {
    live.consumedColdTurnCount = Math.max(live.consumedColdTurnCount, nextConsumedColdTurnCount);
    live.completedTurns = live.completedTurns.filter((t) => !fullyPersistedCompleted.has(t));
  }

  const messages: Message[] = [];
  const coldMaxTurnNumber = cold?.maxPersistedTurnNumber ?? 0;
  const retiredUnpersisted = new Set<LiveTurnState>();
  const extraByColdIndex = new Map<number, LiveTurnState>();
  const unpersistedTurns: LiveTurnState[] = [];
  for (let i = 0; i < liveTurns.length; i++) {
    const turn = liveTurns[i]!;
    if (fullyPersistedCompleted.has(turn)) continue;
    const matchedIdx = matchedColdIndexByTurn.get(turn);
    if (matchedIdx !== undefined) {
      extraByColdIndex.set(matchedIdx, turn);
      continue;
    }
    const isUnpersistedTerminalFailure =
      (turn.status === 'failed' || turn.status === 'interrupted') &&
      !turn.matchedColdTurnId &&
      (cold !== undefined || turn.entries.length === 0);
    const hasLaterWork =
      i < liveTurns.length - 1 ||
      (cold !== undefined && (coldMaxTurnNumber >= turn.turnNumber || turnMeta.has(turn.turnId)));
    if (isUnpersistedTerminalFailure && hasLaterWork) {
      retiredUnpersisted.add(turn);
      continue;
    }
    unpersistedTurns.push(turn);
  }
  if (live && retiredUnpersisted.size > 0) {
    live.completedTurns = live.completedTurns.filter((t) => !retiredUnpersisted.has(t));
  }

  for (let idx = 0; idx < coldRanges.length; idx++) {
    const range = coldRanges[idx]!;
    const slice = coldMessages.slice(range.start, range.end);
    const liveOverlay = extraByColdIndex.get(idx);
    if (!liveOverlay) {
      messages.push(...slice);
      continue;
    }
    // Keep the live turnId stable while the turn is running so interruptibleTurnId never drifts
    // when the user prompt lands in SQLite mid-turn.
    const mergedTurnId = liveOverlay.status === 'running' ? liveOverlay.turnId : range.id;
    const rewrittenSlice: Message[] = [];
    for (const msg of slice) {
      const nextMsg: Message = {
        ...msg,
        turnId: mergedTurnId,
        ...(msg.role === 'user' &&
          liveOverlay.clientMessageId &&
          !msg.sourceMessageId && { sourceMessageId: liveOverlay.clientMessageId }),
      };
      if (
        mergedTurnId !== range.id &&
        msg.presentation?.kind === 'tool' &&
        msg.presentation.callId
      ) {
        const storedBody = toolBodies.get(`${range.id}/${msg.presentation.callId}`);
        if (storedBody) {
          toolBodies.set(`${mergedTurnId}/${msg.presentation.callId}`, {
            ...storedBody,
            turnId: mergedTurnId,
          });
        }
      }
      rewrittenSlice.push(nextMsg);
      messages.push(nextMsg);
    }
    turnMeta.set(mergedTurnId, {
      status: liveOverlay.status,
      startedAt: range.startedAt ?? liveOverlay.startedAt,
      ...(liveOverlay.completedAt && { completedAt: liveOverlay.completedAt }),
    });
    appendLiveEntries(mergedTurnId, liveOverlay, rewrittenSlice, messages, toolBodies);
  }

  for (const turn of unpersistedTurns) {
    // Isolate an unpersisted attempt whose turnId would collide with an existing cold turn.
    const turnId = turnMeta.has(turn.turnId) ? `unpersisted-${turn.localAttemptId}` : turn.turnId;
    turnMeta.set(turnId, {
      status: turn.status,
      startedAt: turn.startedAt,
      ...(turn.completedAt && { completedAt: turn.completedAt }),
    });
    messages.push({
      id: `${turnId}:user`,
      ...(turn.clientMessageId && { sourceMessageId: turn.clientMessageId }),
      turnId,
      nativeType: 'user/message',
      role: 'user',
      text: turn.userText,
      at: turn.startedAt,
    });
    appendLiveEntries(turnId, turn, [], messages, toolBodies);
  }

  const ranges = buildTurnRanges(messages, turnMeta);
  const activeTurn = live?.activeTurn;
  const approvals = activeTurn ? [...activeTurn.approvals.values()].map((a) => a.card) : [];
  const activity = projectSessionActivity({
    live,
    coldLastTurn: cold?.lastTurn,
  });

  const liveCatalog = live?.configOptions
    ? parseDshConfigOptions(live.configOptions, supportsImageInput)
    : undefined;
  const replySelection = liveCatalog?.replyModels.current ?? cold?.replySelection;
  const lastFailure =
    activity.state === 'failed' ? (live?.lastFailure ?? cold?.lastFailure) : undefined;

  const updatedAt =
    live && (!cold || live.updatedAt > cold.session.updatedAt)
      ? live.updatedAt
      : (cold?.session.updatedAt ?? new Date(0).toISOString());
  const recencyAt =
    live && (!cold || live.recencyAt > (cold.session.recencyAt ?? ''))
      ? live.recencyAt
      : (cold?.session.recencyAt ?? updatedAt);

  const session: NativeSession = {
    nativeId,
    title: cold?.session.title || live?.title || '',
    cwd: cold?.session.cwd || live?.cwd || '',
    updatedAt,
    recencyAt,
    activity,
  };

  return {
    snapshot: {
      session,
      messages,
      ranges,
      toolBodies,
      maxPersistedTurnNumber: coldMaxTurnNumber,
      ...(cold?.lastReplyModel && { lastReplyModel: cold.lastReplyModel }),
      ...(replySelection && { replySelection }),
      ...(lastFailure && { lastFailure }),
      revision: `${cold?.revision ?? 'live'}:${liveTurns.length}:${activeTurn?.entries.length ?? 0}`,
    },
    activity,
    approvals,
    ...(live?.staleApproval && { staleApproval: live.staleApproval }),
    ...(activeTurn &&
      activeTurn.status === 'running' && {
        interruptibleTurnId: activeTurn.turnId,
      }),
    ...(replySelection && { replySelection }),
    ...(lastFailure && { lastFailure }),
  };
}

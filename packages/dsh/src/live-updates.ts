import { createHash, randomUUID } from 'node:crypto';
import type { Approval, Decision, NativeChange } from '@ai-pier/core';
import type {
  DshConfigOption,
  DshPermissionRequestParams,
  DshSessionUpdateParams,
} from './acp-protocol.ts';
import type { LiveAssistantEntry, LiveSessionState, LiveTurnState } from './live-projection.ts';

/** Coalesce bursty `agent_message_chunk` full-text liveText publishes into ~25 fps frames. */
export const DEFAULT_CHUNK_THROTTLE_MS = 40;

interface PendingTextPublish {
  nativeId: string;
  turnId: string;
  observerId: string;
  item: LiveAssistantEntry;
}

interface TurnChunkThrottleState {
  session: LiveSessionState;
  publish: (change: NativeChange) => void;
  pending: Map<string, PendingTextPublish>;
  pendingThought?: { nativeId: string; turnId: string };
  timer?: ReturnType<typeof setTimeout>;
  lastPublishedAt: number;
  restoreApprovalsSet?: () => void;
}

const turnThrottleStates = new WeakMap<LiveTurnState, TurnChunkThrottleState>();
const sessionActiveTurn = new WeakMap<LiveSessionState, LiveTurnState>();

function emitLiveText(publish: (change: NativeChange) => void, entry: PendingTextPublish): void {
  publish({
    nativeId: entry.nativeId,
    scope: 'messages',
    changedTurn: entry.turnId,
    liveText: {
      turnId: entry.turnId,
      itemId: entry.item.id,
      observerId: entry.observerId,
      fromStart: true,
      text: entry.item.text,
      ...(entry.item.phase && { phase: entry.item.phase }),
    },
  });
}

function isLiveSessionState(value: LiveTurnState | LiveSessionState): value is LiveSessionState {
  return 'nativeId' in value && 'completedTurns' in value;
}

/**
 * Flush pending throttled `agent_message_chunk` frames queued for `target`
 * (either a `LiveTurnState` or a `LiveSessionState`) and cancel its pending timer.
 * Bound strictly per object instance via WeakMap with zero shared sessionId maps.
 */
export function flushPendingLiveText(
  target: LiveTurnState | LiveSessionState | undefined,
  detach = false,
): void {
  if (!target) return;
  const turn = isLiveSessionState(target)
    ? (target.activeTurn ?? sessionActiveTurn.get(target))
    : target;
  if (!turn) return;
  const state = turnThrottleStates.get(turn);
  if (!state) return;
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  if (state.pendingThought) {
    const thought = state.pendingThought;
    state.pendingThought = undefined;
    state.lastPublishedAt = Date.now();
    state.publish({
      nativeId: thought.nativeId,
      scope: 'messages',
      changedTurn: thought.turnId,
    });
  }
  if (state.pending.size > 0) {
    const entries = [...state.pending.values()];
    state.pending.clear();
    state.lastPublishedAt = Date.now();
    for (const entry of entries) {
      emitLiveText(state.publish, entry);
    }
  }
  if (detach) {
    state.restoreApprovalsSet?.();
    state.restoreApprovalsSet = undefined;
    if (sessionActiveTurn.get(state.session) === turn) {
      sessionActiveTurn.delete(state.session);
    }
    turnThrottleStates.delete(turn);
  }
}

function getOrCreateThrottleState(
  session: LiveSessionState,
  turn: LiveTurnState,
  publish: (change: NativeChange) => void,
): TurnChunkThrottleState {
  let state = turnThrottleStates.get(turn);
  if (!state) {
    state = {
      session,
      publish,
      pending: new Map(),
      lastPublishedAt: 0,
    };
    turnThrottleStates.set(turn, state);
    sessionActiveTurn.set(session, turn);
    // Intercept `turn.approvals.set` on this exact `LiveTurnState` instance so the
    // production `enqueuePermissionRequest` path flushes buffered text synchronously
    // right before publishing an approval notification — with zero cross-session bleed.
    if (turn.approvals && typeof turn.approvals.set === 'function') {
      const originalSet = turn.approvals.set;
      turn.approvals.set = function wrappedApprovalsSet(key, value) {
        flushPendingLiveText(turn);
        return originalSet.call(this, key, value);
      };
      state.restoreApprovalsSet = () => {
        if (turn.approvals.set !== originalSet) {
          turn.approvals.set = originalSet;
        }
      };
    }
    if (typeof turn.resolveCompletion === 'function') {
      const originalResolve = turn.resolveCompletion;
      turn.resolveCompletion = () => {
        flushPendingLiveText(turn, true);
        originalResolve();
      };
    }
  } else {
    state.publish = publish;
    sessionActiveTurn.set(session, turn);
  }
  return state;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickPermissionOption(
  options: DshPermissionRequestParams['options'],
  preferredKinds: readonly string[],
  pattern: RegExp,
): string | undefined {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) return match.optionId;
  }
  return options.find(
    (opt) =>
      !/^(allow|reject)_(once|always)$/.test(opt.kind ?? '') &&
      (pattern.test(opt.optionId) || pattern.test(opt.name)),
  )?.optionId;
}

/**
 * Project one-shot DSH ACP permission choices strictly fail-closed:
 * upstream @deepseek-ai/dsh-acp only supports one-shot allow/reject, so `always`
 * is NEVER projected even if an unexpected peer advertises `allow_always`.
 */
export function buildApprovalCard(
  params: DshPermissionRequestParams,
  cwd: string,
  toolNameHint?: string,
  session?: LiveSessionState,
): { card: Approval; optionFor: Partial<Record<Decision, string>> } {
  if (session) flushPendingLiveText(session);
  const onceId = pickPermissionOption(params.options, ['allow_once'], /allow|accept|approve/i);
  const declineId = pickPermissionOption(
    params.options,
    ['reject_once', 'reject_always'],
    /reject|deny|decline/i,
  );
  const optionFor: Partial<Record<Decision, string>> = {};
  const choices: Decision[] = [];
  if (onceId) {
    optionFor.accept = onceId;
    choices.push('accept');
  }
  if (declineId) {
    optionFor.decline = declineId;
    choices.push('decline');
  }
  const toolName =
    params.toolCall.name?.trim() ||
    params.toolCall.title?.trim() ||
    toolNameHint?.trim() ||
    params.toolCall.toolCallId ||
    'tool';
  const title = `DeepSeek Harness 请求执行 ${toolName}`;
  const rawInput = params.toolCall.rawInput;
  const inputText =
    rawInput !== undefined
      ? typeof rawInput === 'string'
        ? rawInput
        : JSON.stringify(rawInput).slice(0, 600)
      : '';
  const description = [cwd, inputText].filter(Boolean).join('\n') || toolName;
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        params.sessionId,
        params.toolCall.toolCallId ?? '',
        title,
        description,
        choices,
        randomUUID(),
      ]),
    )
    .digest('base64url');
  return { card: { key, title, description, choices }, optionFor };
}

export function applyLiveSessionUpdate(
  session: LiveSessionState,
  params: DshSessionUpdateParams,
  observerId: string,
  publish: (change: NativeChange) => void,
  onCatalogUpdate: (options: DshConfigOption[]) => void,
  throttleMs = DEFAULT_CHUNK_THROTTLE_MS,
): void {
  const update = params.update;
  const kind = update.sessionUpdate;
  const now = new Date().toISOString();
  session.updatedAt = now;

  if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk' && session.activeTurn) {
    flushPendingLiveText(session.activeTurn);
  }

  if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
    const parsed: DshConfigOption[] = [];
    for (const raw of update.configOptions) {
      const rec = asRecord(raw);
      if (rec && typeof rec.id === 'string') parsed.push(rec as DshConfigOption);
    }
    if (parsed.length > 0) {
      session.configOptions = parsed;
      onCatalogUpdate(parsed);
      publish({ nativeId: session.nativeId, scope: 'session' });
    }
    return;
  }

  const turn = session.activeTurn;
  if (!turn) return;
  const activeTurnId = turn.turnId;

  if (kind === 'agent_thought_chunk') {
    const existingThrottle = turnThrottleStates.get(turn);
    if (existingThrottle && existingThrottle.pending.size > 0) {
      if (existingThrottle.timer !== undefined) {
        clearTimeout(existingThrottle.timer);
        existingThrottle.timer = undefined;
      }
      const pendingEntries = [...existingThrottle.pending.values()];
      existingThrottle.pending.clear();
      existingThrottle.lastPublishedAt = Date.now();
      for (const entry of pendingEntries) {
        emitLiveText(existingThrottle.publish, entry);
      }
    }
    const content = asRecord(update.content);
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text) return;
    const nativeMsgId = typeof update.messageId === 'string' ? update.messageId.trim() : '';
    const itemId = nativeMsgId || `${activeTurnId}:thought-${turn.entries.length}`;
    const key = `reasoning:${itemId}`;
    let item = turn.assistantByKey.get(key);
    if (!item) {
      item = { id: itemId, kind: 'reasoning', text, at: now };
      turn.assistantByKey.set(key, item);
      turn.entries.push({ kind: 'assistant', item });
    } else {
      item.text += text;
    }
    if (throttleMs <= 0) {
      publish({ nativeId: session.nativeId, scope: 'messages', changedTurn: activeTurnId });
      return;
    }
    const throttle = getOrCreateThrottleState(session, turn, publish);
    const nowMs = Date.now();
    const elapsed = nowMs - throttle.lastPublishedAt;
    if (
      throttle.timer === undefined &&
      !throttle.pendingThought &&
      throttle.pending.size === 0 &&
      elapsed >= throttleMs
    ) {
      throttle.lastPublishedAt = nowMs;
      publish({ nativeId: session.nativeId, scope: 'messages', changedTurn: activeTurnId });
      return;
    }
    throttle.pendingThought = { nativeId: session.nativeId, turnId: activeTurnId };
    if (throttle.timer === undefined) {
      const delay = Math.max(1, throttleMs - elapsed);
      const timer = setTimeout(() => {
        throttle.timer = undefined;
        flushPendingLiveText(turn);
      }, delay);
      timer.unref?.();
      throttle.timer = timer;
    }
    return;
  }

  if (kind === 'agent_message_chunk') {
    const existingThrottle = turnThrottleStates.get(turn);
    if (existingThrottle?.pendingThought) {
      const thought = existingThrottle.pendingThought;
      existingThrottle.pendingThought = undefined;
      existingThrottle.publish({
        nativeId: thought.nativeId,
        scope: 'messages',
        changedTurn: thought.turnId,
      });
    }
    const content = asRecord(update.content);
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text) return;
    // Preserve the upstream native messageId unwrapped so liveText.itemId matches
    // cold assistant/message sourceMessageId 1:1 during mid-turn tool flushes.
    const nativeMsgId = typeof update.messageId === 'string' ? update.messageId.trim() : '';
    const itemId = nativeMsgId || `${activeTurnId}:msg-${turn.textSegmentIndex}`;
    const key = `text:${itemId}`;
    let item = turn.assistantByKey.get(key);
    if (!item) {
      item = { id: itemId, kind: 'text', text, at: now };
      turn.assistantByKey.set(key, item);
      turn.entries.push({ kind: 'assistant', item });
    } else {
      item.text += text;
    }
    // Stream exclusively through turn-anchored liveText (same contract as Codex):
    // turn-anchored items retire cleanly both via native messageId match mid-turn
    // and via canonical turnId terminal status once the turn settles.
    const pendingEntry: PendingTextPublish = {
      nativeId: session.nativeId,
      turnId: activeTurnId,
      observerId,
      item,
    };
    if (throttleMs <= 0) {
      emitLiveText(publish, pendingEntry);
      return;
    }
    const throttle = getOrCreateThrottleState(session, turn, publish);
    const nowMs = Date.now();
    const elapsed = nowMs - throttle.lastPublishedAt;
    if (throttle.timer === undefined && throttle.pending.size === 0 && elapsed >= throttleMs) {
      throttle.lastPublishedAt = nowMs;
      emitLiveText(publish, pendingEntry);
      return;
    }
    throttle.pending.set(item.id, pendingEntry);
    if (throttle.timer === undefined) {
      const delay = Math.max(1, throttleMs - elapsed);
      const timer = setTimeout(() => {
        throttle.timer = undefined;
        flushPendingLiveText(turn);
      }, delay);
      timer.unref?.();
      throttle.timer = timer;
    }
    return;
  }

  if (kind === 'tool_call') {
    const callId =
      typeof update.toolCallId === 'string' && update.toolCallId
        ? update.toolCallId
        : `call-${turn.entries.length}`;
    const name = typeof update.title === 'string' && update.title ? update.title : 'tool';
    let hadPriorText = false;
    for (const entry of turn.entries) {
      if (entry.kind === 'assistant' && entry.item.kind === 'text') {
        entry.item.phase = 'commentary';
        hadPriorText = true;
      }
    }
    if (hadPriorText) turn.textSegmentIndex++;
    let tool = turn.toolByCallId.get(callId);
    if (!tool) {
      tool = {
        callId,
        name,
        status: 'running',
        ...(update.rawInput !== undefined && { input: update.rawInput }),
        at: now,
      };
      turn.toolByCallId.set(callId, tool);
      turn.entries.push({ kind: 'tool', item: tool });
    }
    publish({
      nativeId: session.nativeId,
      scope: 'messages',
      changedTurn: activeTurnId,
      transition: {
        type: 'item.started',
        turnId: activeTurnId,
        itemId: callId,
        nativeType: 'tool/call',
      },
    });
    return;
  }

  if (kind === 'tool_call_update') {
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!callId) return;
    let tool = turn.toolByCallId.get(callId);
    if (!tool) {
      tool = { callId, name: 'tool', status: 'running', at: now };
      turn.toolByCallId.set(callId, tool);
      turn.entries.push({ kind: 'tool', item: tool });
    }
    const rawStatus = typeof update.status === 'string' ? update.status : '';
    if (rawStatus === 'completed') tool.status = 'completed';
    else if (rawStatus === 'failed') tool.status = 'failed';
    else if (rawStatus === 'cancelled') tool.status = 'interrupted';
    tool.completedAt = now;
    if (Array.isArray(update.content)) {
      const chunks: string[] = [];
      for (const item of update.content) {
        const inner = asRecord(asRecord(item)?.content);
        if (inner?.type === 'text' && typeof inner.text === 'string') chunks.push(inner.text);
      }
      if (chunks.length > 0) tool.output = chunks.join('\n');
    }
    publish({
      nativeId: session.nativeId,
      scope: 'messages',
      changedTurn: activeTurnId,
      transition: {
        type: 'item.completed',
        turnId: activeTurnId,
        itemId: callId,
        nativeType: 'tool/result',
      },
    });
  }
}

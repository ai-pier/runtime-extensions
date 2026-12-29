import { createHash, randomUUID } from 'node:crypto';
import type { JSONRPCID } from 'json-rpc-2.0';
import type {
  Activity,
  Approval,
  Decision,
  Message,
  NativeChange,
  NativeSession,
  NativeStreamUpdate,
  ReplySettings,
  SessionTurnFailure,
  StepStatus,
  ToolBody,
  TurnSummary,
} from '@ai-pier/core';
import {
  parseDshConfigOptions,
  type DshConfigOption,
  type DshPermissionRequestParams,
  type DshPermissionResponse,
  type DshSessionUpdateParams,
} from './acp-protocol.ts';
import { buildTurnRanges, type DshTranscriptSnapshot, type StoredToolBody } from './transcript.ts';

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
  readonly startedAt: string;
  readonly userText: string;
  readonly clientMessageId?: string;
  /** Number of cold turns known to exist before this live turn began (for exact deduplication). */
  readonly coldTurnIndexBeforeStart: number;
  promptRequestId?: JSONRPCID;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  completedAt?: string;
  failure?: SessionTurnFailure;
  cancelling: boolean;
  onStream?: (update: NativeStreamUpdate) => void;
  activeStreamMessageId?: string;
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
  configOptions?: DshConfigOption[];
  staleApproval?: { at: string };
  lastFailure?: SessionTurnFailure;
  activeTurn?: LiveTurnState;
  completedTurns: LiveTurnState[];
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

export function buildApprovalCard(
  params: DshPermissionRequestParams,
  cwd: string,
  toolNameHint?: string,
): { card: Approval; optionFor: Partial<Record<Decision, string>> } {
  const onceId = pickPermissionOption(params.options, ['allow_once'], /allow|accept|approve/i);
  const alwaysId = pickPermissionOption(params.options, ['allow_always'], /always/i);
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
  if (alwaysId && alwaysId !== onceId) {
    optionFor.always = alwaysId;
    choices.push('always');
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
  onConfigUpdate: (options: DshConfigOption[]) => void,
): void {
  const update = params.update;
  const kind = update.sessionUpdate;
  const now = new Date().toISOString();
  session.updatedAt = now;

  if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
    const parsed: DshConfigOption[] = [];
    for (const raw of update.configOptions) {
      const rec = asRecord(raw);
      if (rec && typeof rec.id === 'string') parsed.push(rec as DshConfigOption);
    }
    if (parsed.length > 0) {
      session.configOptions = parsed;
      onConfigUpdate(parsed);
      publish({ nativeId: session.nativeId, scope: 'session' });
    }
    return;
  }

  const turn = session.activeTurn;
  if (!turn) return;

  if (kind === 'agent_thought_chunk') {
    const content = asRecord(update.content);
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text) return;
    const msgId =
      typeof update.messageId === 'string' && update.messageId
        ? update.messageId
        : `thought-${turn.entries.length}`;
    const key = `reasoning:${msgId}`;
    let item = turn.assistantByKey.get(key);
    if (!item) {
      item = { id: `${turn.turnId}:reasoning:${msgId}`, kind: 'reasoning', text, at: now };
      turn.assistantByKey.set(key, item);
      turn.entries.push({ kind: 'assistant', item });
    } else {
      item.text += text;
    }
    publish({ nativeId: session.nativeId, scope: 'messages', changedTurn: turn.turnId });
    return;
  }

  if (kind === 'agent_message_chunk') {
    const content = asRecord(update.content);
    const text = typeof content?.text === 'string' ? content.text : '';
    if (!text) return;
    const msgId =
      typeof update.messageId === 'string' && update.messageId
        ? update.messageId
        : `${turn.turnId}:msg`;
    const key = `text:${msgId}`;
    let item = turn.assistantByKey.get(key);
    if (!item) {
      item = { id: `${turn.turnId}:text:${msgId}`, kind: 'text', text, at: now };
      turn.assistantByKey.set(key, item);
      turn.entries.push({ kind: 'assistant', item });
      turn.activeStreamMessageId = item.id;
      turn.onStream?.({ type: 'start', messageId: item.id, text });
    } else {
      item.text += text;
      turn.onStream?.({ type: 'delta', messageId: item.id, text });
    }
    publish({
      nativeId: session.nativeId,
      scope: 'messages',
      changedTurn: turn.turnId,
      liveText: {
        ...(turn.clientMessageId && { inputId: turn.clientMessageId }),
        turnId: turn.turnId,
        itemId: item.id,
        observerId,
        fromStart: true,
        text: item.text,
      },
    });
    return;
  }

  if (kind === 'tool_call') {
    const callId =
      typeof update.toolCallId === 'string' && update.toolCallId
        ? update.toolCallId
        : `call-${turn.entries.length}`;
    const name = typeof update.title === 'string' && update.title ? update.title : 'tool';
    for (const entry of turn.entries) {
      if (entry.kind === 'assistant' && entry.item.kind === 'text') {
        entry.item.phase = 'commentary';
      }
    }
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
      changedTurn: turn.turnId,
      transition: {
        type: 'item.started',
        turnId: turn.turnId,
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
      changedTurn: turn.turnId,
      transition: {
        type: 'item.completed',
        turnId: turn.turnId,
        itemId: callId,
        nativeType: 'tool/result',
      },
    });
  }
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

  const messages: Message[] = cold ? [...cold.messages] : [];
  const toolBodies = new Map<string, StoredToolBody>(cold ? cold.toolBodies : []);
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string; durationMs?: number }
  >();
  if (cold) {
    for (const range of cold.ranges) {
      turnMeta.set(range.id, {
        status: range.status,
        ...(range.startedAt && { startedAt: range.startedAt }),
        ...(range.completedAt && { completedAt: range.completedAt }),
        ...(range.durationMs !== undefined && { durationMs: range.durationMs }),
      });
    }
  }

  const coldTurnCount = cold?.ranges.length ?? 0;
  const liveTurns: LiveTurnState[] = live
    ? [...live.completedTurns, ...(live.activeTurn ? [live.activeTurn] : [])]
    : [];

  for (let i = 0; i < liveTurns.length; i++) {
    const turn = liveTurns[i]!;
    // If cold storage now has strictly more turns than existed before this live turn started,
    // the completed turn has already been durably persisted and does not need live overlay.
    if (turn.status !== 'running' && coldTurnCount > turn.coldTurnIndexBeforeStart) {
      continue;
    }
    turnMeta.set(turn.turnId, {
      status: turn.status,
      startedAt: turn.startedAt,
      ...(turn.completedAt && { completedAt: turn.completedAt }),
    });
    messages.push({
      id: `${turn.turnId}:user`,
      ...(turn.clientMessageId && { sourceMessageId: turn.clientMessageId }),
      turnId: turn.turnId,
      nativeType: 'user/message',
      role: 'user',
      text: turn.userText,
      at: turn.startedAt,
    });
    for (const entry of turn.entries) {
      if (entry.kind === 'assistant') {
        const item = entry.item;
        messages.push({
          id: item.id,
          sourceMessageId: item.id,
          turnId: turn.turnId,
          nativeType: item.kind === 'reasoning' ? 'assistant/reasoning' : 'assistant/message',
          role: 'assistant',
          text: item.text,
          at: item.at,
          ...(item.kind === 'reasoning' && { presentation: { kind: 'reasoning' } }),
          ...(item.phase && { phase: item.phase }),
          ...(turn.status === 'running' && item.kind === 'text' && { provisional: true }),
        });
      } else {
        const tool = entry.item;
        const body: ToolBody = {
          ...(tool.input !== undefined && { input: tool.input }),
          ...(tool.output !== undefined && { output: tool.output }),
        };
        const revision = createHash('sha256')
          .update(JSON.stringify([turn.turnId, tool.callId, tool.status, body]))
          .digest('base64url');
        toolBodies.set(`${turn.turnId}/${tool.callId}`, {
          turnId: turn.turnId,
          itemId: tool.callId,
          revision,
          body,
        });
        messages.push({
          id: `${turn.turnId}:tool:${tool.callId}`,
          turnId: turn.turnId,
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

  const ranges = buildTurnRanges(messages, turnMeta);
  const activeTurn = live?.activeTurn;
  const approvals = activeTurn ? [...activeTurn.approvals.values()].map((a) => a.card) : [];
  const firstApproval = activeTurn?.approvals.values().next().value;
  const activity: Activity = firstApproval
    ? { state: 'waiting-approval', since: firstApproval.createdAt }
    : activeTurn
      ? { state: 'running', since: activeTurn.startedAt }
      : (cold?.session.activity ?? (live?.lastFailure ? { state: 'failed' } : { state: 'idle' }));

  const liveCatalog = live?.configOptions
    ? parseDshConfigOptions(live.configOptions, supportsImageInput)
    : undefined;
  const replySelection = liveCatalog?.replyModels.current ?? cold?.replySelection;
  const lastFailure = live?.lastFailure ?? cold?.lastFailure;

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
      ...(cold?.lastReplyModel && { lastReplyModel: cold.lastReplyModel }),
      ...(replySelection && { replySelection }),
      ...(lastFailure && { lastFailure }),
      revision: `${cold?.revision ?? 'live'}:${liveTurns.length}:${activeTurn?.entries.length ?? 0}`,
    },
    activity,
    approvals,
    ...(live?.staleApproval && { staleApproval: live.staleApproval }),
    ...(activeTurn &&
      activeTurn.status === 'running' && { interruptibleTurnId: activeTurn.turnId }),
    ...(replySelection && { replySelection }),
    ...(lastFailure && { lastFailure }),
  };
}

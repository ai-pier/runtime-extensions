import { createHash } from 'node:crypto';
import {
  classifyTurnFailure,
  type Activity,
  type Message,
  type NativeSession,
  type ReplySettings,
  type SessionTurnFailure,
  type StepStatus,
  type ToolBody,
  type TurnSummary,
} from '@ai-pier/core';
import { buildTurnRanges, type StoredToolBody, type TurnRange } from './pagination.ts';
import type { DshLastTurnFact, DshStoredSessionData, DshStoredSessionMeta } from './storage.ts';
import { lastTurnFactFromEvent, turnStatusFromEndReason } from './storage-jsonl.ts';

export {
  buildHistoryPage,
  buildTurnRanges,
  paginateTranscript,
  projectTranscriptPage,
  resolveStoredToolBody,
  type StoredToolBody,
  type TurnRange,
} from './pagination.ts';

export interface DshTranscriptSnapshot {
  readonly session: NativeSession;
  readonly messages: readonly Message[];
  readonly ranges: readonly TurnRange[];
  readonly toolBodies: ReadonlyMap<string, StoredToolBody>;
  /** Highest 1-based persisted turn number seen across all native turn events (including empty turns). */
  readonly maxPersistedTurnNumber: number;
  readonly lastReplyModel?: string;
  readonly replySelection?: ReplySettings;
  readonly lastFailure?: SessionTurnFailure;
  readonly lastTurn?: DshLastTurnFact;
  readonly revision: string;
}

interface ContentBlockLike {
  type?: unknown;
  text?: unknown;
  attachment?: { mediaType?: unknown; name?: unknown };
}

interface MutableTurnMeta {
  status: TurnSummary['status'];
  startedAt?: string;
  startedAtMs?: number;
  completedAt?: string;
  durationMs?: number;
}

function isoTime(ms: number | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  return new Date(ms).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const SYSTEM_REMINDER_BLOCK_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

function isPureSystemReminder(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return trimmed.replace(SYSTEM_REMINDER_BLOCK_RE, '').trim().length === 0;
}

function positiveTurnNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

function asBlocks(value: unknown): ContentBlockLike[] {
  return Array.isArray(value) ? (value as ContentBlockLike[]) : [];
}

function parseJsonOrRaw(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return raw;
    throw error;
  }
}

function extractToolText(blocks: readonly ContentBlockLike[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      parts.push(
        `[image: ${String(block.attachment?.name ?? block.attachment?.mediaType ?? 'attachment')}]`,
      );
    } else if (block.type === 'file') {
      parts.push(`[file: ${String(block.attachment?.name ?? 'attachment')}]`);
    }
  }
  return parts.join('\n');
}

function inferToolAction(
  name: string,
  input: unknown,
): { actionKind?: 'command' | 'read'; command?: { text: string }; readPath?: string } {
  const obj = asRecord(input);
  const lower = name.toLowerCase();
  if (
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('pwsh') ||
    lower === 'run_command'
  ) {
    const cmd =
      (typeof obj?.command === 'string' && obj.command) ||
      (typeof obj?.cmd === 'string' && obj.cmd) ||
      (typeof obj?.script === 'string' && obj.script);
    return cmd ? { actionKind: 'command', command: { text: cmd } } : { actionKind: 'command' };
  }
  if (lower.includes('read') || lower === 'view_file') {
    const filePath =
      (typeof obj?.path === 'string' && obj.path) ||
      (typeof obj?.file_path === 'string' && obj.file_path) ||
      (typeof obj?.filePath === 'string' && obj.filePath);
    return filePath ? { actionKind: 'read', readPath: filePath } : { actionKind: 'read' };
  }
  return {};
}

function mapTurnEndStatus(
  reason: unknown,
  observedAt?: string,
): {
  status: TurnSummary['status'];
  failure?: SessionTurnFailure;
} {
  const status = turnStatusFromEndReason(reason);
  const rec = asRecord(reason);
  const kind = typeof rec?.kind === 'string' ? rec.kind : '';
  if (kind === 'blocked') {
    return {
      status,
      failure: classifyTurnFailure({
        code: 'turn_blocked',
        text: 'DeepSeek Harness turn was blocked.',
        observedAt,
        agent: 'dsh',
      }),
    };
  }
  if (kind === 'error') {
    const err = asRecord(rec?.error);
    const message =
      typeof err?.message === 'string' && err.message.trim()
        ? err.message.trim()
        : 'DeepSeek Harness turn failed.';
    const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'turn_failed';
    return {
      status,
      failure: classifyTurnFailure({
        code,
        text: message,
        detail: err,
        observedAt,
        agent: 'dsh',
      }),
    };
  }
  return { status };
}

export function buildDshTranscript(
  data: DshStoredSessionData,
  options?: { proseOnly?: boolean },
): DshTranscriptSnapshot {
  const { meta, events } = data;
  const proseOnly = options?.proseOnly === true;
  const messages: Message[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const toolIndexByCallId = new Map<string, number>();
  const turnMeta = new Map<string, MutableTurnMeta>();
  const assistantTextIndicesByTurn = new Map<string, number[]>();
  const toolObservedAfterIndexByTurn = new Map<string, number>();

  let currentTurnId = 'turn-0';
  let maxPersistedTurnNumber = 0;
  const cwd = meta.header.cwd ?? '';
  let explicitTitle: string | undefined;
  let fallbackTitle: string | undefined;
  let lastReplyModel: string | undefined;
  let replySelection: ReplySettings | undefined;
  let lastFailure: SessionTurnFailure | undefined;
  let lastTurnEvent: DshStoredSessionData['events'][number] | undefined;
  let recencyAtMs: number | undefined;
  let updatedAtMs = Math.max(meta.header.createdAt, meta.lastEventTime ?? meta.header.createdAt);

  const ensureTurn = (turnId: string, timeMs: number): MutableTurnMeta => {
    let entry = turnMeta.get(turnId);
    if (!entry) {
      entry = { status: 'running', startedAt: isoTime(timeMs), startedAtMs: timeMs };
      turnMeta.set(turnId, entry);
    }
    return entry;
  };

  for (const event of events) {
    if (event.time > updatedAtMs) updatedAtMs = event.time;
    const at = isoTime(event.time);
    const rec = asRecord(event.data);

    switch (event.type) {
      case 'session/title': {
        if (typeof rec?.title === 'string' && rec.title.trim()) explicitTitle = rec.title.trim();
        break;
      }
      case 'working-directory/change': {
        // Deprecated in upstream working-directory service: readers ignore it and keep header.cwd.
        break;
      }
      case 'model/selection':
      case 'request/header': {
        const cfg = event.type === 'request/header' ? asRecord(asRecord(rec?.header)?.config) : rec;
        const provider = typeof cfg?.provider === 'string' ? cfg.provider : undefined;
        const model = typeof cfg?.model === 'string' ? cfg.model : undefined;
        const effort = typeof cfg?.reasoningEffort === 'string' ? cfg.reasoningEffort : undefined;
        if (model) {
          replySelection = {
            model: provider ? `${provider}/${model}` : model,
            ...(effort ? { effort } : {}),
          };
        }
        break;
      }
      case 'turn/start': {
        const turnNo =
          positiveTurnNumber(rec?.turn) ?? Math.max(maxPersistedTurnNumber, turnMeta.size) + 1;
        maxPersistedTurnNumber = Math.max(maxPersistedTurnNumber, turnNo);
        currentTurnId = `turn-${turnNo}`;
        ensureTurn(currentTurnId, event.time);
        if (!lastTurnEvent || event.seq >= lastTurnEvent.seq) lastTurnEvent = event;
        lastFailure = undefined;
        recencyAtMs = event.time;
        break;
      }
      case 'turn/end': {
        const turnNo = positiveTurnNumber(rec?.turn);
        if (turnNo !== undefined) maxPersistedTurnNumber = Math.max(maxPersistedTurnNumber, turnNo);
        const turnId = turnNo !== undefined ? `turn-${turnNo}` : currentTurnId;
        const entry = ensureTurn(turnId, event.time);
        if (!lastTurnEvent || event.seq >= lastTurnEvent.seq) lastTurnEvent = event;
        const mapped = mapTurnEndStatus(rec?.reason, at);
        entry.status = mapped.status;
        entry.completedAt = at;
        if (entry.startedAtMs !== undefined && event.time >= entry.startedAtMs) {
          entry.durationMs = event.time - entry.startedAtMs;
        }
        if (mapped.failure) lastFailure = mapped.failure;
        else lastFailure = undefined;
        break;
      }
      case 'user/message': {
        const source = asRecord(rec?.source);
        const sourceKind = typeof source?.kind === 'string' ? source.kind : 'user';
        const textParts: string[] = [];
        for (const block of asBlocks(rec?.content)) {
          if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
          else if (block.type === 'image' && !proseOnly) {
            textParts.push(
              `[image: ${String(block.attachment?.name ?? block.attachment?.mediaType ?? 'image')}]`,
            );
          }
        }
        const text = textParts.join('\n');
        const msgId = typeof rec?.id === 'string' && rec.id ? rec.id : `dsh-user-${event.seq}`;
        if (sourceKind === 'user') {
          if (!turnMeta.has(currentTurnId)) ensureTurn(currentTurnId, event.time);
          if (recencyAtMs === undefined || event.time > recencyAtMs) recencyAtMs = event.time;
          if (!fallbackTitle && text.trim()) fallbackTitle = text.trim().slice(0, 160);
          messages.push({
            id: `dsh:${event.seq}:user`,
            sourceMessageId: msgId,
            turnId: currentTurnId,
            nativeType: 'user/message',
            role: 'user',
            text,
            ...(at && { at }),
          });
        } else if (!proseOnly && text.trim() && !isPureSystemReminder(text)) {
          messages.push({
            id: `dsh:${event.seq}:ctx`,
            sourceMessageId: msgId,
            turnId: currentTurnId,
            nativeType: `user/message:${sourceKind}`,
            role: 'system',
            text,
            ...(at && { at }),
          });
        }
        break;
      }
      case 'assistant/message': {
        const turnNo = positiveTurnNumber(rec?.turn);
        if (turnNo !== undefined) maxPersistedTurnNumber = Math.max(maxPersistedTurnNumber, turnNo);
        const turnId = turnNo !== undefined ? `turn-${turnNo}` : currentTurnId;
        ensureTurn(turnId, event.time);
        const msg = asRecord(rec?.message);
        const source = asRecord(msg?.source);
        const model = typeof source?.model === 'string' ? source.model : undefined;
        const provider = typeof source?.provider === 'string' ? source.provider : undefined;
        if (model) lastReplyModel = provider ? `${provider}/${model}` : model;
        const rawMsgId = typeof msg?.id === 'string' ? msg.id.trim() : '';
        const msgId = rawMsgId || `dsh-assistant-${event.seq}`;
        const blocks = asBlocks(msg?.content);
        const hasToolCallInMessage = blocks.some((b) => b.type === 'tool-call');
        let blockIdx = 0;
        for (const block of blocks) {
          if (
            block.type === 'reasoning' &&
            typeof block.text === 'string' &&
            block.text.length > 0
          ) {
            if (!proseOnly) {
              messages.push({
                id: `dsh:${event.seq}:reasoning:${blockIdx++}`,
                sourceMessageId: `${msgId}:reasoning`,
                turnId,
                nativeType: 'assistant/reasoning',
                role: 'assistant',
                text: block.text,
                presentation: { kind: 'reasoning' },
                ...(at && { at, completedAt: at }),
              });
            }
          } else if (
            block.type === 'text' &&
            typeof block.text === 'string' &&
            block.text.length > 0
          ) {
            const index = messages.length;
            messages.push({
              id: `dsh:${event.seq}:text:${blockIdx++}`,
              sourceMessageId: msgId,
              turnId,
              nativeType: 'assistant/message',
              role: 'assistant',
              text: block.text,
              ...(hasToolCallInMessage && { phase: 'commentary' as const }),
              ...(at && { at, completedAt: at }),
            });
            const list = assistantTextIndicesByTurn.get(turnId) ?? [];
            list.push(index);
            assistantTextIndicesByTurn.set(turnId, list);
          }
        }
        break;
      }
      case 'tool/call': {
        const turnNo = positiveTurnNumber(rec?.turn);
        if (turnNo !== undefined) maxPersistedTurnNumber = Math.max(maxPersistedTurnNumber, turnNo);
        if (proseOnly) break;
        const turnId = turnNo !== undefined ? `turn-${turnNo}` : currentTurnId;
        ensureTurn(turnId, event.time);
        const callId = typeof rec?.callId === 'string' ? rec.callId : `call-${event.seq}`;
        const name = typeof rec?.name === 'string' ? rec.name : 'tool';
        const input = parseJsonOrRaw(rec?.arguments);
        const action = inferToolAction(name, input);
        const body: ToolBody = {
          ...(action.command && { command: action.command }),
          ...(input !== undefined && { input }),
        };
        const msgIndex = messages.length;
        const revision = createHash('sha256')
          .update(JSON.stringify([turnId, callId, name, body]))
          .digest('base64url');
        toolBodies.set(`${turnId}/${callId}`, { turnId, itemId: callId, revision, body });
        toolIndexByCallId.set(callId, msgIndex);
        toolObservedAfterIndexByTurn.set(turnId, msgIndex);
        messages.push({
          id: `dsh:${event.seq}:tool:${callId}`,
          turnId,
          nativeType: 'tool/call',
          role: 'tool',
          text: name,
          presentation: {
            kind: 'tool',
            name,
            callId,
            status: 'running',
            ...(action.actionKind && { actionKind: action.actionKind }),
            ...(action.readPath && { readPath: action.readPath }),
            ...body,
          },
          ...(at && { at }),
        });
        break;
      }
      case 'tool/result': {
        const turnNo = positiveTurnNumber(rec?.turn);
        if (turnNo !== undefined) maxPersistedTurnNumber = Math.max(maxPersistedTurnNumber, turnNo);
        if (proseOnly) break;
        const turnId = turnNo !== undefined ? `turn-${turnNo}` : currentTurnId;
        const msg = asRecord(rec?.message);
        const callId = typeof msg?.toolCallId === 'string' ? msg.toolCallId : `call-${event.seq}`;
        const status: StepStatus = msg?.isError === true ? 'failed' : 'completed';
        const output = extractToolText(asBlocks(msg?.content));
        const existingIndex = toolIndexByCallId.get(callId);
        if (existingIndex !== undefined) {
          const existing = messages[existingIndex]!;
          const pres = existing.presentation;
          if (pres?.kind === 'tool') {
            const nextBody: ToolBody = {
              ...(pres.command && { command: pres.command }),
              ...(pres.input !== undefined && { input: pres.input }),
              output,
            };
            const revision = createHash('sha256')
              .update(JSON.stringify([turnId, callId, pres.name, status, nextBody]))
              .digest('base64url');
            toolBodies.set(`${turnId}/${callId}`, {
              turnId,
              itemId: callId,
              revision,
              body: nextBody,
            });
            messages[existingIndex] = {
              ...existing,
              ...(at && { completedAt: at }),
              presentation: { ...pres, status, output },
            };
          }
        } else {
          const body: ToolBody = { output };
          const revision = createHash('sha256')
            .update(JSON.stringify([turnId, callId, status, body]))
            .digest('base64url');
          toolBodies.set(`${turnId}/${callId}`, { turnId, itemId: callId, revision, body });
          messages.push({
            id: `dsh:${event.seq}:tool-result:${callId}`,
            turnId,
            nativeType: 'tool/result',
            role: 'tool',
            text: callId,
            presentation: { kind: 'tool', name: 'tool', callId, status, output },
            ...(at && { at, completedAt: at }),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  for (const [turnId, indices] of assistantTextIndicesByTurn) {
    const tMeta = turnMeta.get(turnId);
    const lastToolIdx = toolObservedAfterIndexByTurn.get(turnId) ?? -1;
    const lastTextIdx = indices.at(-1) ?? -1;
    for (const idx of indices) {
      const msg = messages[idx]!;
      if (lastToolIdx > idx || idx !== lastTextIdx || msg.phase === 'commentary') {
        messages[idx] = { ...msg, phase: 'commentary' };
      } else if (tMeta?.status === 'completed') {
        messages[idx] = { ...msg, phase: 'final_answer' };
      }
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.presentation?.kind === 'tool' && msg.presentation.status === 'running') {
      const tStatus = msg.turnId ? turnMeta.get(msg.turnId)?.status : undefined;
      if (tStatus && tStatus !== 'running') {
        messages[i] = {
          ...msg,
          presentation: {
            ...msg.presentation,
            status: tStatus === 'interrupted' ? 'interrupted' : 'failed',
          },
        };
      }
    }
  }

  const ranges = buildTurnRanges(messages, turnMeta);
  const updatedAt = isoTime(updatedAtMs) ?? new Date(0).toISOString();
  if (
    meta.recencyAtMs !== undefined &&
    (recencyAtMs === undefined || meta.recencyAtMs > recencyAtMs)
  ) {
    recencyAtMs = meta.recencyAtMs;
  }
  const recencyAt = isoTime(recencyAtMs) ?? updatedAt;
  const scannedLastTurn = lastTurnFactFromEvent(lastTurnEvent);
  const usedTruncatedTail =
    meta.lastTurn?.seq !== undefined &&
    (scannedLastTurn.seq === undefined || meta.lastTurn.seq > scannedLastTurn.seq);
  const lastTurn = usedTruncatedTail ? meta.lastTurn! : scannedLastTurn;
  const activity = lastTurn.activity;
  if (usedTruncatedTail) {
    lastFailure =
      activity.state === 'failed'
        ? mapTurnEndStatus(lastTurn.endReason, isoTime(lastTurn.timeMs)).failure
        : undefined;
  } else if (activity.state !== 'failed') {
    lastFailure = undefined;
  }
  maxPersistedTurnNumber = Math.max(
    maxPersistedTurnNumber,
    meta.maxPersistedTurnNumber ?? 0,
    lastTurn.turnNumber ?? 0,
  );

  return {
    session: {
      nativeId: meta.id,
      title: explicitTitle ?? meta.title ?? fallbackTitle ?? '',
      cwd,
      updatedAt,
      recencyAt,
      activity,
    },
    messages,
    ranges,
    toolBodies,
    maxPersistedTurnNumber,
    ...(lastReplyModel && { lastReplyModel }),
    ...(replySelection && { replySelection }),
    ...(lastFailure && { lastFailure }),
    lastTurn,
    revision: meta.revision,
  };
}

export function storedMetaToNativeSession(meta: DshStoredSessionMeta): NativeSession {
  const updatedAtMs = Math.max(meta.header.createdAt, meta.lastEventTime ?? meta.header.createdAt);
  const updatedAt = isoTime(updatedAtMs) ?? new Date(0).toISOString();
  const recencyAt = isoTime(meta.recencyAtMs) ?? updatedAt;
  return {
    nativeId: meta.id,
    title: meta.title ?? '',
    cwd: meta.header.cwd ?? '',
    updatedAt,
    recencyAt,
    activity: meta.lastTurn?.activity ?? meta.activity ?? { state: 'idle' },
  };
}

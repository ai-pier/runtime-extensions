import { open, type FileHandle } from 'node:fs/promises';
import { PierError, type Access, type Activity, type NativeDetail } from '@ai-pier/core';
import {
  PROSE_MAX_CHARS,
  PROSE_MAX_PARSEABLE_LINE_BYTES,
  readBoundedProseHandle,
  safeClipUtf16,
  scanProseLines,
  type IndexedProseMessage,
  type ProseTranscriptResult,
  type ProseWindowOptions,
} from '../../prose-stream.ts';
import { nativeStatus, rolloutFile } from './activity.ts';
import { objectValue, recordedTime, validPhase } from './legacy-tools.ts';
import { mtimeNsToMs, summary, type Thread } from './protocol.ts';
import { isChatAgentEvent } from './questions.ts';
import { isIgnorableRolloutLine } from './rollout-scan.ts';

export type ReadCodexProseOptions = ProseWindowOptions;
export interface CodexRolloutProseResult extends ProseTranscriptResult {
  rolloutUpdatedAtSec: number;
  rolloutUpdatedAtMs: number;
}

const ALLOWED_EVENTS = new Set(
  'task_started turn_started user_message agent_message task_complete turn_complete turn_aborted'.split(
    ' ',
  ),
);
const ALLOWED_RESPONSE_ITEMS = new Set(['message']);
const HEADER_RE =
  /^\{"(?:timestamp":"[^"]*",)?"type":"([a-z_]+)","payload":\{(?:"type":"([a-z_]+)"[,}])?/;
const SYSTEM_USER_PREFIX_RE =
  /^(?:<environment_context>|<instructions>|<permissions instructions>|<collaboration_mode>|<user_instructions>|<turn_aborted>|<apps_instructions>|<skill>|# agents\.md instructions)/i;
const ABSENT_CODES = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM']);
const isAbsent = (error: unknown) => ABSENT_CODES.has((error as NodeJS.ErrnoException).code ?? '');

function mayContainCodexProse(prefix: string, userOnly: boolean): boolean {
  const match = HEADER_RE.exec(prefix);
  if (!match) return true;
  const [, topType, payloadType] = match;
  if (topType === 'session_meta' || topType === 'turn_context') return true;
  if (topType === 'event_msg') {
    if (!payloadType) return true;
    return userOnly
      ? payloadType === 'task_started' ||
          payloadType === 'turn_started' ||
          payloadType === 'user_message'
      : ALLOWED_EVENTS.has(payloadType);
  }
  return topType === 'response_item' && (!payloadType || ALLOWED_RESPONSE_ITEMS.has(payloadType));
}

function extractMessageText(content: unknown, role: 'user' | 'assistant'): string {
  const isWrapped = (t: string) => role === 'user' && SYSTEM_USER_PREFIX_RE.test(t.trimStart());
  if (typeof content === 'string') return isWrapped(content) ? '' : content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    const part = objectValue(raw);
    const type = typeof part?.type === 'string' ? part.type : '';
    const ok =
      role === 'user'
        ? type === 'input_text' || type === 'text' || type === 'inputText'
        : type === 'output_text' || type === 'text';
    if (!ok || typeof part?.text !== 'string') continue;
    const text = part.text.trim();
    if (text && !isWrapped(text)) parts.push(text);
  }
  return parts.join('\n').trim();
}

function createCodexScanner(userOnly: boolean) {
  let currentTurnId = '';
  let turnOrder = 0;
  let lastUser:
    | { text: string; entry: IndexedProseMessage; source: 'event' | 'response' }
    | undefined;
  let lastAssistant:
    | { text: string; entry: IndexedProseMessage; source: 'event' | 'response' }
    | undefined;

  const pushMessage = (
    out: IndexedProseMessage[],
    role: 'user' | 'assistant',
    raw: string,
    lineOffset: number,
    meta: {
      itemId?: string;
      phase?: 'commentary' | 'final_answer';
      at?: string;
      source: 'event' | 'response';
      pairable: boolean;
    },
  ) => {
    const text = safeClipUtf16(raw, PROSE_MAX_CHARS);
    if (!text) return;
    const prev = role === 'user' ? lastUser : lastAssistant;
    if (meta.pairable && prev && prev.source !== meta.source && prev.text === text) {
      if (meta.itemId) {
        if (role === 'assistant') {
          prev.entry.message.id = `${prev.entry.message.turnId}/${meta.itemId}`;
        }
        prev.entry.message.sourceMessageId = meta.itemId;
      }
      if (meta.phase && !prev.entry.message.phase) prev.entry.message.phase = meta.phase;
      if (meta.at && !prev.entry.message.at) prev.entry.message.at = meta.at;
      if (role === 'user') lastUser = undefined;
      else lastAssistant = undefined;
      return;
    }
    if (role === 'user' && !currentTurnId) turnOrder += 1;
    const turnId = currentTurnId || `turn-${turnOrder}`;
    const id = meta.itemId ?? `${role === 'user' ? 'u' : 'a'}-${lineOffset}`;
    const entry: IndexedProseMessage = {
      offset: lineOffset,
      turnOrder,
      message: {
        id: `${turnId}/${id}`,
        turnId,
        sourceMessageId: id,
        nativeType: role === 'user' ? 'userMessage' : 'agentMessage',
        ...(meta.phase && { phase: meta.phase }),
        role,
        text,
        ...(meta.at && { at: meta.at }),
      },
    };
    out.push(entry);
    const nextPrev = meta.pairable ? { text, entry, source: meta.source } : undefined;
    lastUser = role === 'user' ? nextPrev : undefined;
    lastAssistant = role === 'assistant' ? nextPrev : undefined;
  };

  return (line: Buffer, lineOffset: number, out: IndexedProseMessage[]): void => {
    if (isIgnorableRolloutLine(line, ALLOWED_EVENTS, ALLOWED_RESPONSE_ITEMS)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    const record = objectValue(parsed);
    const p = objectValue(record?.payload);
    if (!record || !p) return;

    if (
      (record.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) ||
      record.type === 'turn_context'
    ) {
      if (typeof p.turn_id === 'string' && p.turn_id && p.turn_id !== currentTurnId) {
        currentTurnId = p.turn_id;
        turnOrder += 1;
        lastUser = lastAssistant = undefined;
      }
      return;
    }
    const ms = recordedTime(record.timestamp);
    const at = ms !== undefined ? new Date(ms).toISOString() : undefined;
    if (record.type === 'event_msg') {
      if (p.type === 'user_message' && typeof p.message === 'string') {
        const itemId = typeof p.client_id === 'string' && p.client_id ? p.client_id : undefined;
        pushMessage(out, 'user', p.message.trim(), lineOffset, {
          itemId,
          at,
          source: 'event',
          pairable: true,
        });
      } else if (!userOnly && isChatAgentEvent(p) && typeof p.message === 'string') {
        pushMessage(out, 'assistant', p.message.trim(), lineOffset, {
          phase: validPhase(p.phase),
          at,
          source: 'event',
          pairable: p.delivery !== 'async',
        });
      } else if (
        p.type === 'task_complete' ||
        p.type === 'turn_complete' ||
        p.type === 'turn_aborted'
      ) {
        currentTurnId = '';
        lastUser = lastAssistant = undefined;
      }
      return;
    }
    if (record.type !== 'response_item' || p.type !== 'message') return;
    const itemId = typeof p.id === 'string' && p.id ? p.id : undefined;
    if (p.role === 'user') {
      pushMessage(out, 'user', extractMessageText(p.content, 'user'), lineOffset, {
        itemId,
        at,
        source: 'response',
        pairable: true,
      });
    } else if (!userOnly && p.role === 'assistant') {
      pushMessage(out, 'assistant', extractMessageText(p.content, 'assistant'), lineOffset, {
        itemId,
        phase: validPhase(p.phase),
        at,
        source: 'response',
        pairable: true,
      });
    }
  };
}

const identityError = () =>
  new PierError('codex_identity', 'Codex rollout 与原生会话标识不一致。', 502);

async function verifySessionMeta(
  handle: FileHandle,
  size: number,
  nativeId: string,
): Promise<void> {
  let verified = false;
  await scanProseLines(
    handle,
    0,
    Math.min(size, PROSE_MAX_PARSEABLE_LINE_BYTES + 1),
    { skipFirstPartialLine: false, acceptTrailingPartial: false, mayContainProse: () => true },
    (line) => {
      const text = line.toString('utf8').trim();
      if (!text) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw identityError();
      }
      const record = objectValue(parsed);
      const p = objectValue(record?.payload);
      if (record?.type !== 'session_meta' || p?.id !== nativeId) throw identityError();
      verified = true;
      return false;
    },
  );
  if (!verified) throw identityError();
}

export async function readCodexRolloutProse(
  filePath: string,
  nativeId: string,
  options: ReadCodexProseOptions = {},
): Promise<CodexRolloutProseResult | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
    const size = Number(info.size);
    await verifySessionMeta(handle, size, nativeId);
    const prose = await readBoundedProseHandle(handle, size, options, {
      acceptTrailingPartial: false,
      mayContainProse: mayContainCodexProse,
      createScanner: createCodexScanner,
    });
    return {
      ...prose,
      rolloutUpdatedAtSec: Number(info.mtimeNs / 1_000_000_000n),
      rolloutUpdatedAtMs: mtimeNsToMs(info.mtimeNs),
    };
  } finally {
    await handle.close();
  }
}

export async function readCodexRolloutProseDetail(input: {
  home: string;
  metadata: Thread;
  resolveContext: () => Promise<Access | { mode: 'available' }>;
  resolveNativeGroups: () => Promise<Parameters<typeof summary>[2]>;
  resolveActivity?: (base: Activity) => Activity;
  recentTurns?: number;
}): Promise<NativeDetail | undefined> {
  if (!input.metadata.path) return undefined;
  const file = await rolloutFile(input.home, input.metadata).catch((error: unknown) => {
    if (isAbsent(error)) return undefined;
    throw error;
  });
  if (!file) return undefined;
  const prose = await readCodexRolloutProse(file, input.metadata.id, {
    recentTurns: input.recentTurns,
  });
  if (!prose) return undefined;
  const [context, nativeGroups] = await Promise.all([
    input.resolveContext(),
    input.resolveNativeGroups(),
  ]);
  const baseActivity: Activity =
    nativeStatus(input.metadata) ??
    ({ state: input.metadata.status.type === 'idle' ? 'idle' : 'unknown' } as const);
  const activity = input.resolveActivity ? input.resolveActivity(baseActivity) : baseActivity;
  return {
    session: {
      ...summary(input.metadata, prose, nativeGroups),
      activity,
    },
    access: context.mode === 'read-only' ? context : { mode: 'reply' },
    canFork: false,
    messages: prose.messages,
    turns: [],
    ...(prose.truncated && { history: { before: 'prose-truncated' } }),
    canReview: false,
  };
}

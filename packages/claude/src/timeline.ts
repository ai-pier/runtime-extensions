import { claudeImages } from './images.ts';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { PierError, type Message, type Presentation } from '@ai-pier/core';
import {
  applyResult,
  attachment,
  object,
  string,
  toolCall,
  type Block,
  type ToolMessage,
} from './tool-step.ts';

/** The pinned SDK returns these additional fields for its parent-linked projection. */
interface HistoryRow extends SessionMessage {
  timestamp?: string;
  history_gap?: boolean;
  isCompactSummary?: boolean;
  is_meta?: boolean;
  tool_result_meta?: {
    id: string;
    non_execution_kind?: string;
    call_ended?: string;
    input_invalid?: boolean;
    input_changed?: boolean;
    rewritten_by_plugin?: boolean;
  }[];
}

const isCall = (type: string) =>
  type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use';
const isResult = (type: string) => type === 'tool_result' || type.endsWith('_tool_result');

function blocksFrom(message: Record<string, unknown>): Block[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return Array.isArray(message.content) ? message.content.map(object) : [];
}

function isPrompt(row: HistoryRow, blocks: Block[]) {
  return (
    row.type === 'user' &&
    !row.is_meta &&
    !row.isCompactSummary &&
    blocks.some((block) => ['text', 'image', 'document'].includes(String(block.type)))
  );
}

/** A tool-use stop without a later assistant response leaves that native turn unfinished. */
export function unfinishedTurns(rows: HistoryRow[]) {
  const turns: { id: string; lastStop?: string }[] = [];
  for (const row of rows) {
    const message = object(row.message);
    if (isPrompt(row, blocksFrom(message))) turns.push({ id: row.uuid });
    if (row.type === 'assistant' && turns.length)
      turns[turns.length - 1].lastStop = string(message.stop_reason);
  }
  return turns.flatMap((turn, index) =>
    turn.lastStop === 'tool_use' ? [{ id: turn.id, latest: index === turns.length - 1 }] : [],
  );
}

const terminalStops = new Set([
  'end_turn',
  'stop_sequence',
  'max_tokens',
  'refusal',
  'model_context_window_exceeded',
]);

export function latestOpenTurn(rows: HistoryRow[]) {
  let turn: { id: string; startedAt: string; changedAt: string; compacted?: true } | undefined;
  let compacted: { id: string; startedAt: string; changedAt: string; compacted: true } | undefined;
  for (const row of rows) {
    if (row.parent_agent_id || row.parent_tool_use_id) continue;
    if (row.history_gap) {
      turn = undefined;
      compacted = undefined;
      continue;
    }
    if (row.isCompactSummary && row.type === 'user') {
      if (turn && row.timestamp) turn.changedAt = row.timestamp;
      else
        compacted = row.timestamp
          ? { id: row.uuid, startedAt: row.timestamp, changedAt: row.timestamp, compacted: true }
          : undefined;
      continue;
    }
    if (row.is_meta) continue;
    const message = object(row.message);
    if (isPrompt(row, blocksFrom(message))) {
      turn = row.timestamp
        ? { id: row.uuid, startedAt: row.timestamp, changedAt: row.timestamp }
        : undefined;
      compacted = undefined;
    } else if (row.type === 'assistant' && terminalStops.has(String(message.stop_reason))) {
      turn = undefined;
      compacted = undefined;
    } else {
      // The SDK starts the active branch at the compacted summary. A later
      // assistant event shows that the same native turn continued after it.
      if (!turn && compacted && row.type === 'assistant') {
        turn = compacted;
        compacted = undefined;
      }
      if (turn && row.timestamp && row.type !== 'system') turn.changedAt = row.timestamp;
    }
  }
  return turn;
}

function describe(
  block: Block,
  type: string,
): { text: string; presentation?: Presentation } | undefined {
  switch (type) {
    case 'text': {
      const text = string(block.text);
      return text ? { text } : undefined;
    }
    case 'thinking':
    case 'redacted_thinking': {
      // Anthropic exposes displayable thinking in `thinking`. Signatures and redacted data are opaque.
      const text =
        type === 'thinking' && block.display !== 'omitted' ? string(block.thinking) : undefined;
      return {
        text: text ?? '',
        presentation: { kind: 'reasoning', ...(!text && { redacted: true }) },
      };
    }
    case 'image':
    case 'document':
    case 'container_upload': {
      const file = attachment(block);
      return { text: file.name ?? (type === 'image' ? '图片' : '文件'), presentation: file };
    }
    case 'compaction':
      return { text: '', presentation: { kind: 'notice', title: '上下文已压缩' } };
    case 'tool_reference':
      return {
        text: string(block.tool_name) ?? '',
        presentation: { kind: 'notice', title: '工具引用' },
      };
    case 'fallback':
      return {
        text: '',
        presentation: {
          kind: 'notice',
          title: '模型切换',
          detail: {
            from: string(block.from),
            to: string(block.to),
            trigger: string(block.trigger),
          },
        },
      };
    default:
      return { text: '', presentation: { kind: 'notice', title: type } };
  }
}

function rowHasCall(blocks: readonly Block[]): boolean {
  return blocks.some((block) => isCall(string(block.type) ?? ''));
}

/**
 * Derive assistant message phase from Claude's native block structure and stop_reason.
 * Claude Code can persist a single provider response as either one combined row or
 * consecutive per-block rows (e.g. thinking -> text -> tool_use) sharing message.id.
 */
function assistantPhases(
  rows: readonly HistoryRow[],
  failures: ReadonlyMap<string, string>,
): Array<Message['phase']> {
  const phases: Array<Message['phase']> = new Array(rows.length);
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (
      row.type !== 'assistant' ||
      row.is_meta ||
      row.history_gap ||
      row.isCompactSummary ||
      failures.has(row.uuid)
    ) {
      i++;
      continue;
    }
    const groupStart = i;
    const firstMsg = object(row.message);
    const groupMessageId = string(firstMsg.id);
    let prevStop = string(firstMsg.stop_reason);
    i++;
    while (i < rows.length) {
      const next = rows[i];
      if (
        next.type !== 'assistant' ||
        next.is_meta ||
        next.history_gap ||
        next.isCompactSummary ||
        failures.has(next.uuid)
      ) {
        break;
      }
      const nextMsg = object(next.message);
      const nextMessageId = string(nextMsg.id);
      if (groupMessageId && nextMessageId) {
        if (nextMessageId !== groupMessageId) break;
      } else {
        if (groupMessageId || nextMessageId) break;
        if (prevStop === 'tool_use' || (prevStop && terminalStops.has(prevStop))) break;
      }
      prevStop = string(nextMsg.stop_reason) ?? prevStop;
      i++;
    }
    let lastToolRow = -1;
    for (let j = groupStart; j < i; j++) {
      const msg = object(rows[j].message);
      if (string(msg.stop_reason) === 'tool_use' || rowHasCall(blocksFrom(msg))) {
        lastToolRow = j;
      }
    }
    for (let j = groupStart; j < i; j++) {
      phases[j] = j <= lastToolRow ? 'commentary' : 'final_answer';
    }
  }
  return phases;
}

export function convertMessages(
  rows: HistoryRow[],
  id: string,
  failures: ReadonlyMap<string, string> = new Map(),
): Message[] {
  const messages: Message[] = [];
  const pending = new Map<string, ToolMessage>();
  const phases = assistantPhases(rows, failures);
  let turnId: string | undefined;
  for (const [rowIndex, row] of rows.entries()) {
    if (row.session_id !== id)
      throw new PierError('source_identity_mismatch', 'Claude 历史不属于这段会话', 502);
    const failure = failures.get(row.uuid);
    if (failure) {
      messages.push({
        id: row.uuid + ':0',
        sourceMessageId: row.uuid,
        role: 'system',
        nativeType: 'api_error',
        at: row.timestamp,
        turnId,
        text: failure,
        presentation: { kind: 'notice', title: failure, status: 'failed' },
      });
      continue;
    }
    if (row.history_gap) {
      turnId = undefined;
      messages.push({
        id: row.uuid + ':history-gap',
        role: 'system',
        nativeType: 'history_gap',
        at: row.timestamp,
        text: '',
        presentation: {
          kind: 'notice',
          title: '历史分段',
          detail: '原生压缩记录缺少前后关联，以下内容属于独立历史段。',
        },
      });
      continue;
    }
    const value = object(row.message);
    const blocks = blocksFrom(value);
    if (row.isCompactSummary) {
      messages.push({
        id: row.uuid + ':0',
        role: 'system',
        nativeType: 'compact_summary',
        at: row.timestamp,
        turnId,
        text: '',
        presentation: { kind: 'notice', title: '上下文已压缩' },
      });
      continue;
    }
    if (isPrompt(row, blocks)) turnId = row.uuid;
    const rowPhase = phases[rowIndex];
    for (const [index, block] of blocks.entries()) {
      const type = string(block.type) ?? 'unknown';
      const base = {
        id: row.uuid + ':' + index,
        sourceMessageId: row.uuid,
        at: row.timestamp,
        nativeType: type,
        turnId,
      };
      if (isCall(type)) {
        const tool = toolCall(block, type);
        const message: ToolMessage = { ...base, role: 'tool', text: tool.name, presentation: tool };
        messages.push(message);
        if (tool.callId) pending.set(tool.callId, message);
      } else if (isResult(type)) {
        const callId = string(block.tool_use_id);
        const call = callId ? pending.get(callId) : undefined;
        const tool = call?.presentation ?? { kind: 'tool', name: type, callId, status: 'unknown' };
        applyResult(
          tool,
          block,
          object(row.tool_result_meta?.find((result) => result.id === callId)),
        );
        if (callId) pending.delete(callId);
        if (!call) messages.push({ ...base, role: 'tool', text: tool.name, presentation: tool });
        for (const image of claudeImages(block, id, row.uuid, index)) {
          messages.push({
            ...base,
            id: base.id + '/image/' + image.ordinal,
            nativeType: 'tool_result.image',
            role: 'tool',
            text: image.name,
            presentation: {
              kind: 'attachment',
              name: image.name,
              mediaType: image.mime,
              imageSource: 'viewed',
              imageKey: image.key,
            },
          });
        }
      } else {
        const item = describe(block, type);
        if (item?.presentation?.kind === 'attachment' && type === 'image') {
          const [image] = claudeImages(block, id, row.uuid, index);
          if (image)
            Object.assign(item.presentation, {
              imageKey: image.key,
              imageSource: row.type === 'user' ? 'input' : 'generated',
              name: image.name,
            });
        }
        if (item) {
          messages.push({
            ...base,
            role: row.is_meta ? 'system' : row.type,
            ...(rowPhase && type === 'text' && { phase: rowPhase }),
            ...item,
          });
        }
      }
    }
  }
  return messages;
}

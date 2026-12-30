import { PierError } from '@ai-pier/core';

const STRIPPED_RESPONSE_ITEM_FIELDS = [
  'id',
  'encrypted_content',
  'encrypted_function_args',
  'internal_chat_message_metadata_passthrough',
] as const;

const DROPPED_RESPONSE_ITEM_TYPES = new Set(['reasoning', 'compaction', 'context_compaction']);

type ToolPairFamily = 'function' | 'custom' | 'tool_search';

export interface SanitizeRolloutOptions {
  threadId: string;
  targetModelProvider: string;
  /** Source thread history mode; paginated rollouts are downgraded to legacy for path-based fork. */
  sourceHistoryMode?: 'legacy' | 'paginated';
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function parseRolloutJsonlLine(
  rawLine: string,
  lineNumber: number,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine) as unknown;
  } catch {
    throw new PierError(
      'codex_protocol',
      `Codex rollout 第 ${lineNumber} 行不是有效 JSON，无法安全执行跨通道 Fork。`,
      502,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new PierError(
      'codex_protocol',
      `Codex rollout 第 ${lineNumber} 行不是有效 JSON 对象，无法安全执行跨通道 Fork。`,
      502,
    );
  }
  return parsed;
}

function toolCallFamily(type: unknown): ToolPairFamily | undefined {
  if (type === 'function_call' || type === 'local_shell_call') return 'function';
  if (type === 'custom_tool_call') return 'custom';
  if (type === 'tool_search_call') return 'tool_search';
  return undefined;
}

function toolOutputFamily(type: unknown): ToolPairFamily | undefined {
  if (type === 'function_call_output') return 'function';
  if (type === 'custom_tool_call_output') return 'custom';
  if (type === 'tool_search_output') return 'tool_search';
  return undefined;
}

function stripUpstreamResponseFields(payload: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...payload };
  for (const field of STRIPPED_RESPONSE_ITEM_FIELDS) delete cleaned[field];
  return cleaned;
}

function sanitizeSessionMetaPayload(
  payload: Record<string, unknown>,
  targetModelProvider: string,
  downgradePaginated: boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...payload,
    model_provider: targetModelProvider,
  };
  delete next.creator_account_id;
  delete next.creator_user_id;
  if (downgradePaginated) {
    next.history_mode = 'legacy';
    delete next.context_window;
  }
  return next;
}

function stripPaginatedEnvelope(
  record: Record<string, unknown>,
  downgradePaginated: boolean,
): Record<string, unknown> {
  if (!downgradePaginated || !('ordinal' in record)) return record;
  const next: Record<string, unknown> = { ...record };
  delete next.ordinal;
  return next;
}

function shiftTextElementByteRange(element: unknown, byteOffset: number): unknown {
  if (byteOffset === 0 || !isPlainObject(element)) return element;
  if (
    isPlainObject(element.byte_range) &&
    typeof element.byte_range.start === 'number' &&
    typeof element.byte_range.end === 'number'
  ) {
    return {
      ...element,
      byte_range: {
        ...element.byte_range,
        start: element.byte_range.start + byteOffset,
        end: element.byte_range.end + byteOffset,
      },
    };
  }
  if (
    isPlainObject(element.byteRange) &&
    typeof element.byteRange.start === 'number' &&
    typeof element.byteRange.end === 'number'
  ) {
    return {
      ...element,
      byteRange: {
        ...element.byteRange,
        start: element.byteRange.start + byteOffset,
        end: element.byteRange.end + byteOffset,
      },
    };
  }
  return element;
}

function projectPaginatedUserMessageItem(item: Record<string, unknown>): Record<string, unknown> {
  const content = Array.isArray(item.content) ? item.content : [];
  let message = '';
  const images: string[] = [];
  const localImages: string[] = [];
  const audio: string[] = [];
  const localAudio: string[] = [];
  const textElements: unknown[] = [];

  for (const part of content) {
    if (!isPlainObject(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      const byteOffset = Buffer.byteLength(message, 'utf8');
      message += part.text;
      if (Array.isArray(part.text_elements)) {
        for (const el of part.text_elements) {
          textElements.push(shiftTextElementByteRange(el, byteOffset));
        }
      }
      continue;
    }
    if (part.type === 'image') {
      const url = nonEmptyString(part.image_url) ?? nonEmptyString(part.url);
      if (url) images.push(url);
      continue;
    }
    if (part.type === 'local_image' || part.type === 'localImage') {
      const path = nonEmptyString(part.path);
      if (path) localImages.push(path);
      continue;
    }
    if (part.type === 'audio') {
      const url = nonEmptyString(part.audio_url) ?? nonEmptyString(part.url);
      if (url) audio.push(url);
      continue;
    }
    if (part.type === 'local_audio' || part.type === 'localAudio') {
      const path = nonEmptyString(part.path);
      if (path) localAudio.push(path);
    }
  }

  const clientId = nonEmptyString(item.client_id) ?? nonEmptyString(item.clientId);
  return {
    type: 'user_message',
    ...(clientId && { client_id: clientId }),
    message,
    images,
    local_images: localImages,
    ...(audio.length > 0 && { audio }),
    ...(localAudio.length > 0 && { local_audio: localAudio }),
    text_elements: textElements,
  };
}

function projectPaginatedAgentMessageItem(item: Record<string, unknown>): Record<string, unknown> {
  let message = '';
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (
        isPlainObject(part) &&
        (part.type === 'Text' || part.type === 'text') &&
        typeof part.text === 'string'
      ) {
        message += part.text;
      }
    }
  } else if (typeof item.text === 'string') {
    message = item.text;
  }
  const phase = nonEmptyString(item.phase) ?? null;
  const memoryCitation = item.memory_citation !== undefined ? item.memory_citation : null;
  const delivery = nonEmptyString(item.delivery);
  return {
    type: 'agent_message',
    message,
    phase,
    memory_citation: memoryCitation,
    ...(delivery && { delivery }),
  };
}

/**
 * Projects paginated `event_msg` (`item_completed`) records into legacy `event_msg` payloads
 * so Codex's legacy rollout loader preserves UI messages, preview text, and `thread/list`
 * visibility after downgrading `history_mode` from `paginated` to `legacy`.
 * Returns `undefined` for non-chat items (tool calls live in paired `response_item` records
 * and are projected by `LegacyHistory`; empty reasoning and compactions are omitted).
 */
function projectPaginatedItemCompletedPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const item = payload.item;
  if (!isPlainObject(item)) return undefined;
  switch (item.type) {
    case 'UserMessage':
      return projectPaginatedUserMessageItem(item);
    case 'AgentMessage':
      return projectPaginatedAgentMessageItem(item);
    case 'Reasoning': {
      if (!Array.isArray(item.summary_text)) return undefined;
      const text = item.summary_text
        .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
        .join('\n');
      return text ? { type: 'agent_reasoning', text } : undefined;
    }
    case 'Plan': {
      const text = nonEmptyString(item.text);
      return text
        ? { type: 'agent_message', message: text, phase: null, memory_citation: null }
        : undefined;
    }
    default:
      return undefined;
  }
}

function sanitizeResponseItemSequence(items: ReadonlyArray<Record<string, unknown>>): {
  keptIndices: number[];
  sanitized: Record<string, unknown>[];
} {
  const pendingCalls: Record<ToolPairFamily, Map<string, number[]>> = {
    function: new Map(),
    custom: new Map(),
    tool_search: new Map(),
  };
  const pairedIndices = new Set<number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const callFamily = toolCallFamily(item.type);
    if (callFamily) {
      const callId = nonEmptyString(item.call_id);
      if (callId) {
        const queue = pendingCalls[callFamily].get(callId);
        if (queue) queue.push(i);
        else pendingCalls[callFamily].set(callId, [i]);
      }
      continue;
    }
    const outputFamily = toolOutputFamily(item.type);
    if (outputFamily) {
      const callId = nonEmptyString(item.call_id);
      if (!callId) continue;
      const queue = pendingCalls[outputFamily].get(callId);
      const callIndex = queue?.shift();
      if (callIndex !== undefined) {
        pairedIndices.add(callIndex);
        pairedIndices.add(i);
        if (queue && queue.length === 0) pendingCalls[outputFamily].delete(callId);
      }
    }
  }

  const keptIndices: number[] = [];
  const sanitized: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemType = nonEmptyString(item.type);
    if (itemType && DROPPED_RESPONSE_ITEM_TYPES.has(itemType)) continue;
    if ((toolCallFamily(item.type) || toolOutputFamily(item.type)) && !pairedIndices.has(i)) {
      continue;
    }
    keptIndices.push(i);
    sanitized.push(stripUpstreamResponseFields(item));
  }
  return { keptIndices, sanitized };
}

function sanitizeCompactedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...payload };
  delete next.compaction_response_id;

  const hasHistory = next.replacement_history !== undefined;
  const hasMetadata = next.replacement_history_metadata !== undefined;

  if (hasHistory && !Array.isArray(next.replacement_history)) {
    throw new PierError(
      'codex_protocol',
      'Codex rollout 的 compacted.replacement_history 不是有效数组，无法执行跨通道 Fork。',
      502,
    );
  }
  if (hasMetadata) {
    if (!Array.isArray(next.replacement_history_metadata)) {
      throw new PierError(
        'codex_protocol',
        'Codex rollout 的 compacted.replacement_history_metadata 不是有效数组，无法执行跨通道 Fork。',
        502,
      );
    }
    if (!hasHistory || !Array.isArray(next.replacement_history)) {
      throw new PierError(
        'codex_protocol',
        'Codex rollout 的 compacted.replacement_history_metadata 缺少对应的 replacement_history。',
        502,
      );
    }
    if (next.replacement_history_metadata.length !== next.replacement_history.length) {
      throw new PierError(
        'codex_protocol',
        'Codex rollout 的 compacted.replacement_history_metadata 长度与 replacement_history 不一致。',
        502,
      );
    }
  }
  if (!hasHistory) return next;

  const rawHistory = next.replacement_history as unknown[];
  const parsedHistory: Record<string, unknown>[] = [];
  for (const entry of rawHistory) {
    if (!isPlainObject(entry)) {
      throw new PierError(
        'codex_protocol',
        'Codex rollout 的 compacted.replacement_history 包含无效记录，无法执行跨通道 Fork。',
        502,
      );
    }
    parsedHistory.push(entry);
  }

  const { keptIndices, sanitized } = sanitizeResponseItemSequence(parsedHistory);
  if (sanitized.length === 0 && nonEmptyString(next.message)) {
    delete next.replacement_history;
    delete next.replacement_history_metadata;
    return next;
  }

  next.replacement_history = sanitized;
  if (hasMetadata) {
    const rawMetadata = next.replacement_history_metadata as unknown[];
    next.replacement_history_metadata = keptIndices.map((idx) => rawMetadata[idx]);
  }
  return next;
}

/**
 * Pure JSONL sanitizer for cross-provider Codex forks.
 * Rewrites all `session_meta` records, strips upstream-bound fields, drops non-portable items
 * and unpaired tool calls/outputs, and strictly aligns `compacted` history and metadata.
 */
export function sanitizeCrossProviderRollout(
  rawJsonl: string,
  options: SanitizeRolloutOptions,
): string {
  const lines = rawJsonl.split(/\r?\n/);
  const records: Array<{ lineNumber: number; record: Record<string, unknown> }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    records.push({ lineNumber: i + 1, record: parseRolloutJsonlLine(trimmed, i + 1) });
  }
  if (records.length === 0) {
    throw new PierError('codex_protocol', 'Codex rollout 为空，无法执行跨通道 Fork。', 502);
  }

  const first = records[0].record;
  if (
    first.type !== 'session_meta' ||
    !isPlainObject(first.payload) ||
    first.payload.id !== options.threadId
  ) {
    throw new PierError('codex_identity', 'Codex rollout 首行会话标识与原会话不一致。', 502);
  }

  const responseItemRecordIndices: number[] = [];
  const responseItemPayloads: Record<string, unknown>[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i].record;
    if (rec.type !== 'response_item') continue;
    if (!isPlainObject(rec.payload)) {
      throw new PierError(
        'codex_protocol',
        `Codex rollout 第 ${records[i].lineNumber} 行 response_item 缺少有效 payload。`,
        502,
      );
    }
    responseItemRecordIndices.push(i);
    responseItemPayloads.push(rec.payload);
  }

  const { keptIndices, sanitized } = sanitizeResponseItemSequence(responseItemPayloads);
  const sanitizedByRecordIndex = new Map<number, Record<string, unknown>>();
  for (let k = 0; k < keptIndices.length; k++) {
    sanitizedByRecordIndex.set(responseItemRecordIndices[keptIndices[k]], sanitized[k]);
  }

  let downgradePaginated = options.sourceHistoryMode === 'paginated';
  if (!downgradePaginated) {
    for (const { record } of records) {
      if (
        record.type === 'session_meta' &&
        isPlainObject(record.payload) &&
        record.payload.history_mode === 'paginated'
      ) {
        downgradePaginated = true;
        break;
      }
    }
  }

  const allowedSessionIds = new Set<string>([options.threadId]);
  const outputLines: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const { lineNumber, record: rec } = records[i];
    const base = stripPaginatedEnvelope(rec, downgradePaginated);
    if (rec.type === 'session_meta') {
      if (!isPlainObject(rec.payload)) {
        throw new PierError(
          'codex_protocol',
          `Codex rollout 第 ${lineNumber} 行 session_meta 缺少有效 payload。`,
          502,
        );
      }
      const metaId = nonEmptyString(rec.payload.id);
      if (rec.payload.id !== undefined && (!metaId || !allowedSessionIds.has(metaId))) {
        throw new PierError('codex_identity', 'Codex rollout 会话标识与原会话不一致。', 502);
      }
      const forkedFromId = nonEmptyString(rec.payload.forked_from_id);
      if (forkedFromId) {
        allowedSessionIds.add(forkedFromId);
      }
      outputLines.push(
        JSON.stringify({
          ...base,
          payload: sanitizeSessionMetaPayload(
            rec.payload,
            options.targetModelProvider,
            downgradePaginated,
          ),
        }),
      );
      continue;
    }
    if (rec.type === 'response_item') {
      const cleanedPayload = sanitizedByRecordIndex.get(i);
      if (!cleanedPayload) continue;
      outputLines.push(JSON.stringify({ ...base, payload: cleanedPayload }));
      continue;
    }
    if (rec.type === 'compacted') {
      if (!isPlainObject(rec.payload)) {
        throw new PierError(
          'codex_protocol',
          `Codex rollout 第 ${lineNumber} 行 compacted 缺少有效 payload。`,
          502,
        );
      }
      outputLines.push(JSON.stringify({ ...base, payload: sanitizeCompactedPayload(rec.payload) }));
      continue;
    }
    if (
      downgradePaginated &&
      rec.type === 'event_msg' &&
      isPlainObject(rec.payload) &&
      rec.payload.type === 'item_completed'
    ) {
      const projected = projectPaginatedItemCompletedPayload(rec.payload);
      if (!projected) continue;
      outputLines.push(JSON.stringify({ ...base, payload: projected }));
      continue;
    }
    outputLines.push(JSON.stringify(base));
  }

  return outputLines.join('\n') + '\n';
}

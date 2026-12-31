import type { Message } from '@ai-pier/core';
import type { StoredImage, StoredToolBody, TranscriptSnapshot } from '@ai-pier/adapter-acp/core';

const NON_LATIN1_PATTERN = /[^\u0000-\u00ff]/;
const V8_STRING_OVERHEAD = 40;
const MAX_UNKNOWN_DEPTH = 10;
const MAX_UNKNOWN_VISITS = 512;
const SHALLOW_SAMPLE_LIMIT = 64;
const DEEP_SAMPLE_LIMIT = 16;

interface EstimateBudget {
  remaining: number;
  seen: Set<object>;
}

/**
 * Estimate a string's V8 heap footprint: Latin-1 one-byte strings occupy 1 byte/char,
 * whereas strings containing any UTF-16 code unit above 0xFF (CJK, emoji, etc.) are
 * promoted to two-byte strings at 2 bytes/char, plus V8 object header overhead.
 */
export function estimateStringBytes(value: string | undefined): number {
  if (!value) return 0;
  const payloadBytes = NON_LATIN1_PATTERN.test(value) ? value.length * 2 : value.length;
  return V8_STRING_OVERHEAD + payloadBytes;
}

function sampleIndices(length: number, limit: number): number[] {
  if (length <= limit) {
    return Array.from({ length }, (_, index) => index);
  }
  const indices: number[] = [];
  const headCount = Math.floor(limit / 2);
  const tailCount = Math.floor(limit / 4);
  const midCount = limit - headCount - tailCount;
  for (let i = 0; i < headCount; i++) indices.push(i);
  const midSpanStart = headCount;
  const midSpanEnd = length - tailCount;
  const step = Math.max(1, Math.floor((midSpanEnd - midSpanStart) / Math.max(1, midCount)));
  for (let i = 0; i < midCount; i++) {
    const idx = Math.min(midSpanEnd - 1, midSpanStart + i * step);
    if (idx >= headCount && idx < midSpanEnd) indices.push(idx);
  }
  for (let i = length - tailCount; i < length; i++) indices.push(i);
  return indices;
}

function estimateContainerAtDepthLimit(value: object): number {
  if (Array.isArray(value)) {
    const indices = sampleIndices(value.length, DEEP_SAMPLE_LIMIT);
    let sampled = 0;
    for (const index of indices) {
      const item: unknown = value[index];
      sampled += typeof item === 'string' ? estimateStringBytes(item) : 96;
    }
    const scaled = indices.length > 0 ? Math.round((sampled / indices.length) * value.length) : 0;
    return 64 + value.length * 8 + scaled;
  }
  const entries = Object.entries(value);
  const indices = sampleIndices(entries.length, DEEP_SAMPLE_LIMIT);
  let sampled = 0;
  for (const index of indices) {
    const [k, v] = entries[index];
    sampled += estimateStringBytes(k) + (typeof v === 'string' ? estimateStringBytes(v) : 96);
  }
  const scaled = indices.length > 0 ? Math.round((sampled / indices.length) * entries.length) : 0;
  return 96 + entries.length * 16 + scaled;
}

export function estimateUnknownBytes(
  value: unknown,
  depth = 0,
  budget: EstimateBudget = { remaining: MAX_UNKNOWN_VISITS, seen: new Set<object>() },
): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateStringBytes(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return 16;
  }
  if (ArrayBuffer.isView(value)) return 64 + value.byteLength;
  if (value instanceof ArrayBuffer) return 64 + value.byteLength;
  if (typeof value !== 'object') return 0;
  if (budget.seen.has(value)) return 16;
  if (depth >= MAX_UNKNOWN_DEPTH || budget.remaining <= 0) {
    return estimateContainerAtDepthLimit(value);
  }
  budget.remaining -= 1;
  budget.seen.add(value);
  const sampleLimit = depth >= 4 ? DEEP_SAMPLE_LIMIT : SHALLOW_SAMPLE_LIMIT;
  if (Array.isArray(value)) {
    const indices = sampleIndices(value.length, sampleLimit);
    let sampled = 0;
    for (const index of indices) {
      sampled += estimateUnknownBytes(value[index], depth + 1, budget);
    }
    const scaled = indices.length > 0 ? Math.round((sampled / indices.length) * value.length) : 0;
    return 48 + value.length * 8 + scaled;
  }
  const entries = Object.entries(value);
  const indices = sampleIndices(entries.length, sampleLimit);
  let sampled = 0;
  for (const index of indices) {
    const [k, v] = entries[index];
    sampled += estimateStringBytes(k) + estimateUnknownBytes(v, depth + 1, budget);
  }
  const scaled = indices.length > 0 ? Math.round((sampled / indices.length) * entries.length) : 0;
  return 80 + entries.length * 16 + scaled;
}

function estimateToolBodyFields(body: StoredToolBody['body']): number {
  let bytes = 0;
  if (body.command) {
    bytes += 96 + estimateStringBytes(body.command.text) + estimateStringBytes(body.command.title);
  }
  if (body.input !== undefined) bytes += estimateUnknownBytes(body.input);
  if (body.output !== undefined) bytes += estimateUnknownBytes(body.output);
  if (body.changes) {
    for (const change of body.changes) {
      bytes += 112 + estimateStringBytes(change.path) + estimateStringBytes(change.diff);
    }
  }
  return bytes;
}

export function estimateMessageBytes(message: Message, hasExternalToolBody: boolean): number {
  let bytes =
    320 +
    estimateStringBytes(message.id) +
    estimateStringBytes(message.turnId) +
    estimateStringBytes(message.sourceMessageId) +
    estimateStringBytes(message.text);
  if (message.presentation) {
    if (message.presentation.kind === 'tool') {
      bytes += estimateStringBytes(message.presentation.name);
      // When the full payload is stored in `toolBodies`, both objects share the same
      // string references in V8; count the body payload once in `toolBodies`.
      if (!hasExternalToolBody && !message.presentation.bodyRef) {
        bytes += estimateToolBodyFields(message.presentation);
      }
    } else if (message.presentation.kind === 'notice') {
      bytes +=
        estimateStringBytes(message.presentation.title) +
        estimateUnknownBytes(message.presentation.detail) +
        estimateUnknownBytes(message.presentation.links);
    }
  }
  return bytes;
}

export function estimateToolBodyBytes(entry: StoredToolBody): number {
  return (
    288 +
    estimateStringBytes(entry.turnId) +
    estimateStringBytes(entry.itemId) +
    estimateStringBytes(entry.revision) +
    estimateToolBodyFields(entry.body)
  );
}

export function estimateStoredImageBytes(image: StoredImage): number {
  return (
    256 +
    estimateStringBytes(image.key) +
    estimateStringBytes(image.name) +
    estimateStringBytes(image.mediaType) +
    estimateStringBytes(image.path) +
    estimateStringBytes(image.base64)
  );
}

export function estimateSnapshotMemoryBytes(snapshot: TranscriptSnapshot): number {
  let bytes =
    4096 +
    estimateStringBytes(snapshot.revision) +
    snapshot.ranges.length * 224 +
    snapshot.toolBodies.size * 64 +
    snapshot.images.size * 64;
  for (const message of snapshot.messages) {
    bytes += estimateMessageBytes(message, snapshot.toolBodies.has(message.id));
  }
  for (const entry of snapshot.toolBodies.values()) bytes += estimateToolBodyBytes(entry);
  for (const image of snapshot.images.values()) bytes += estimateStoredImageBytes(image);
  return bytes;
}

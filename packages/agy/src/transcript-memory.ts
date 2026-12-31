import type { Message } from '@ai-pier/core';
import type { StoredToolBody, TranscriptSnapshot } from '@ai-pier/adapter-acp/core';

function estimateStringBytes(value: string | undefined): number {
  return value ? value.length : 0;
}

function estimateUnknownBytes(value: unknown, depth = 0): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateStringBytes(value);
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (depth >= 4) return 64;
  if (Array.isArray(value)) {
    let total = 32;
    for (const item of value) total += estimateUnknownBytes(item, depth + 1);
    return total;
  }
  if (typeof value === 'object') {
    let total = 64;
    for (const [k, v] of Object.entries(value)) {
      total += estimateStringBytes(k) + estimateUnknownBytes(v, depth + 1);
    }
    return total;
  }
  return 0;
}

function estimateToolBodyFields(body: StoredToolBody['body']): number {
  let bytes = 0;
  if (body.command) {
    bytes += 64 + estimateStringBytes(body.command.text) + estimateStringBytes(body.command.title);
  }
  if (body.input !== undefined) bytes += estimateUnknownBytes(body.input);
  if (body.output !== undefined) bytes += estimateUnknownBytes(body.output);
  if (body.changes) {
    for (const change of body.changes) {
      bytes += 96 + estimateStringBytes(change.path) + estimateStringBytes(change.diff);
    }
  }
  return bytes;
}

export function estimateMessageBytes(message: Message, hasExternalToolBody: boolean): number {
  let bytes = 256 + estimateStringBytes(message.text);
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
  return 256 + estimateToolBodyFields(entry.body);
}

export function estimateSnapshotMemoryBytes(snapshot: TranscriptSnapshot): number {
  let bytes = 4096 + snapshot.ranges.length * 160;
  for (const message of snapshot.messages) {
    bytes += estimateMessageBytes(message, snapshot.toolBodies.has(message.id));
  }
  for (const entry of snapshot.toolBodies.values()) bytes += estimateToolBodyBytes(entry);
  bytes += snapshot.images.size * 256;
  return bytes;
}

import { channel } from 'node:diagnostics_channel';
import { open } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { SessionMessage, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { PierError } from '@ai-pier/core';
import { transcriptEntries, type TranscriptRecord } from './json-lines.ts';
import {
  capturePrefixFingerprint,
  verifyPrefixFingerprint,
  type PrefixFingerprint,
} from './prefix-fingerprint.ts';
import type { HistoryRow } from './turns.ts';
import { object } from './tool-step.ts';

const diagnostics = channel('ai-pier.claude.history');

export interface TranscriptFileIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface ParsedSegment {
  entries: SessionStoreEntry[];
  byId: Map<string, TranscriptRecord>;
  boundary?: string;
}

interface ParsedTranscriptCache {
  id: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  /** Exact byte offset immediately after the last complete LF-terminated JSON line. */
  completeOffset: number;
  /** Estimated V8 heap footprint in bytes for LRU accounting. */
  estimatedBytes: number;
  /** Prefix fingerprint up to completeOffset to prove the file was purely appended. */
  prefix: PrefixFingerprint;
  segments: ParsedSegment[];
}

export const CLAUDE_PARSED_CACHE_MAX_BYTES = 20 * 1024 * 1024;
export const CLAUDE_MAX_CACHEABLE_RAW_BYTES = 16 * 1024 * 1024;
const CLAUDE_HEAP_EXPANSION_FACTOR = 2.5;

function estimateParsedMemoryBytes(rawBytes: number): number {
  return Math.max(4096, Math.ceil(rawBytes * CLAUDE_HEAP_EXPANSION_FACTOR));
}

// Keep parsed segments only for a small handful of actively read transcripts with a
// strict memory ceiling and bounded idle TTL so live streaming sessions update
// incrementally without pinning huge transcripts in the broker heap.
const parsedCache = new LRUCache<string, ParsedTranscriptCache>({
  max: 4,
  maxSize: CLAUDE_PARSED_CACHE_MAX_BYTES,
  sizeCalculation: (entry) => entry.estimatedBytes,
  ttl: 90_000,
});

export function getClaudeParsedCacheStats(): {
  size: number;
  calculatedSize: number;
  has: (path: string) => boolean;
} {
  return {
    size: parsedCache.size,
    calculatedSize: parsedCache.calculatedSize,
    has: (path: string) => parsedCache.peek(path) !== undefined,
  };
}

// Keep only a public label on this SDK-selected row. API payloads can contain private text.
function nativeFailure(message: unknown, error: unknown) {
  const { model, content, stop_reason } = object(message);
  if (model !== '<synthetic>') return;
  const block = Array.isArray(content) && content.length === 1 ? object(content[0]) : undefined;
  if (block?.text === 'Request timed out') return '本轮回复超时';
  if (
    error === 'invalid_request' &&
    stop_reason === 'stop_sequence' &&
    block?.type === 'text' &&
    block.text === 'Prompt is too long'
  )
    return '本轮上下文过长';
  return '本轮回复失败';
}

// Restore only facts belonging to rows on the SDK-selected branch. In particular,
// the SDK flattens visibility flags into is_meta and omits local_command.content.
function nativeRow(row: SessionMessage, record?: TranscriptRecord): HistoryRow {
  if (!record || record.entry.type !== row.type) return row;
  const raw = record.entry;
  if (row.type === 'system' && raw.subtype === 'local_command' && typeof raw.content === 'string')
    return { ...row, message: { content: raw.content } };
  if (row.type === 'assistant') {
    const isApiErrorMessage = raw.isApiErrorMessage === true;
    return {
      ...row,
      isApiErrorMessage,
      apiFailure: isApiErrorMessage ? nativeFailure(row.message, raw.error) : undefined,
      endByte: raw.forkedFrom ? undefined : record.endByte,
    };
  }
  if (row.type !== 'user') return row;
  return {
    ...row,
    origin: raw.origin,
    isMeta: raw.isMeta,
    isVisibleInTranscriptOnly: raw.isVisibleInTranscriptOnly,
    isCompactSummary: raw.isCompactSummary === true,
    sourceToolUseID: raw.sourceToolUseID,
    toolUseResult: raw.toolUseResult,
  };
}

function appendRecordsToSegments(
  segments: ParsedSegment[],
  records: readonly TranscriptRecord[],
): void {
  let current = segments[segments.length - 1];
  for (const record of records) {
    const { entry } = record;
    let projected = entry;
    if (
      entry.type === 'system' &&
      entry.subtype === 'compact_boundary' &&
      entry.logicalParentUuid
    ) {
      if (typeof entry.logicalParentUuid !== 'string')
        throw new PierError('source_unavailable', '原生会话的压缩关联格式无效。', 502);
      if (current.byId.has(entry.logicalParentUuid)) {
        projected = { ...entry, parentUuid: entry.logicalParentUuid };
      } else {
        if (typeof entry.uuid !== 'string')
          throw new PierError('source_unavailable', '原生会话的压缩边界缺少标识。', 502);
        current = { entries: [], byId: new Map(), boundary: entry.uuid };
        segments.push(current);
      }
    }
    current.entries.push(projected);
    if (typeof entry.uuid === 'string') current.byId.set(entry.uuid, record);
  }
}

function cloneSegments(segments: readonly ParsedSegment[]): ParsedSegment[] {
  return segments.map((segment) => ({
    entries: [...segment.entries],
    byId: new Map(segment.byId),
    ...(segment.boundary !== undefined ? { boundary: segment.boundary } : {}),
  }));
}

function sameRevision(
  stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  file: TranscriptFileIdentity,
): boolean {
  return (
    stat.dev === file.dev &&
    stat.ino === file.ino &&
    stat.size === file.size &&
    stat.mtimeNs === file.mtimeNs &&
    stat.ctimeNs === file.ctimeNs
  );
}

async function loadSegments(
  id: string,
  file: TranscriptFileIdentity,
  bypassCache = false,
): Promise<readonly ParsedSegment[]> {
  const fileSize = Number(file.size);
  const isOversized =
    fileSize > CLAUDE_MAX_CACHEABLE_RAW_BYTES ||
    estimateParsedMemoryBytes(fileSize) > CLAUDE_PARSED_CACHE_MAX_BYTES;
  const cached = bypassCache ? parsedCache.peek(file.path) : parsedCache.get(file.path);
  let baseSegments: ParsedSegment[] | undefined;
  let startOffset = 0;

  if (cached && cached.id === id && cached.dev === file.dev && cached.ino === file.ino) {
    if (
      file.size === cached.size &&
      file.mtimeNs === cached.mtimeNs &&
      file.ctimeNs === cached.ctimeNs
    ) {
      if (isOversized && !bypassCache) parsedCache.delete(file.path);
      if (fileSize === cached.completeOffset) return cached.segments;
      if (cached.completeOffset > 0 && fileSize > cached.completeOffset) {
        baseSegments = cloneSegments(cached.segments);
        startOffset = cached.completeOffset;
      }
    } else if (
      file.size > cached.size &&
      cached.completeOffset > 0 &&
      fileSize > cached.completeOffset
    ) {
      const handle = await open(file.path, 'r');
      try {
        if (await verifyPrefixFingerprint(handle, cached.prefix)) {
          baseSegments = cloneSegments(cached.segments);
          startOffset = cached.completeOffset;
        } else if (!bypassCache) {
          parsedCache.delete(file.path);
        }
      } finally {
        await handle.close();
      }
    } else if (!bypassCache) {
      // Same-size in-place modification (mtimeNs/ctimeNs changed) or truncation: force cold read.
      parsedCache.delete(file.path);
    }
  }

  // Evict any prior cache entry as soon as the file crosses the size ceiling,
  // even when newly appended bytes have no trailing LF (`completeRecords.length === 0`).
  if (isOversized && !bypassCache) {
    parsedCache.delete(file.path);
  }

  const completeRecords: TranscriptRecord[] = [];
  const trailingRecords: TranscriptRecord[] = [];
  let completeOffset = startOffset;
  for await (const record of transcriptEntries(file.path, undefined, startOffset)) {
    if (record.lineEndOffset !== undefined) {
      completeRecords.push(record);
      completeOffset = record.lineEndOffset;
    } else {
      trailingRecords.push(record);
    }
  }

  const segments: ParsedSegment[] = baseSegments ?? [{ entries: [], byId: new Map() }];

  if (completeRecords.length > 0) {
    try {
      appendRecordsToSegments(segments, completeRecords);
    } catch (error) {
      if (!bypassCache) parsedCache.delete(file.path);
      throw error;
    }
    if (!bypassCache && !isOversized) {
      const estimatedBytes = estimateParsedMemoryBytes(completeOffset);
      if (estimatedBytes > CLAUDE_PARSED_CACHE_MAX_BYTES) {
        parsedCache.delete(file.path);
      } else {
        const handle = await open(file.path, 'r');
        try {
          const before = await handle.stat({ bigint: true });
          if (sameRevision(before, file)) {
            const prefix = await capturePrefixFingerprint(handle, completeOffset);
            const after = await handle.stat({ bigint: true });
            if (prefix && sameRevision(after, file)) {
              parsedCache.set(file.path, {
                id,
                dev: file.dev,
                ino: file.ino,
                size: file.size,
                mtimeNs: file.mtimeNs,
                ctimeNs: file.ctimeNs,
                completeOffset,
                estimatedBytes,
                prefix,
                segments,
              });
            }
          }
        } finally {
          await handle.close();
        }
      }
    }
  }

  if (trailingRecords.length === 0) return segments;
  // Trailing non-LF-terminated line is projected for this read without advancing
  // completeOffset so the next read re-parses it cleanly once flushed.
  const withTrailing = cloneSegments(segments);
  appendRecordsToSegments(withTrailing, trailingRecords);
  return withTrailing;
}

/** Restore the native logical parent at compaction boundaries before the SDK selects its branch. */
export async function readConversationRows(
  id: string,
  file: TranscriptFileIdentity,
  options?: { bypassCache?: boolean },
): Promise<HistoryRow[]> {
  const segments = await loadSegments(id, file, options?.bypassCache === true);
  const result: HistoryRow[] = [];
  for (const segment of segments) {
    const rows = await getSessionMessages(id, {
      includeSystemMessages: true,
      sessionStore: {
        async load(key) {
          if (key.sessionId !== id || key.subpath)
            throw new PierError('source_identity_mismatch', '会话读取身份不一致。', 502);
          return segment.entries;
        },
        async append() {
          throw new Error('This session projection is read-only');
        },
      },
    });
    if (segment.boundary) {
      const boundary = rows.find((row) => row.uuid === segment.boundary);
      if (!boundary) throw new PierError('source_unavailable', '无法确认原生会话的压缩边界。', 502);
      Object.assign(boundary, { history_gap: true });
    }
    for (const row of rows) result.push(nativeRow(row, segment.byId.get(row.uuid)));
  }
  if (segments.length > 1)
    diagnostics.publish({ stage: 'history-segments', count: segments.length });
  return result;
}

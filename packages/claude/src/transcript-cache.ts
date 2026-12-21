import { channel } from 'node:diagnostics_channel';
import { LRUCache } from 'lru-cache';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { SessionMessage, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { PierError } from '@ai-pier/core';
import { readFileSlice, transcriptEntries, type TranscriptRecord } from './json-lines.ts';
import type { HistoryRow } from './turns.ts';
import { object } from './tool-step.ts';

const diagnostics = channel('ai-pier.claude.history');
const FINGERPRINT_BYTES = 64;

export interface TranscriptFileIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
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
  /** Exact byte offset immediately after the last complete LF-terminated JSON line. */
  completeOffset: number;
  /** Tail bytes ending at completeOffset to verify the file was purely appended. */
  tailFingerprint: Buffer;
  segments: ParsedSegment[];
}

// Keep parsed segments only for a small handful of actively read transcripts with a
// bounded idle TTL so live streaming sessions update incrementally in milliseconds
// without pinning large transcripts in memory indefinitely.
const parsedCache = new LRUCache<string, ParsedTranscriptCache>({
  max: 4,
  ttl: 90_000,
});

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

async function loadSegments(
  id: string,
  file: TranscriptFileIdentity,
): Promise<readonly ParsedSegment[]> {
  const fileSize = Number(file.size);
  const cached = parsedCache.get(file.path);
  let baseSegments: ParsedSegment[] | undefined;
  let startOffset = 0;

  if (
    cached &&
    cached.id === id &&
    cached.dev === file.dev &&
    cached.ino === file.ino &&
    cached.completeOffset > 0 &&
    fileSize >= cached.completeOffset
  ) {
    const fpLen = cached.tailFingerprint.length;
    const probe = await readFileSlice(file.path, cached.completeOffset - fpLen, fpLen);
    if (probe.length === fpLen && probe.equals(cached.tailFingerprint)) {
      if (fileSize === cached.completeOffset) return cached.segments;
      baseSegments = cached.segments;
      startOffset = cached.completeOffset;
    }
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

  const segments: ParsedSegment[] = baseSegments
    ? baseSegments
    : [{ entries: [], byId: new Map() }];

  if (completeRecords.length > 0) {
    // Validate & apply complete records cleanly; if compact_boundary validation fails
    // on an appended batch, drop the cache entry rather than leaving partial mutations.
    try {
      appendRecordsToSegments(segments, completeRecords);
    } catch (error) {
      parsedCache.delete(file.path);
      throw error;
    }
    const fpLen = Math.min(FINGERPRINT_BYTES, completeOffset);
    const tailFingerprint = await readFileSlice(file.path, completeOffset - fpLen, fpLen);
    if (tailFingerprint.length === fpLen) {
      parsedCache.set(file.path, {
        id,
        dev: file.dev,
        ino: file.ino,
        completeOffset,
        tailFingerprint,
        segments,
      });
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
): Promise<HistoryRow[]> {
  const segments = await loadSegments(id, file);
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

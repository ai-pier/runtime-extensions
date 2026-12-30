import type { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { PierError, type Activity } from '@ai-pier/core';
import {
  coldArchiveRowSchema,
  expandSourceEventSeqs,
  extractFirstUserText,
  extractTitleFromEvent,
  isUserSourceEvent,
  MAX_EVENTS_PER_SESSION,
  readVerifiedColdArchive,
  summarizeStoredEvents,
  type DshLastTurnFact,
  type DshStoredEvent,
} from './storage-jsonl.ts';
import {
  hasSqliteMessageEvent,
  queryRows,
  querySqliteLastTurnFact,
  resolveSqliteSegments,
  type SqliteFileIdentity,
  type SqliteSegmentSlice,
  type SqlRow,
} from './storage-sqlite-tail.ts';

export const EVENT_CODEC_JSON = 0;
export const EVENT_CODEC_ZSTD = 1;
export const EVENT_CODEC_COLD = 254;
export const EVENT_CODEC_UNREADABLE = 255;

const PROSE_SQLITE_EVENT_TYPES =
  "('session/title', 'turn/start', 'turn/end', 'user/message', 'assistant/message', 'model/selection', 'request/header')";

const sqliteEventRowSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.string(),
  time: z.number().int(),
  surface_op: z.string().nullable(),
  source_seqs: z.string().nullable(),
  ignorable: z.number().int().nullable(),
  codec: z.number().int(),
  data: z.union([z.string(), z.instanceof(Uint8Array)]),
});

export function decodeSqliteEventRow(rawRow: SqlRow): DshStoredEvent | undefined {
  const parsed = sqliteEventRowSchema.safeParse(rawRow);
  if (!parsed.success) return undefined;
  const row = parsed.data;
  if (row.codec === EVENT_CODEC_UNREADABLE || row.codec === EVENT_CODEC_COLD) return undefined;
  try {
    let text: string;
    if (row.codec === EVENT_CODEC_JSON && typeof row.data === 'string') {
      text = row.data;
    } else if (row.codec === EVENT_CODEC_ZSTD && row.data instanceof Uint8Array) {
      text = zstdDecompressSync(row.data).toString('utf8');
    } else {
      return undefined;
    }
    const data: unknown = JSON.parse(text);
    const surfaceOp: unknown =
      row.surface_op === null
        ? undefined
        : row.surface_op.startsWith('{')
          ? JSON.parse(row.surface_op)
          : row.surface_op;
    const sourceEventSeqs =
      row.source_seqs === null ? undefined : expandSourceEventSeqs(JSON.parse(row.source_seqs));
    return {
      seq: row.seq,
      type: row.type,
      time: row.time,
      data,
      ...(surfaceOp !== undefined && { surfaceOp }),
      ...(sourceEventSeqs !== undefined && { sourceEventSeqs }),
      ...(row.ignorable === 1 && { ignorable: true }),
    };
  } catch (error) {
    process.emitWarning(`Skipping corrupt DSH SQLite event seq=${row.seq}: ${String(error)}`, {
      code: 'DSH_STORAGE',
    });
    return undefined;
  }
}

export function readSqliteEventsForSession(
  db: DatabaseSync,
  coldArchiveDir: string,
  sessionId: string,
  headSegmentId: number,
  precomputedSegments?: readonly SqliteSegmentSlice[],
  options?: { proseOnly?: boolean },
): { events: DshStoredEvent[]; truncated: boolean; usedColdArchive: boolean } {
  const segments = precomputedSegments ?? resolveSqliteSegments(db, headSegmentId);
  const proseOnly = options?.proseOnly === true;

  const hasColdTable =
    queryRows(
      db,
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'cold_segments'",
    ).length > 0;

  const eventSql = proseOnly
    ? `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events
       WHERE segment_id = ? AND seq < ? AND type IN ${PROSE_SQLITE_EVENT_TYPES}
       ORDER BY seq ASC`
    : `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events
       WHERE segment_id = ? AND seq < ?
       ORDER BY seq ASC`;

  const events: DshStoredEvent[] = [];
  let usedColdArchive = false;
  for (const seg of segments) {
    const rows = queryRows(db, eventSql, [seg.segmentId, seg.endSeq]);
    if (rows.some((r) => r.codec === EVENT_CODEC_COLD)) {
      usedColdArchive = true;
      if (!hasColdTable) {
        throw new PierError(
          'storage_corrupt',
          `DeepSeek Harness 会话 ${sessionId} 包含冷归档事件但缺少 cold_segments 表。`,
          503,
        );
      }
      const coldRaw = queryRows(
        db,
        'SELECT segment_id, archive, sha256, bytes FROM cold_segments WHERE segment_id = ?',
        [seg.segmentId],
      )[0];
      const coldParsed = coldRaw ? coldArchiveRowSchema.safeParse(coldRaw) : undefined;
      if (!coldParsed?.success) {
        throw new PierError(
          'storage_corrupt',
          `DeepSeek Harness 会话 ${sessionId} 冷归档元数据损坏或缺失。`,
          503,
        );
      }
      const archived = readVerifiedColdArchive(coldArchiveDir, coldParsed.data, sessionId);
      for (const ev of archived) {
        if (ev.seq < seg.endSeq) {
          if (events.length >= MAX_EVENTS_PER_SESSION) {
            events.sort((a, b) => a.seq - b.seq);
            return { events, truncated: true, usedColdArchive };
          }
          events.push(ev);
        }
      }
      continue;
    }
    for (const row of rows) {
      const ev = decodeSqliteEventRow(row);
      if (ev) {
        if (events.length >= MAX_EVENTS_PER_SESSION) {
          events.sort((a, b) => a.seq - b.seq);
          return { events, truncated: true, usedColdArchive };
        }
        events.push(ev);
      }
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return { events, truncated: false, usedColdArchive };
}

export function querySqliteRecencyAtMs(
  db: DatabaseSync,
  segments: readonly SqliteSegmentSlice[],
): { recencyAtMs?: number; needsCold: boolean } {
  let recencyAtMs: number | undefined;
  let needsCold = false;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const turnStartRow = queryRows(
      db,
      `SELECT time FROM events
       WHERE segment_id = ? AND seq < ? AND type = 'turn/start'
       ORDER BY seq DESC
       LIMIT 1`,
      [seg.segmentId, seg.endSeq],
    )[0];
    if (typeof turnStartRow?.time === 'number') {
      recencyAtMs = turnStartRow.time;
      break;
    }
  }
  const userStmt = db.prepare(
    `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
     FROM events
     WHERE segment_id = ? AND seq < ? AND type = 'user/message'
     ORDER BY seq DESC`,
  );
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    let foundUser = false;
    for (const raw of userStmt.iterate(seg.segmentId, seg.endSeq) as Iterable<SqlRow>) {
      if (raw.codec === EVENT_CODEC_COLD) {
        needsCold = true;
        break;
      }
      const ev = decodeSqliteEventRow(raw);
      if (ev && isUserSourceEvent(ev)) {
        if (recencyAtMs === undefined || ev.time > recencyAtMs) recencyAtMs = ev.time;
        foundUser = true;
        break;
      }
    }
    if (foundUser) break;
  }
  return { recencyAtMs, needsCold };
}

export function readSqliteSessionSummary(
  db: DatabaseSync,
  sqlitePath: string,
  sessionId: string,
  headSegmentId: number,
  coldArchiveDir: string,
  fileIdentityBeforeOpen?: SqliteFileIdentity,
): {
  title?: string;
  lastEventTime?: number;
  recencyAtMs?: number;
  eventCount: number;
  activity: Activity;
  lastTurn: DshLastTurnFact;
  hasConversationActivity: boolean;
  usedColdArchive: boolean;
} {
  const segments = resolveSqliteSegments(db, headSegmentId);
  let eventCount = 0;
  let lastEventTime: number | undefined;
  for (const seg of segments) {
    const agg = queryRows(
      db,
      'SELECT COUNT(*) AS cnt, MAX(time) AS last_time FROM events WHERE segment_id = ? AND seq < ?',
      [seg.segmentId, seg.endSeq],
    )[0];
    if (typeof agg?.cnt === 'number') eventCount += agg.cnt;
    if (
      typeof agg?.last_time === 'number' &&
      (lastEventTime === undefined || agg.last_time > lastEventTime)
    ) {
      lastEventTime = agg.last_time;
    }
  }

  const tailTurn = querySqliteLastTurnFact({
    db,
    sqlitePath,
    sessionId,
    segments,
    coldCodec: EVENT_CODEC_COLD,
    decodeRow: decodeSqliteEventRow,
    fileIdentityBeforeOpen,
  });
  let lastTurn = tailTurn.lastTurn;
  let needsCold = tailTurn.needsCold;
  let hasConversationActivity = lastTurn.seq !== undefined || tailTurn.needsCold;

  let title: string | undefined;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const titleRow = queryRows(
      db,
      `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events
       WHERE segment_id = ? AND seq < ? AND type = 'session/title'
       ORDER BY seq DESC
       LIMIT 1`,
      [seg.segmentId, seg.endSeq],
    )[0];
    if (!titleRow) continue;
    if (titleRow.codec === EVENT_CODEC_COLD) {
      needsCold = true;
      break;
    }
    const ev = decodeSqliteEventRow(titleRow);
    title = ev && extractTitleFromEvent(ev);
    if (title) break;
  }

  if (!title) {
    for (const seg of segments) {
      const userRows = queryRows(
        db,
        `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
         FROM events
         WHERE segment_id = ? AND seq < ? AND type = 'user/message'
         ORDER BY seq ASC
         LIMIT 5`,
        [seg.segmentId, seg.endSeq],
      );
      if (userRows.length > 0) hasConversationActivity = true;
      if (userRows.some((r) => r.codec === EVENT_CODEC_COLD)) {
        needsCold = true;
      }
      for (const row of userRows) {
        const ev = decodeSqliteEventRow(row);
        const text = ev && extractFirstUserText(ev);
        if (text) {
          title = text;
          break;
        }
      }
      if (title) break;
    }
  }

  const recencyFact = querySqliteRecencyAtMs(db, segments);
  let recencyAtMs = recencyFact.recencyAtMs;
  if (recencyFact.needsCold) needsCold = true;

  let usedColdArchive = false;
  if (eventCount > 0 && needsCold) {
    usedColdArchive = true;
    try {
      const { events } = readSqliteEventsForSession(
        db,
        coldArchiveDir,
        sessionId,
        headSegmentId,
        segments,
      );
      const scanned = summarizeStoredEvents(events);
      if (!title) title = scanned.title;
      if (tailTurn.needsCold) lastTurn = scanned.lastTurn;
      if (scanned.recencyAtMs !== undefined) recencyAtMs = scanned.recencyAtMs;
      if (scanned.hasConversationActivity) hasConversationActivity = true;
    } catch (error) {
      // Listing still exposes the session row; reading it surfaces the exact archive integrity failure.
      process.emitWarning(`DSH cold archive summary skipped for ${sessionId}: ${String(error)}`, {
        code: 'DSH_STORAGE',
      });
    }
  }

  if (!hasConversationActivity && eventCount > 0) {
    hasConversationActivity = hasSqliteMessageEvent(db, segments);
  }
  return {
    title,
    lastEventTime,
    recencyAtMs,
    eventCount,
    activity: lastTurn.activity,
    lastTurn,
    hasConversationActivity,
    usedColdArchive,
  };
}

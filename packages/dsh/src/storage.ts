import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { PierError, type Activity } from '@ai-pier/core';
import { isValidDshNativeId, type DshConfig } from './config.ts';
import {
  activityFromLastTurnEvent,
  coldArchiveRowSchema,
  expandSourceEventSeqs,
  extractFirstUserText,
  extractTitleFromEvent,
  isListableHeader,
  MAX_EVENTS_PER_SESSION,
  parseHeaderJson,
  parseJsonlEvents,
  readJsonlFile,
  readVerifiedColdArchive,
  scanJsonlFiles,
  type DshSessionHeader,
  type DshStoredEvent,
  type DshStoredSessionData,
  type DshStoredSessionMeta,
} from './storage-jsonl.ts';
import { readZeroWriteSqlite } from './storage-sqlite-open.ts';

export type { DshSessionHeader, DshStoredEvent, DshStoredSessionData, DshStoredSessionMeta };

const EVENT_CODEC_JSON = 0;
const EVENT_CODEC_ZSTD = 1;
const EVENT_CODEC_COLD = 254;
const EVENT_CODEC_UNREADABLE = 255;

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

type SqlRow = Record<string, SQLOutputValue>;

function queryRows(db: DatabaseSync, sql: string, params: readonly SQLInputValue[] = []): SqlRow[] {
  return db.prepare(sql).all(...params) as SqlRow[];
}

function decodeSqliteEventRow(rawRow: SqlRow): DshStoredEvent | undefined {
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

function readSqliteEventsForSession(
  db: DatabaseSync,
  coldArchiveDir: string,
  sessionId: string,
  headSegmentId: number,
): DshStoredEvent[] {
  const hasSegmentPaths =
    queryRows(
      db,
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'segment_paths'",
    ).length > 0;
  const segments: Array<{ segmentId: number; endSeq: number }> = [];
  if (hasSegmentPaths) {
    const rows = queryRows(
      db,
      `SELECT m.member_id AS segment_id, m.end_seq AS end_seq
       FROM segment_paths m
       JOIN segments s ON s.segment_id = m.member_id
       WHERE m.segment_id = ?
       ORDER BY s.base_seq ASC, m.member_id ASC`,
      [headSegmentId],
    );
    for (const row of rows) {
      if (typeof row.segment_id === 'number' && typeof row.end_seq === 'number') {
        segments.push({ segmentId: row.segment_id, endSeq: row.end_seq });
      }
    }
  }
  if (segments.length === 0) {
    segments.push({ segmentId: headSegmentId, endSeq: Number.MAX_SAFE_INTEGER });
  }

  const hasColdTable =
    queryRows(
      db,
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'cold_segments'",
    ).length > 0;

  const events: DshStoredEvent[] = [];
  for (const seg of segments) {
    const rows = queryRows(
      db,
      `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events
       WHERE segment_id = ? AND seq < ?
       ORDER BY seq ASC`,
      [seg.segmentId, seg.endSeq],
    );
    if (rows.some((r) => r.codec === EVENT_CODEC_COLD)) {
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
        if (ev.seq < seg.endSeq) events.push(ev);
        if (events.length >= MAX_EVENTS_PER_SESSION) return events;
      }
      continue;
    }
    for (const row of rows) {
      const ev = decodeSqliteEventRow(row);
      if (ev) events.push(ev);
      if (events.length >= MAX_EVENTS_PER_SESSION) return events;
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

function readSqliteSessionSummary(
  db: DatabaseSync,
  sessionId: string,
  headSegmentId: number,
  coldArchiveDir: string,
): { title?: string; lastEventTime?: number; eventCount: number; activity: Activity } {
  const hasSegmentPaths =
    queryRows(
      db,
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'segment_paths'",
    ).length > 0;
  const aggSql = hasSegmentPaths
    ? `SELECT COUNT(*) AS cnt, MAX(e.time) AS last_time
       FROM segment_paths p
       JOIN events e ON e.segment_id = p.member_id AND e.seq < p.end_seq
       WHERE p.segment_id = ?`
    : `SELECT COUNT(*) AS cnt, MAX(time) AS last_time FROM events WHERE segment_id = ?`;
  const agg = queryRows(db, aggSql, [headSegmentId])[0];
  const eventCount = typeof agg?.cnt === 'number' ? agg.cnt : 0;
  const lastEventTime = typeof agg?.last_time === 'number' ? agg.last_time : undefined;

  const turnSql = hasSegmentPaths
    ? `SELECT e.seq, e.type, e.time, e.surface_op, e.source_seqs, e.ignorable, e.codec, e.data
       FROM segment_paths p
       JOIN events e ON e.segment_id = p.member_id AND e.seq < p.end_seq
       WHERE p.segment_id = ? AND e.type IN ('turn/start', 'turn/end')
       ORDER BY e.seq DESC LIMIT 1`
    : `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events WHERE segment_id = ? AND type IN ('turn/start', 'turn/end')
       ORDER BY seq DESC LIMIT 1`;
  const lastTurnRow = queryRows(db, turnSql, [headSegmentId])[0];
  const lastTurnCold = lastTurnRow?.codec === EVENT_CODEC_COLD;
  let activity: Activity =
    lastTurnRow && !lastTurnCold
      ? activityFromLastTurnEvent(decodeSqliteEventRow(lastTurnRow))
      : { state: 'idle' };

  const titleSql = hasSegmentPaths
    ? `SELECT e.seq, e.type, e.time, e.surface_op, e.source_seqs, e.ignorable, e.codec, e.data
       FROM segment_paths p
       JOIN events e ON e.segment_id = p.member_id AND e.seq < p.end_seq
       WHERE p.segment_id = ? AND e.type = 'session/title'
       ORDER BY e.seq DESC LIMIT 1`
    : `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
       FROM events WHERE segment_id = ? AND type = 'session/title'
       ORDER BY seq DESC LIMIT 1`;
  const titleRow = queryRows(db, titleSql, [headSegmentId])[0];
  let title: string | undefined;
  if (titleRow) {
    const ev = decodeSqliteEventRow(titleRow);
    title = ev && extractTitleFromEvent(ev);
  }

  let userRows: SqlRow[] = [];
  if (!title) {
    const userSql = hasSegmentPaths
      ? `SELECT e.seq, e.type, e.time, e.surface_op, e.source_seqs, e.ignorable, e.codec, e.data
         FROM segment_paths p
         JOIN events e ON e.segment_id = p.member_id AND e.seq < p.end_seq
         WHERE p.segment_id = ? AND e.type = 'user/message'
         ORDER BY e.seq ASC LIMIT 5`
      : `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
         FROM events WHERE segment_id = ? AND type = 'user/message'
         ORDER BY seq ASC LIMIT 5`;
    userRows = queryRows(db, userSql, [headSegmentId]);
    for (const row of userRows) {
      const ev = decodeSqliteEventRow(row);
      const text = ev && extractFirstUserText(ev);
      if (text) {
        title = text;
        break;
      }
    }
  }

  const needsColdTitle =
    !title &&
    (titleRow?.codec === EVENT_CODEC_COLD || userRows.some((r) => r.codec === EVENT_CODEC_COLD));
  if (eventCount > 0 && (needsColdTitle || lastTurnCold)) {
    try {
      const events = readSqliteEventsForSession(db, coldArchiveDir, sessionId, headSegmentId);
      let explicit: string | undefined;
      let fallback: string | undefined;
      let lastTurnEvent: DshStoredEvent | undefined;
      for (const ev of events) {
        if (ev.type === 'turn/start' || ev.type === 'turn/end') lastTurnEvent = ev;
        const t = extractTitleFromEvent(ev);
        if (t) explicit = t;
        if (!fallback) fallback = extractFirstUserText(ev);
      }
      if (!title) title = explicit ?? fallback;
      if (lastTurnCold) activity = activityFromLastTurnEvent(lastTurnEvent);
    } catch (error) {
      // Listing still exposes the session row; reading it surfaces the exact archive integrity failure.
      process.emitWarning(`DSH cold archive summary skipped for ${sessionId}: ${String(error)}`, {
        code: 'DSH_STORAGE',
      });
    }
  }
  return { title, lastEventTime, eventCount, activity };
}

export function listStoredSessions(
  config: DshConfig,
  reportIssue?: (error: PierError) => void,
): DshStoredSessionMeta[] {
  const byId = new Map<string, DshStoredSessionMeta>();
  // Every session_id registered in SQLite (including excluded subagents/omitted rows) owns its identity
  // and must never be resurrected from stale legacy JSONL files.
  const sqliteOwnedIds = new Set<string>();

  const corruptRowIds: string[] = [];
  const sqliteOutcome = readZeroWriteSqlite(config.sqlitePath, (db) => {
    const rows = queryRows(
      db,
      'SELECT session_id, header, head_segment_id FROM sessions ORDER BY session_key DESC',
    );
    const items: DshStoredSessionMeta[] = [];
    for (const row of rows) {
      if (typeof row.session_id === 'string') sqliteOwnedIds.add(row.session_id);
      if (
        typeof row.session_id !== 'string' ||
        typeof row.header !== 'string' ||
        typeof row.head_segment_id !== 'number'
      ) {
        corruptRowIds.push(typeof row.session_id === 'string' ? row.session_id : '<invalid-row>');
        continue;
      }
      const header = parseHeaderJson(row.header, row.session_id);
      if (!header) {
        corruptRowIds.push(row.session_id);
        continue;
      }
      if (!isListableHeader(header)) continue;
      const summary = readSqliteSessionSummary(
        db,
        header.id,
        row.head_segment_id,
        config.coldArchiveDir,
      );
      items.push({
        id: header.id,
        header,
        backend: 'sqlite',
        eventCount: summary.eventCount,
        lastEventTime: summary.lastEventTime,
        title: summary.title,
        activity: summary.activity,
        revision: `sqlite:${summary.eventCount}:${summary.lastEventTime ?? header.createdAt}`,
      });
    }
    return items;
  });

  if (sqliteOutcome.state === 'error') {
    // Never silently fall back to stale legacy JSONL when the authoritative SQLite store is unreadable.
    if (reportIssue) {
      reportIssue(sqliteOutcome.error);
      return [];
    }
    throw sqliteOutcome.error;
  }

  if (corruptRowIds.length > 0) {
    const corruptError = new PierError(
      'storage_corrupt',
      `DeepSeek Harness SQLite 存在 ${corruptRowIds.length} 条损坏的会话元数据记录。`,
      503,
    );
    if (reportIssue) {
      reportIssue(corruptError);
    } else {
      throw corruptError;
    }
  }

  if (sqliteOutcome.state === 'ok') {
    for (const item of sqliteOutcome.value) byId.set(item.id, item);
  }

  for (const file of scanJsonlFiles(config.sessionsRoot)) {
    const text = readJsonlFile(file.filePath, file.compressed);
    if (!text) continue;
    const parsed = parseJsonlEvents(text);
    if (!parsed.header || !isListableHeader(parsed.header)) continue;
    if (sqliteOwnedIds.has(parsed.header.id) || byId.has(parsed.header.id)) continue;
    byId.set(parsed.header.id, {
      id: parsed.header.id,
      header: parsed.header,
      backend: 'jsonl',
      eventCount: parsed.events.length,
      lastEventTime: parsed.lastEventTime,
      title: parsed.title,
      activity: parsed.activity,
      filePath: file.filePath,
      revision: `jsonl:${file.size}:${Math.trunc(file.mtimeMs)}:${parsed.events.length}`,
    });
  }

  return [...byId.values()];
}

export function readStoredSession(
  config: DshConfig,
  nativeId: string,
): DshStoredSessionData | undefined {
  if (!isValidDshNativeId(nativeId)) return undefined;

  let ownedBySqlite = false;
  const sqliteOutcome = readZeroWriteSqlite(config.sqlitePath, (db) => {
    const row = queryRows(
      db,
      'SELECT session_id, header, head_segment_id FROM sessions WHERE session_id = ?',
      [nativeId],
    )[0];
    if (!row) return undefined;
    ownedBySqlite = true;
    if (
      typeof row.session_id !== 'string' ||
      typeof row.header !== 'string' ||
      typeof row.head_segment_id !== 'number'
    ) {
      throw new PierError(
        'storage_corrupt',
        `DeepSeek Harness 会话 ${nativeId} 的 SQLite 行结构损坏。`,
        503,
      );
    }
    const header = parseHeaderJson(row.header, row.session_id);
    if (!header) {
      throw new PierError(
        'storage_corrupt',
        `DeepSeek Harness 会话 ${nativeId} 的 header JSON 损坏或非法。`,
        503,
      );
    }
    if (!isListableHeader(header)) return undefined;
    const events = readSqliteEventsForSession(
      db,
      config.coldArchiveDir,
      header.id,
      row.head_segment_id,
    );
    let explicitTitle: string | undefined;
    let fallbackTitle: string | undefined;
    let lastEventTime: number | undefined;
    for (const ev of events) {
      lastEventTime = ev.time;
      const t = extractTitleFromEvent(ev);
      if (t) explicitTitle = t;
      if (!fallbackTitle) fallbackTitle = extractFirstUserText(ev);
    }
    return {
      meta: {
        id: header.id,
        header,
        backend: 'sqlite' as const,
        eventCount: events.length,
        lastEventTime,
        title: explicitTitle ?? fallbackTitle,
        revision: `sqlite:${events.length}:${lastEventTime ?? header.createdAt}`,
      },
      events,
    };
  });

  if (sqliteOutcome.state === 'error') {
    throw sqliteOutcome.error;
  }
  if (sqliteOutcome.state === 'ok' && sqliteOutcome.value) {
    return sqliteOutcome.value;
  }
  // If SQLite owns this session_id (e.g. origin === 'subagent'), refuse legacy JSONL resurrection.
  if (ownedBySqlite) return undefined;

  for (const file of scanJsonlFiles(config.sessionsRoot)) {
    const text = readJsonlFile(file.filePath, file.compressed);
    if (!text) continue;
    const parsed = parseJsonlEvents(text);
    if (!parsed.header || parsed.header.id !== nativeId || !isListableHeader(parsed.header)) {
      continue;
    }
    return {
      meta: {
        id: parsed.header.id,
        header: parsed.header,
        backend: 'jsonl',
        eventCount: parsed.events.length,
        lastEventTime: parsed.lastEventTime,
        title: parsed.title,
        filePath: file.filePath,
        revision: `jsonl:${file.size}:${Math.trunc(file.mtimeMs)}:${parsed.events.length}`,
      },
      events: parsed.events,
    };
  }
  return undefined;
}

export function fingerprintStoredSessions(config: DshConfig): Map<string, string> {
  const result = new Map<string, string>();
  const issues: PierError[] = [];
  for (const meta of listStoredSessions(config, (err) => issues.push(err))) {
    result.set(meta.id, `${meta.revision}:${meta.title ?? ''}:${meta.activity?.state ?? 'idle'}`);
  }
  return result;
}

import { PierError } from '@ai-pier/core';
import { isValidDshNativeId, type DshConfig } from './config.ts';
import {
  clearStorageCachesForTests,
  formatFileIdentityKey,
  formatSqliteIdentityKey,
  getCachedJsonlMeta,
  getCachedSessionEntry,
  getCachedSqliteList,
  getStorageCacheStatsForTests,
  readFileStatIdentity,
  sessionCacheKey,
  setCachedJsonlMeta,
  setCachedSessionEntry,
  setCachedSqliteList,
  type DshStorageCacheStats,
} from './storage-cache.ts';
import {
  isListableHeader,
  parseHeaderJson,
  parseJsonlEvents,
  readJsonlFile,
  scanJsonlFiles,
  summarizeStoredEvents,
  type DiscoveredJsonlFile,
  type DshLastTurnFact,
  type DshSessionHeader,
  type DshStoredEvent,
  type DshStoredSessionData,
  type DshStoredSessionMeta,
} from './storage-jsonl.ts';
import { readZeroWriteSqlite } from './storage-sqlite-open.ts';
import {
  decodeSqliteEventRow,
  EVENT_CODEC_COLD,
  querySqliteRecencyAtMs,
  readSqliteEventsForSession,
  readSqliteSessionSummary,
} from './storage-sqlite-read.ts';
import {
  clearSqliteTailCacheForTests as clearTailCacheOnly,
  countSqliteTurnStarts,
  hasSqliteMessageEvent,
  queryRows,
  querySqliteLastTurnFact,
  readSqliteFileIdentity,
  resolveSqliteSegments,
  SQLITE_LAST_TURN_INCREMENTAL_SQL,
  SQLITE_LAST_TURN_SEGMENT_SQL,
  SQLITE_SEGMENTS_SQL,
} from './storage-sqlite-tail.ts';
import { buildDshTranscript, type DshTranscriptSnapshot } from './transcript.ts';

export {
  getStorageCacheStatsForTests,
  SQLITE_LAST_TURN_INCREMENTAL_SQL,
  SQLITE_LAST_TURN_SEGMENT_SQL,
  SQLITE_SEGMENTS_SQL,
};

export type {
  DshLastTurnFact,
  DshSessionHeader,
  DshStorageCacheStats,
  DshStoredEvent,
  DshStoredSessionData,
  DshStoredSessionMeta,
};

export interface DshStorageReadOptions {
  readonly proseOnly?: boolean;
  readonly bypassCache?: boolean;
}

export function clearSqliteTailCacheForTests(): void {
  clearTailCacheOnly();
  clearStorageCachesForTests();
}

function readJsonlMetaCached(file: DiscoveredJsonlFile): {
  sessionId?: string;
  meta?: DshStoredSessionMeta;
} {
  const identityBefore = readFileStatIdentity(file.filePath);
  const cached = getCachedJsonlMeta(file.filePath, identityBefore);
  if (cached) {
    return { sessionId: cached.sessionId, meta: cached.meta };
  }
  const text = readJsonlFile(file.filePath, file.compressed);
  if (!text) return {};
  const parsed = parseJsonlEvents(text);
  const sessionId = parsed.header?.id;
  const meta: DshStoredSessionMeta | undefined =
    parsed.header && isListableHeader(parsed.header) && parsed.hasConversationActivity
      ? {
          id: parsed.header.id,
          header: parsed.header,
          backend: 'jsonl',
          eventCount: parsed.events.length,
          lastEventTime: parsed.lastEventTime,
          ...(parsed.recencyAtMs !== undefined && { recencyAtMs: parsed.recencyAtMs }),
          title: parsed.title,
          activity: parsed.activity,
          lastTurn: parsed.lastTurn,
          hasConversationActivity: parsed.hasConversationActivity,
          filePath: file.filePath,
          revision: `jsonl:${file.size}:${Math.trunc(file.mtimeMs)}:${parsed.events.length}`,
        }
      : undefined;
  setCachedJsonlMeta(file.filePath, identityBefore, { sessionId, meta });
  return { sessionId, meta };
}

export function listStoredSessions(
  config: DshConfig,
  reportIssue?: (error: PierError) => void,
): DshStoredSessionMeta[] {
  const byId = new Map<string, DshStoredSessionMeta>();
  // Every session_id registered in SQLite (including excluded subagents/omitted rows) owns its identity
  // and must never be resurrected from stale legacy JSONL files.
  let sqliteOwnedIds = new Set<string>();

  const fileBeforeOpen = readSqliteFileIdentity(config.sqlitePath);
  const cachedSqliteList = getCachedSqliteList(config.sqlitePath, fileBeforeOpen);
  if (cachedSqliteList) {
    sqliteOwnedIds = new Set(cachedSqliteList.sqliteOwnedIds);
    for (const item of cachedSqliteList.items) byId.set(item.id, item);
  } else {
    const corruptRowIds: string[] = [];
    let usedColdArchive = false;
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
          config.sqlitePath,
          header.id,
          row.head_segment_id,
          config.coldArchiveDir,
          fileBeforeOpen,
        );
        if (summary.usedColdArchive) usedColdArchive = true;
        // Exclude unstarted 0-turn / 0-message shell sessions (e.g. aborted session/new leftovers).
        if (!summary.hasConversationActivity) continue;
        items.push({
          id: header.id,
          header,
          backend: 'sqlite',
          eventCount: summary.eventCount,
          lastEventTime: summary.lastEventTime,
          ...(summary.recencyAtMs !== undefined && { recencyAtMs: summary.recencyAtMs }),
          title: summary.title,
          activity: summary.activity,
          lastTurn: summary.lastTurn,
          hasConversationActivity: summary.hasConversationActivity,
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
      if (corruptRowIds.length === 0 && !usedColdArchive) {
        setCachedSqliteList(
          config.sqlitePath,
          fileBeforeOpen,
          readSqliteFileIdentity(config.sqlitePath),
          sqliteOutcome.value,
          new Set(sqliteOwnedIds),
        );
      }
    }
  }

  for (const file of scanJsonlFiles(config.sessionsRoot)) {
    const { meta } = readJsonlMetaCached(file);
    if (!meta) continue;
    if (sqliteOwnedIds.has(meta.id) || byId.has(meta.id)) continue;
    byId.set(meta.id, meta);
  }

  return [...byId.values()];
}

export function readStoredSessionMeta(
  config: DshConfig,
  nativeId: string,
): DshStoredSessionMeta | undefined {
  if (!isValidDshNativeId(nativeId)) return undefined;

  const fileBeforeOpen = readSqliteFileIdentity(config.sqlitePath);
  const sqliteIdKey = fileBeforeOpen ? formatSqliteIdentityKey(fileBeforeOpen) : undefined;
  const cachedSession = getCachedSessionEntry(
    sessionCacheKey('sqlite', config.sqlitePath, nativeId),
    sqliteIdKey,
    true,
  );
  if (cachedSession) return cachedSession.data.meta;

  const cachedList = getCachedSqliteList(config.sqlitePath, fileBeforeOpen);
  if (cachedList) {
    const hit = cachedList.items.find((item) => item.id === nativeId);
    if (hit) return hit;
    if (cachedList.sqliteOwnedIds.has(nativeId)) return undefined;
  } else {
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
      const summary = readSqliteSessionSummary(
        db,
        config.sqlitePath,
        header.id,
        row.head_segment_id,
        config.coldArchiveDir,
        fileBeforeOpen,
      );
      if (!summary.hasConversationActivity) return undefined;
      return {
        id: header.id,
        header,
        backend: 'sqlite' as const,
        eventCount: summary.eventCount,
        lastEventTime: summary.lastEventTime,
        ...(summary.recencyAtMs !== undefined && { recencyAtMs: summary.recencyAtMs }),
        title: summary.title,
        activity: summary.activity,
        lastTurn: summary.lastTurn,
        hasConversationActivity: summary.hasConversationActivity,
        revision: `sqlite:${summary.eventCount}:${summary.lastEventTime ?? header.createdAt}`,
      };
    });
    if (sqliteOutcome.state === 'error') throw sqliteOutcome.error;
    if (sqliteOutcome.state === 'ok' && sqliteOutcome.value) return sqliteOutcome.value;
    if (ownedBySqlite) return undefined;
  }

  for (const file of scanJsonlFiles(config.sessionsRoot)) {
    const { sessionId, meta } = readJsonlMetaCached(file);
    if (sessionId === nativeId) return meta;
  }
  return undefined;
}

function readStoredSessionInternal(
  config: DshConfig,
  nativeId: string,
  options?: DshStorageReadOptions,
):
  | { data: DshStoredSessionData; cachedEntry?: { transcript?: DshTranscriptSnapshot } }
  | undefined {
  if (!isValidDshNativeId(nativeId)) return undefined;
  const proseOnly = options?.proseOnly === true;
  const bypassCache = options?.bypassCache === true;

  const fileBeforeOpen = readSqliteFileIdentity(config.sqlitePath);
  const sqliteIdKey = fileBeforeOpen ? formatSqliteIdentityKey(fileBeforeOpen) : undefined;
  const sqliteKey = sessionCacheKey('sqlite', config.sqlitePath, nativeId);
  const cachedSqlite = getCachedSessionEntry(sqliteKey, sqliteIdKey, bypassCache, proseOnly);
  if (cachedSqlite) {
    return { data: cachedSqlite.data, cachedEntry: cachedSqlite };
  }

  let ownedBySqlite = false;
  let usedColdArchive = false;
  let wasTruncated = false;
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
    const segments = resolveSqliteSegments(db, row.head_segment_id);
    const {
      events,
      truncated,
      usedColdArchive: coldUsed,
    } = readSqliteEventsForSession(
      db,
      config.coldArchiveDir,
      header.id,
      row.head_segment_id,
      segments,
      { proseOnly },
    );
    usedColdArchive = coldUsed;
    wasTruncated = truncated;
    const scanned = summarizeStoredEvents(events);
    if (!scanned.hasConversationActivity && !truncated) return undefined;
    let { lastEventTime, recencyAtMs, lastTurn } = scanned;
    let maxPersistedTurnNumber = lastTurn.turnNumber;
    if (truncated || proseOnly) {
      for (const seg of segments) {
        const agg = queryRows(
          db,
          'SELECT MAX(time) AS last_time FROM events WHERE segment_id = ? AND seq < ?',
          [seg.segmentId, seg.endSeq],
        )[0];
        if (
          typeof agg?.last_time === 'number' &&
          (lastEventTime === undefined || agg.last_time > lastEventTime)
        ) {
          lastEventTime = agg.last_time;
        }
      }
    }
    if (truncated) {
      const tailRecency = querySqliteRecencyAtMs(db, segments);
      if (
        tailRecency.recencyAtMs !== undefined &&
        (recencyAtMs === undefined || tailRecency.recencyAtMs > recencyAtMs)
      ) {
        recencyAtMs = tailRecency.recencyAtMs;
      }
      const tail = querySqliteLastTurnFact({
        db,
        sqlitePath: config.sqlitePath,
        sessionId: header.id,
        segments,
        coldCodec: EVENT_CODEC_COLD,
        decodeRow: decodeSqliteEventRow,
        fileIdentityBeforeOpen: fileBeforeOpen,
      });
      if (!tail.needsCold && tail.lastTurn.seq !== undefined) lastTurn = tail.lastTurn;
      const totalTurnStarts = countSqliteTurnStarts(db, segments);
      maxPersistedTurnNumber = Math.max(
        maxPersistedTurnNumber ?? 0,
        lastTurn.turnNumber ?? 0,
        totalTurnStarts,
      );
      if (!scanned.hasConversationActivity && lastTurn.seq === undefined && totalTurnStarts === 0) {
        if (!hasSqliteMessageEvent(db, segments)) return undefined;
      }
    }
    return {
      meta: {
        id: header.id,
        header,
        backend: 'sqlite' as const,
        eventCount: events.length,
        lastEventTime,
        ...(recencyAtMs !== undefined && { recencyAtMs }),
        title: scanned.title,
        activity: lastTurn.activity,
        lastTurn,
        ...(maxPersistedTurnNumber !== undefined && { maxPersistedTurnNumber }),
        hasConversationActivity: true,
        revision: `sqlite:${events.length}:${lastEventTime ?? header.createdAt}`,
      },
      events,
    };
  });

  if (sqliteOutcome.state === 'error') {
    throw sqliteOutcome.error;
  }
  if (sqliteOutcome.state === 'ok' && sqliteOutcome.value) {
    let cachedEntry: { transcript?: DshTranscriptSnapshot } | undefined;
    if (!proseOnly && !bypassCache && !usedColdArchive) {
      const fileAfterOpen = readSqliteFileIdentity(config.sqlitePath);
      const afterKey = fileAfterOpen ? formatSqliteIdentityKey(fileAfterOpen) : undefined;
      cachedEntry = setCachedSessionEntry(
        sqliteKey,
        sqliteIdKey,
        afterKey,
        sqliteOutcome.value,
        wasTruncated,
      );
    }
    return { data: sqliteOutcome.value, cachedEntry };
  }
  // If SQLite owns this session_id (e.g. origin === 'subagent'), refuse legacy JSONL resurrection.
  if (ownedBySqlite) return undefined;

  for (const file of scanJsonlFiles(config.sessionsRoot)) {
    const idBefore = readFileStatIdentity(file.filePath);
    const idBeforeKey = idBefore ? formatFileIdentityKey(idBefore) : undefined;
    const cachedMeta = getCachedJsonlMeta(file.filePath, idBefore);
    if (cachedMeta && cachedMeta.sessionId !== undefined && cachedMeta.sessionId !== nativeId) {
      continue;
    }
    const jsonlKey = sessionCacheKey('jsonl', file.filePath, nativeId);
    const cachedJsonl = getCachedSessionEntry(jsonlKey, idBeforeKey, bypassCache, proseOnly);
    if (cachedJsonl) {
      return { data: cachedJsonl.data, cachedEntry: cachedJsonl };
    }
    const text = readJsonlFile(file.filePath, file.compressed);
    if (!text) continue;
    const parsed = parseJsonlEvents(text);
    const parsedMeta: DshStoredSessionMeta | undefined =
      parsed.header && isListableHeader(parsed.header) && parsed.hasConversationActivity
        ? {
            id: parsed.header.id,
            header: parsed.header,
            backend: 'jsonl',
            eventCount: parsed.events.length,
            lastEventTime: parsed.lastEventTime,
            ...(parsed.recencyAtMs !== undefined && { recencyAtMs: parsed.recencyAtMs }),
            title: parsed.title,
            activity: parsed.activity,
            lastTurn: parsed.lastTurn,
            hasConversationActivity: parsed.hasConversationActivity,
            filePath: file.filePath,
            revision: `jsonl:${file.size}:${Math.trunc(file.mtimeMs)}:${parsed.events.length}`,
          }
        : undefined;
    if (!bypassCache) {
      setCachedJsonlMeta(file.filePath, idBefore, {
        sessionId: parsed.header?.id,
        meta: parsedMeta,
      });
    }
    if (!parsedMeta || parsedMeta.id !== nativeId) continue;
    const data: DshStoredSessionData = { meta: parsedMeta, events: parsed.events };
    let cachedEntry: { transcript?: DshTranscriptSnapshot } | undefined;
    if (!proseOnly && !bypassCache) {
      const idAfter = readFileStatIdentity(file.filePath);
      const idAfterKey = idAfter ? formatFileIdentityKey(idAfter) : undefined;
      cachedEntry = setCachedSessionEntry(
        jsonlKey,
        idBeforeKey,
        idAfterKey,
        data,
        parsed.truncated,
      );
    }
    return { data, cachedEntry };
  }
  return undefined;
}

export function readStoredSession(
  config: DshConfig,
  nativeId: string,
  options?: DshStorageReadOptions,
): DshStoredSessionData | undefined {
  return readStoredSessionInternal(config, nativeId, options)?.data;
}

export function readStoredTranscript(
  config: DshConfig,
  nativeId: string,
  options?: DshStorageReadOptions,
): DshTranscriptSnapshot | undefined {
  const result = readStoredSessionInternal(config, nativeId, options);
  if (!result) return undefined;
  const proseOnly = options?.proseOnly === true;
  if (!proseOnly && result.cachedEntry?.transcript) {
    return result.cachedEntry.transcript;
  }
  const snapshot = buildDshTranscript(result.data, { proseOnly });
  if (!proseOnly && result.cachedEntry) {
    result.cachedEntry.transcript = snapshot;
  }
  return snapshot;
}

export function fingerprintStoredSessions(config: DshConfig): Map<string, string> {
  const result = new Map<string, string>();
  const issues: PierError[] = [];
  for (const meta of listStoredSessions(config, (err) => issues.push(err))) {
    result.set(meta.id, `${meta.revision}:${meta.title ?? ''}:${meta.activity?.state ?? 'idle'}`);
  }
  return result;
}

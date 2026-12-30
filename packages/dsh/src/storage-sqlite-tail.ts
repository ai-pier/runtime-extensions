import { statSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import {
  lastTurnFactFromEvent,
  type DshLastTurnFact,
  type DshStoredEvent,
} from './storage-jsonl.ts';

export type SqlRow = Record<string, SQLOutputValue>;

export interface SqliteSegmentSlice {
  readonly segmentId: number;
  readonly endSeq: number;
  readonly baseSeq: number;
  readonly segmentUuid: string;
}

/**
 * Segment path lookup without SQL `ORDER BY` so SQLite uses primary key lookups
 * with zero `USE TEMP B-TREE FOR ORDER BY`; segments are sorted in JS memory.
 */
export const SQLITE_SEGMENTS_SQL = `SELECT m.member_id AS segment_id, m.end_seq AS end_seq, s.base_seq AS base_seq, s.segment_uuid AS segment_uuid
FROM segment_paths m
JOIN segments s ON s.segment_id = m.member_id
WHERE m.segment_id = ?`;

/**
 * Per-segment reverse-index scan SQL for finding the latest turn event without
 * a cross-segment JOIN or `USE TEMP B-TREE FOR ORDER BY`.
 *
 * Note on external read-only DB boundary: upstream DSH SQLite has `UNIQUE(segment_id, seq)`
 * without a `(segment_id, type, seq)` index, so the very first cold read of a session with
 * a long non-turn tail must reverse-scan back to the latest turn event. Subsequent reads and
 * incremental non-turn appends hit the bounded LRU tail cache in O(1)/O(delta).
 */
export const SQLITE_LAST_TURN_SEGMENT_SQL = `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
FROM events
WHERE segment_id = ? AND seq < ? AND type IN ('turn/start', 'turn/end')
ORDER BY seq DESC
LIMIT 1`;

/** Incremental reverse scan bounded to `(prevMaxSeq, endSeq)` for newly appended tail rows. */
export const SQLITE_LAST_TURN_INCREMENTAL_SQL = `SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data
FROM events
WHERE segment_id = ? AND seq > ? AND seq < ? AND type IN ('turn/start', 'turn/end')
ORDER BY seq DESC
LIMIT 1`;

export interface SqliteFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly walSig: string;
}

interface CachedTailEntry {
  readonly file: SqliteFileIdentity;
  readonly headSegmentId: number;
  readonly headSegmentUuid: string;
  readonly segmentCount: number;
  readonly maxSeq: number;
  readonly lastTurn: DshLastTurnFact;
  readonly needsCold: boolean;
}

export function readSqliteFileIdentity(sqlitePath: string): SqliteFileIdentity | undefined {
  let mainStat;
  try {
    mainStat = statSync(sqlitePath, { bigint: true });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT' || code === 'EACCES') return undefined;
    throw error;
  }
  let walSig = 'none';
  try {
    const walStat = statSync(`${sqlitePath}-wal`, { bigint: true });
    walSig = `${walStat.dev}:${walStat.ino}:${walStat.size}:${walStat.mtimeNs}`;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT' && code !== 'EACCES') throw error;
  }
  return {
    dev: mainStat.dev,
    ino: mainStat.ino,
    size: mainStat.size,
    mtimeNs: mainStat.mtimeNs,
    ctimeNs: mainStat.ctimeNs,
    walSig,
  };
}

function isSameFileVersion(a: SqliteFileIdentity, b: SqliteFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.walSig === b.walSig
  );
}

const MAX_TAIL_CACHE_ENTRIES = 256;
const tailCache = new Map<string, CachedTailEntry>();

function getCachedTail(key: string): CachedTailEntry | undefined {
  const hit = tailCache.get(key);
  if (!hit) return undefined;
  tailCache.delete(key);
  tailCache.set(key, hit);
  return hit;
}

function setCachedTail(key: string, entry: CachedTailEntry): void {
  tailCache.delete(key);
  tailCache.set(key, entry);
  if (tailCache.size > MAX_TAIL_CACHE_ENTRIES) {
    const oldest = tailCache.keys().next().value;
    if (oldest !== undefined) tailCache.delete(oldest);
  }
}

export function clearSqliteTailCacheForTests(): void {
  tailCache.clear();
}

export function queryRows(
  db: DatabaseSync,
  sql: string,
  params: readonly SQLInputValue[] = [],
): SqlRow[] {
  return db.prepare(sql).all(...params) as SqlRow[];
}

export function resolveSqliteSegments(
  db: DatabaseSync,
  headSegmentId: number,
): SqliteSegmentSlice[] {
  const hasSegmentPaths =
    queryRows(
      db,
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'segment_paths'",
    ).length > 0;
  const segments: SqliteSegmentSlice[] = [];
  if (hasSegmentPaths) {
    const rows = queryRows(db, SQLITE_SEGMENTS_SQL, [headSegmentId]);
    for (const row of rows) {
      if (typeof row.segment_id === 'number' && typeof row.end_seq === 'number') {
        segments.push({
          segmentId: row.segment_id,
          endSeq: row.end_seq,
          baseSeq: typeof row.base_seq === 'number' ? row.base_seq : 0,
          segmentUuid: typeof row.segment_uuid === 'string' ? row.segment_uuid : '',
        });
      }
    }
    segments.sort((a, b) => a.baseSeq - b.baseSeq || a.segmentId - b.segmentId);
  }
  if (segments.length === 0) {
    const hasSegments =
      queryRows(db, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'segments'")
        .length > 0;
    const segRow = hasSegments
      ? queryRows(db, 'SELECT segment_uuid, base_seq FROM segments WHERE segment_id = ?', [
          headSegmentId,
        ])[0]
      : undefined;
    segments.push({
      segmentId: headSegmentId,
      endSeq: Number.MAX_SAFE_INTEGER,
      baseSeq: typeof segRow?.base_seq === 'number' ? segRow.base_seq : 0,
      segmentUuid: typeof segRow?.segment_uuid === 'string' ? segRow.segment_uuid : '',
    });
  }
  return segments;
}

export function querySqliteLastTurnFact(params: {
  db: DatabaseSync;
  sqlitePath: string;
  sessionId: string;
  segments: readonly SqliteSegmentSlice[];
  coldCodec: number;
  decodeRow: (row: SqlRow) => DshStoredEvent | undefined;
  /** File identity captured BEFORE opening `db` to prevent TOCTOU cache poisoning on atomic DB replace. */
  fileIdentityBeforeOpen?: SqliteFileIdentity;
}): { lastTurn: DshLastTurnFact; needsCold: boolean; scannedIncrementalOnly?: boolean } {
  const { db, sqlitePath, sessionId, segments, coldCodec, decodeRow } = params;
  const head = segments.at(-1);
  if (!head) return { lastTurn: { activity: { state: 'idle' } }, needsCold: false };

  const fileBefore = params.fileIdentityBeforeOpen ?? readSqliteFileIdentity(sqlitePath);
  const headMaxRow = queryRows(
    db,
    'SELECT MAX(seq) AS max_seq FROM events WHERE segment_id = ? AND seq < ?',
    [head.segmentId, head.endSeq],
  )[0];
  const headMaxSeq = typeof headMaxRow?.max_seq === 'number' ? headMaxRow.max_seq : -1;

  const cacheKey = `${sqlitePath}\0${sessionId}`;
  const cached = fileBefore ? getCachedTail(cacheKey) : undefined;
  const sameInodeAndHead =
    fileBefore !== undefined &&
    cached !== undefined &&
    cached.file.dev === fileBefore.dev &&
    cached.file.ino === fileBefore.ino &&
    cached.headSegmentId === head.segmentId &&
    cached.headSegmentUuid === head.segmentUuid &&
    cached.segmentCount === segments.length;

  const save = (lastTurn: DshLastTurnFact, needsCold: boolean) => {
    const fileAfter = readSqliteFileIdentity(sqlitePath);
    if (!fileBefore || !fileAfter || !isSameFileVersion(fileBefore, fileAfter)) {
      tailCache.delete(cacheKey);
      return;
    }
    setCachedTail(cacheKey, {
      file: fileBefore,
      headSegmentId: head.segmentId,
      headSegmentUuid: head.segmentUuid,
      segmentCount: segments.length,
      maxSeq: headMaxSeq,
      lastTurn,
      needsCold,
    });
  };

  if (
    sameInodeAndHead &&
    headMaxSeq === cached.maxSeq &&
    isSameFileVersion(cached.file, fileBefore)
  ) {
    return {
      lastTurn: cached.lastTurn,
      needsCold: cached.needsCold,
      scannedIncrementalOnly: true,
    };
  }

  if (sameInodeAndHead && headMaxSeq > cached.maxSeq && !cached.needsCold) {
    const deltaRow = queryRows(db, SQLITE_LAST_TURN_INCREMENTAL_SQL, [
      head.segmentId,
      cached.maxSeq,
      head.endSeq,
    ])[0];
    if (!deltaRow) {
      const coldDelta = queryRows(
        db,
        'SELECT 1 AS ok FROM events WHERE segment_id = ? AND seq > ? AND seq < ? AND codec = ? LIMIT 1',
        [head.segmentId, cached.maxSeq, head.endSeq, coldCodec],
      )[0];
      if (!coldDelta) {
        save(cached.lastTurn, false);
        return { lastTurn: cached.lastTurn, needsCold: false, scannedIncrementalOnly: true };
      }
    } else if (deltaRow.codec !== coldCodec) {
      const updated = lastTurnFactFromEvent(decodeRow(deltaRow));
      save(updated, false);
      return { lastTurn: updated, needsCold: false, scannedIncrementalOnly: true };
    }
  }

  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const row = queryRows(db, SQLITE_LAST_TURN_SEGMENT_SQL, [seg.segmentId, seg.endSeq])[0];
    if (!row) {
      const coldMarker = queryRows(
        db,
        'SELECT 1 AS ok FROM events WHERE segment_id = ? AND seq < ? AND codec = ? LIMIT 1',
        [seg.segmentId, seg.endSeq, coldCodec],
      )[0];
      if (coldMarker) {
        const result = { lastTurn: { activity: { state: 'idle' as const } }, needsCold: true };
        save(result.lastTurn, true);
        return result;
      }
      continue;
    }
    if (row.codec === coldCodec) {
      const result = { lastTurn: { activity: { state: 'idle' as const } }, needsCold: true };
      save(result.lastTurn, true);
      return result;
    }
    const lastTurn = lastTurnFactFromEvent(decodeRow(row));
    save(lastTurn, false);
    return { lastTurn, needsCold: false };
  }

  const emptyResult = { lastTurn: { activity: { state: 'idle' as const } }, needsCold: false };
  save(emptyResult.lastTurn, false);
  return emptyResult;
}

export function countSqliteTurnStarts(
  db: DatabaseSync,
  segments: readonly SqliteSegmentSlice[],
): number {
  let total = 0;
  for (const seg of segments) {
    const row = queryRows(
      db,
      "SELECT COUNT(*) AS cnt FROM events WHERE segment_id = ? AND seq < ? AND type = 'turn/start'",
      [seg.segmentId, seg.endSeq],
    )[0];
    if (typeof row?.cnt === 'number') total += row.cnt;
  }
  return total;
}

export function hasSqliteMessageEvent(
  db: DatabaseSync,
  segments: readonly SqliteSegmentSlice[],
): boolean {
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const row = queryRows(
      db,
      "SELECT 1 AS ok FROM events WHERE segment_id = ? AND seq < ? AND type IN ('user/message', 'assistant/message') LIMIT 1",
      [seg.segmentId, seg.endSeq],
    )[0];
    if (row) return true;
  }
  return false;
}

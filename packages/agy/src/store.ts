import { realpath } from 'node:fs/promises';
import { statSync, type BigIntStats } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { LRUCache } from 'lru-cache';
import { PierError, type ActivityWaitItem, type NativeSession } from '@ai-pier/core';
import {
  decodeBase64Image,
  normalizeTimestamp,
  type TranscriptSnapshot,
} from '@ai-pier/adapter-acp/core';
import {
  getAnnotationCacheStats,
  invalidateAnnotationCache,
  readCachedAnnotationTitle,
  readCachedAnnotationTitles,
} from './annotation-cache.ts';
import { readRegularFile } from './local-file.ts';

export { alignActiveTurnRanges } from './progress.ts';
export {
  applyToolBodyMode,
  assignTurnInputSourceMessageId,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  isUpdateStepsName,
  mergeSnapshots,
  normalizePlanStatus,
  normalizeTimestamp,
  observeSnapshot,
  paginateSnapshot,
  parsePlanSteps,
  resolveStoredToolBody,
  slicePrefixSnapshot,
  type PlanStep,
  type PlanStepStatus,
  type StoredImage,
  type StoredToolBody,
  type TranscriptSnapshot,
  type TurnRange,
} from '@ai-pier/adapter-acp/core';

export interface StoredSession extends NativeSession {
  nativeStatus?: string;
  notFullyIdle?: boolean;
}

const maxImageBytes = 24 * 1024 * 1024;
export {
  buildSnapshotFromRows,
  extractUserInput,
  formatPromptWithImagePaths,
  pierAttachmentHeader,
} from './transcript.ts';
export {
  getAgyTranscriptCacheStats,
  peekCachedTranscriptSnapshot,
  readTranscriptSnapshot,
} from './transcript-reader.ts';
export {
  buildAgyProseDetail,
  readAgyProseTranscript,
  type InternalDetailReadOptions,
  type ProseTranscriptResult,
} from './transcript-prose-reader.ts';
export function parseWorkspaceCwd(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (raw === '' || raw === '[]') return '';
  if (!raw.trim()) return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return '';
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      if (item.startsWith('file://')) {
        try {
          return fileURLToPath(item);
        } catch {
          continue;
        }
      }
      if (isAbsolute(item)) return item;
    }
  } catch {
    if (raw.startsWith('file://')) {
      try {
        return fileURLToPath(raw);
      } catch {
        return '';
      }
    }
  }
  return '';
}

export { getAnnotationCacheStats, invalidateAnnotationCache };

async function readAnnotationTitle(
  profile: string,
  nativeId: string,
  directorySynced = false,
): Promise<string | undefined> {
  return readCachedAnnotationTitle(profile, nativeId, { directorySynced });
}

/** Annotation reads are small but there can be hundreds of sessions; cap concurrent opens to avoid EMFILE. */
const ANNOTATION_READ_CONCURRENCY = 16;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await fn(items[index], index);
      }
    }),
  );
  return results;
}

interface ChildIndexBucket {
  active: ActiveChildSummary[];
  inactiveIds: Set<string>;
}

interface ChildSummaryIndex {
  dataVersion: number;
  appDataDir: string;
  allActive: ActiveChildSummary[];
  byParent: Map<string, ChildIndexBucket>;
}

interface StoredSessionBase {
  nativeId: string;
  fallbackTitle: string;
  cwd: string;
  updatedAt: string;
  nativeStatus?: string;
  notFullyIdle: boolean;
}

interface StoredSessionIndex {
  dataVersion: number;
  appDataDir: string;
  rows: StoredSessionBase[];
  ids: string[];
}

interface SummaryDbEntry {
  db: DatabaseSync;
  dataVersionStmt: StatementSync;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
  columnsVersion?: number;
  columns?: Set<string>;
  childIndex?: ChildSummaryIndex;
  sessionIndex?: StoredSessionIndex;
}

/**
 * The App's `conversation_summaries.db` is queried on every trailing scan by
 * several readers. Reuse one read-only handle per resolved path and validate
 * cached schema/child indexes via SQLite `PRAGMA data_version` so any commit
 * from another connection (DELETE or WAL mode) invalidates immediately while
 * unchanged reads avoid repeated `PRAGMA table_info` and full-table scans.
 */
const SUMMARY_DB_CACHE_MAX = 16;
const summaryDbs = new LRUCache<string, SummaryDbEntry>({
  max: SUMMARY_DB_CACHE_MAX,
  dispose: (entry) => {
    try {
      entry.db.close();
    } catch {
      // The handle may already be invalid after replacement; eviction is still complete.
    }
  },
});

function evictSummaryDb(dbPath: string): void {
  summaryDbs.delete(dbPath);
}

export function closeSummaryDatabases(dbPath?: string): void {
  if (dbPath) {
    evictSummaryDb(dbPath);
    return;
  }
  summaryDbs.clear();
}

function openSummaryDb(dbPath: string): SummaryDbEntry | undefined {
  let info: BigIntStats;
  try {
    info = statSync(dbPath, { bigint: true });
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  const cached = summaryDbs.get(dbPath);
  if (
    cached &&
    cached.dev === info.dev &&
    cached.ino === info.ino &&
    cached.size === info.size &&
    cached.mtimeNs === info.mtimeNs
  ) {
    return cached;
  }
  evictSummaryDb(dbPath);
  let db: DatabaseSync;
  let dataVersionStmt: StatementSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    dataVersionStmt = db.prepare('PRAGMA data_version');
  } catch {
    return undefined;
  }
  const entry: SummaryDbEntry = {
    db,
    dataVersionStmt,
    dev: info.dev,
    ino: info.ino,
    mtimeNs: info.mtimeNs,
    size: info.size,
  };
  summaryDbs.set(dbPath, entry);
  return entry;
}

/**
 * Run a read against the pooled summary DB. On a stale-handle failure (file
 * replaced, WAL reset, schema change) evict and reopen once before giving up;
 * callers preserve the historical "unavailable → transcript authority" fallback.
 */
function withSummaryDb<T>(dbPath: string, run: (entry: SummaryDbEntry) => T): T | undefined {
  const entry = openSummaryDb(dbPath);
  if (!entry) return undefined;
  try {
    return run(entry);
  } catch {
    evictSummaryDb(dbPath);
    const reopened = openSummaryDb(dbPath);
    if (!reopened) return undefined;
    try {
      return run(reopened);
    } catch {
      return undefined;
    }
  }
}

function readDataVersion(entry: SummaryDbEntry): number {
  const row = entry.dataVersionStmt.get() as { data_version?: number } | undefined;
  return typeof row?.data_version === 'number' ? row.data_version : -1;
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  not_fully_idle: number;
}

interface ChildSummaryRow {
  conversation_id: string;
  parent_conversation_id: string;
  title: string;
  agent_name?: string;
  status: string;
  not_fully_idle: number;
  killed?: number;
  last_modified_time: string;
}

export interface ActiveChildSummary {
  parentId: string;
  id: string;
  role?: string;
  title?: string;
  status: string;
  notFullyIdle: boolean;
  updatedAt?: string;
}

/**
 * Authoritative child state for one parent. When `dbAvailable` is true the
 * summary DB is the single source of truth for whether a subagent is running:
 * transcript receipts may only enrich active rows, never revive inactive ones.
 * `inactiveIds` covers killed rows and terminal/idle rows with no outstanding
 * `not_fully_idle` flag.
 */
export interface ChildSummaryState {
  dbAvailable: boolean;
  active: ActiveChildSummary[];
  inactiveIds: Set<string>;
}

function summaryColumns(entry: SummaryDbEntry, dataVersion?: number): Set<string> {
  const version = dataVersion ?? readDataVersion(entry);
  if (entry.columns && entry.columnsVersion === version && version >= 0) {
    return entry.columns;
  }
  const columns = entry.db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{
    name?: string;
  }>;
  const set = new Set(columns.map((col) => col.name ?? ''));
  entry.columns = set;
  entry.columnsVersion = version;
  return set;
}

function hasAppDataDirColumn(entry: SummaryDbEntry): boolean {
  return summaryColumns(entry).has('app_data_dir');
}

/** Project live child rows (subagents) from the App's summary database. */
export function childWaitItems(children: readonly ActiveChildSummary[]): ActivityWaitItem[] {
  return children.map((child) => ({
    kind: 'subagent' as const,
    id: child.id,
    label: child.role || child.title || undefined,
    since: child.updatedAt,
  }));
}

function isLiveChildRow(row: ChildSummaryRow): boolean {
  if (Number(row.killed ?? 0) !== 0) return false;
  return Number(row.not_fully_idle ?? 0) === 1 || String(row.status ?? '').includes('RUNNING');
}

/**
 * Index all child summary rows for a profile keyed by `(PRAGMA data_version,
 * app_data_dir)`. Because `conversation_summaries` has no index on
 * `parent_conversation_id`, caching this single-pass index eliminates repeated
 * full-table scans on unchanged DB snapshots while staying immediately fresh
 * across every commit.
 */
function loadChildSummaryIndex(entry: SummaryDbEntry, profile: string): ChildSummaryIndex {
  const dataVersion = readDataVersion(entry);
  const appDataDir = basename(profile);
  if (
    entry.childIndex &&
    entry.childIndex.dataVersion === dataVersion &&
    dataVersion >= 0 &&
    entry.childIndex.appDataDir === appDataDir
  ) {
    return entry.childIndex;
  }
  const columns = summaryColumns(entry, dataVersion);
  const select = [
    'conversation_id',
    'parent_conversation_id',
    'title',
    'status',
    'not_fully_idle',
    'COALESCE(killed, 0) AS killed',
    'last_modified_time',
  ];
  if (columns.has('agent_name')) select.splice(3, 0, 'agent_name');
  const filters = ["(parent_conversation_id IS NOT NULL AND parent_conversation_id != '')"];
  const params: string[] = [];
  if (columns.has('app_data_dir')) {
    filters.push("(app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)");
    params.push(appDataDir);
  }
  const rows = entry.db
    .prepare(
      `SELECT ${select.join(', ')}
       FROM conversation_summaries
       WHERE ${filters.join(' AND ')}
       ORDER BY last_modified_time DESC`,
    )
    .all(...params) as unknown as ChildSummaryRow[];

  const allActive: ActiveChildSummary[] = [];
  const byParent = new Map<string, ChildIndexBucket>();
  for (const row of rows) {
    let bucket = byParent.get(row.parent_conversation_id);
    if (!bucket) {
      bucket = { active: [], inactiveIds: new Set() };
      byParent.set(row.parent_conversation_id, bucket);
    }
    if (isLiveChildRow(row)) {
      const summary: ActiveChildSummary = {
        parentId: row.parent_conversation_id,
        id: row.conversation_id,
        role: row.agent_name?.trim() || undefined,
        title: row.title?.trim() || undefined,
        status: row.status || '',
        notFullyIdle: Boolean(row.not_fully_idle),
        updatedAt: normalizeTimestamp(row.last_modified_time),
      };
      allActive.push(summary);
      bucket.active.push(summary);
    } else {
      bucket.inactiveIds.add(row.conversation_id);
    }
  }

  const index: ChildSummaryIndex = { dataVersion, appDataDir, allActive, byParent };
  entry.childIndex = index;
  return index;
}

/**
 * Active child conversations across all parents (or one parent). A child is
 * live when it is not killed and either the parent's `not_fully_idle` flag is
 * set or its native status still says RUNNING. Missing DB/file yields [].
 */
export async function listActiveChildSummaries(
  profile: string,
  parentId?: string,
): Promise<ActiveChildSummary[]> {
  const dbPath = join(profile, 'conversation_summaries.db');
  const index = withSummaryDb(dbPath, (entry) => loadChildSummaryIndex(entry, profile));
  if (!index) return [];
  if (parentId) return [...(index.byParent.get(parentId)?.active ?? [])];
  return [...index.allActive];
}

/**
 * Load every child row of one parent and classify it against the DB. Unlike
 * {@link listActiveChildSummaries} this also returns terminal ids so transcript
 * receipts can never resurrect a child the DB already closed. A missing DB is
 * reported as `dbAvailable: false` and leaves authority to the transcript.
 */
export async function listChildSummaryState(
  profile: string,
  parentId: string,
): Promise<ChildSummaryState> {
  const dbPath = join(profile, 'conversation_summaries.db');
  const index = withSummaryDb(dbPath, (entry) => loadChildSummaryIndex(entry, profile));
  if (!index) return { dbAvailable: false, active: [], inactiveIds: new Set() };
  const bucket = index.byParent.get(parentId);
  return {
    dbAvailable: true,
    active: bucket ? [...bucket.active] : [],
    inactiveIds: bucket ? new Set(bucket.inactiveIds) : new Set(),
  };
}

function loadStoredSessionIndex(entry: SummaryDbEntry, profile: string): StoredSessionIndex {
  const dataVersion = readDataVersion(entry);
  const appDataDir = basename(profile);
  if (
    entry.sessionIndex &&
    entry.sessionIndex.dataVersion === dataVersion &&
    dataVersion >= 0 &&
    entry.sessionIndex.appDataDir === appDataDir
  ) {
    return entry.sessionIndex;
  }
  const rawRows = hasAppDataDirColumn(entry)
    ? (entry.db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)
           ORDER BY last_modified_time DESC`,
        )
        .all(appDataDir) as unknown as SummaryRow[])
    : (entry.db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
           ORDER BY last_modified_time DESC`,
        )
        .all() as unknown as SummaryRow[]);

  const rows: StoredSessionBase[] = new Array(rawRows.length);
  const ids: string[] = new Array(rawRows.length);
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    ids[i] = row.conversation_id;
    rows[i] = {
      nativeId: row.conversation_id,
      fallbackTitle: (row.title || row.preview || '').trim(),
      cwd: parseWorkspaceCwd(row.workspace_uris),
      updatedAt: normalizeTimestamp(row.last_modified_time),
      nativeStatus: row.status || undefined,
      notFullyIdle: Boolean(row.not_fully_idle),
    };
  }
  const index: StoredSessionIndex = { dataVersion, appDataDir, rows, ids };
  entry.sessionIndex = index;
  return index;
}

export async function listStoredSessions(profile: string): Promise<StoredSession[] | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  const index = withSummaryDb(dbPath, (entry) => loadStoredSessionIndex(entry, profile));
  if (!index) return undefined;

  const titles = await readCachedAnnotationTitles(profile, index.ids, ANNOTATION_READ_CONCURRENCY);
  return index.rows.map((row, i) => ({
    nativeId: row.nativeId,
    title: (titles[i] || row.fallbackTitle).trim(),
    cwd: row.cwd,
    updatedAt: row.updatedAt,
    nativeStatus: row.nativeStatus,
    notFullyIdle: row.notFullyIdle,
  }));
}

export async function lookupStoredSession(
  profile: string,
  nativeId: string,
): Promise<StoredSession | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  const row = withSummaryDb(dbPath, (entry) => {
    if (hasAppDataDirColumn(entry)) {
      return entry.db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)`,
        )
        .get(nativeId, basename(profile)) as unknown as SummaryRow | undefined;
    }
    return entry.db
      .prepare(
        `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
         FROM conversation_summaries
         WHERE conversation_id = ?
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
           AND COALESCE(killed, 0) = 0`,
      )
      .get(nativeId) as unknown as SummaryRow | undefined;
  });

  if (!row) return undefined;
  const annotated = await readAnnotationTitle(profile, row.conversation_id);
  return {
    nativeId: row.conversation_id,
    title: (annotated || row.title || row.preview || '').trim(),
    cwd: parseWorkspaceCwd(row.workspace_uris),
    updatedAt: normalizeTimestamp(row.last_modified_time),
    nativeStatus: row.status || undefined,
    notFullyIdle: Boolean(row.not_fully_idle),
  };
}

export async function readStoredImage(
  profile: string,
  nativeId: string,
  snapshot: TranscriptSnapshot,
  key: string,
  extraAllowedRoots: readonly string[] = [],
): Promise<Uint8Array> {
  function unavailable(): never {
    throw new PierError('image_unavailable', '该原生会话的图片已不可用。', 404);
  }
  function tooLarge(): never {
    throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
  }

  const entry = snapshot.images.get(key);
  if (!entry) return unavailable();
  if (entry.base64) return decodeBase64Image(entry.base64);
  if (!entry.path) return unavailable();

  const candidateRoots = [join(profile, 'brain', nativeId), ...extraAllowedRoots];
  const allowedRoots = (
    await Promise.all(candidateRoots.map((root) => realpath(root).catch(() => undefined)))
  ).filter((root): root is string => Boolean(root));
  if (!allowedRoots.length) return unavailable();

  return readRegularFile(entry.path, maxImageBytes, unavailable, tooLarge, (canonical) =>
    allowedRoots.some((root) => {
      const rel = relative(root, canonical);
      return !!rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
    }),
  );
}

import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PierError, type ActivityWaitItem, type NativeSession } from '@ai-pier/core';
import {
  decodeBase64Image,
  normalizeTimestamp,
  type TranscriptSnapshot,
} from '@ai-pier/adapter-acp/core';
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
  readTranscriptSnapshot,
} from './transcript.ts';
export function parseWorkspaceCwd(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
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

async function readAnnotationTitle(profile: string, nativeId: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(profile, 'annotations', nativeId + '.pbtxt'), 'utf8');
    const match = /^\s*title\s*:\s*"((?:\\.|[^"\\])*)"/m.exec(raw);
    if (!match) return undefined;
    try {
      return JSON.parse('"' + match[1] + '"') as string;
    } catch {
      return match[1];
    }
  } catch {
    return undefined;
  }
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

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return new Set(columns.map((col) => col.name ?? ''));
}

function hasAppDataDirColumn(db: DatabaseSync): boolean {
  return tableColumns(db, 'conversation_summaries').has('app_data_dir');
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
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return [];
  } catch {
    return [];
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const columns = tableColumns(db, 'conversation_summaries');
    const select = [
      'conversation_id',
      'parent_conversation_id',
      'title',
      'status',
      'not_fully_idle',
      'last_modified_time',
    ];
    if (columns.has('agent_name')) select.splice(3, 0, 'agent_name');
    const filters = [
      "(parent_conversation_id IS NOT NULL AND parent_conversation_id != '')",
      'COALESCE(killed, 0) = 0',
      '(COALESCE(not_fully_idle, 0) = 1 OR status LIKE ?)',
    ];
    const params: string[] = ['%RUNNING%'];
    if (parentId) {
      filters.push('parent_conversation_id = ?');
      params.push(parentId);
    }
    if (columns.has('app_data_dir')) {
      filters.push("(app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)");
      params.push(basename(profile));
    }
    const rows = db
      .prepare(
        `SELECT ${select.join(', ')}
         FROM conversation_summaries
         WHERE ${filters.join(' AND ')}
         ORDER BY last_modified_time DESC`,
      )
      .all(...params) as unknown as ChildSummaryRow[];
    return rows.map((row) => ({
      parentId: row.parent_conversation_id,
      id: row.conversation_id,
      role: row.agent_name?.trim() || undefined,
      title: row.title?.trim() || undefined,
      status: row.status || '',
      notFullyIdle: Boolean(row.not_fully_idle),
      updatedAt: normalizeTimestamp(row.last_modified_time),
    }));
  } finally {
    db?.close();
  }
}

function isLiveChildRow(row: ChildSummaryRow): boolean {
  if (Number(row.killed ?? 0) !== 0) return false;
  return Number(row.not_fully_idle ?? 0) === 1 || String(row.status ?? '').includes('RUNNING');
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
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return { dbAvailable: false, active: [], inactiveIds: new Set() };
  } catch {
    return { dbAvailable: false, active: [], inactiveIds: new Set() };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const columns = tableColumns(db, 'conversation_summaries');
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
    const filters = [
      "(parent_conversation_id IS NOT NULL AND parent_conversation_id != '')",
      'parent_conversation_id = ?',
    ];
    const params: string[] = [parentId];
    if (columns.has('app_data_dir')) {
      filters.push("(app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)");
      params.push(basename(profile));
    }
    const rows = db
      .prepare(
        `SELECT ${select.join(', ')}
         FROM conversation_summaries
         WHERE ${filters.join(' AND ')}
         ORDER BY last_modified_time DESC`,
      )
      .all(...params) as unknown as ChildSummaryRow[];

    const active: ActiveChildSummary[] = [];
    const inactiveIds = new Set<string>();
    for (const row of rows) {
      if (isLiveChildRow(row)) {
        active.push({
          parentId: row.parent_conversation_id,
          id: row.conversation_id,
          role: row.agent_name?.trim() || undefined,
          title: row.title?.trim() || undefined,
          status: row.status || '',
          notFullyIdle: Boolean(row.not_fully_idle),
          updatedAt: normalizeTimestamp(row.last_modified_time),
        });
      } else {
        inactiveIds.add(row.conversation_id);
      }
    }
    return { dbAvailable: true, active, inactiveIds };
  } finally {
    db?.close();
  }
}

export async function listStoredSessions(profile: string): Promise<StoredSession[] | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return undefined;
  } catch {
    return undefined;
  }

  let rows: SummaryRow[];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    if (hasAppDataDirColumn(db)) {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)
           ORDER BY last_modified_time DESC`,
        )
        .all(basename(profile)) as unknown as SummaryRow[];
    } else {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
           ORDER BY last_modified_time DESC`,
        )
        .all() as unknown as SummaryRow[];
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }

  return Promise.all(
    rows.map(async (row) => {
      const annotated = await readAnnotationTitle(profile, row.conversation_id);
      return {
        nativeId: row.conversation_id,
        title: (annotated || row.title || row.preview || '').trim(),
        cwd: parseWorkspaceCwd(row.workspace_uris),
        updatedAt: normalizeTimestamp(row.last_modified_time),
        nativeStatus: row.status || undefined,
        notFullyIdle: Boolean(row.not_fully_idle),
      };
    }),
  );
}

export async function lookupStoredSession(
  profile: string,
  nativeId: string,
): Promise<StoredSession | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return undefined;
  } catch {
    return undefined;
  }

  let row: SummaryRow | undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    if (hasAppDataDirColumn(db)) {
      row = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)`,
        )
        .get(nativeId, basename(profile)) as unknown as SummaryRow | undefined;
    } else {
      row = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0`,
        )
        .get(nativeId) as unknown as SummaryRow | undefined;
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }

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

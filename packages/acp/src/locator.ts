import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError, nativeIdPattern } from '@ai-pier/core';
import { normalizeTimestamp } from './projection.ts';

export type AcpLocatorRecord = {
  source: string;
  publicNativeId: string;
  rawSessionId: string;
  cwd: string;
  additionalDirectories: string[];
  turnRequests: Record<string, string>;
  preferredMode?: string;
  title: string;
  updatedAt?: string;
};

export interface AcpLocatorRegisterMeta {
  title?: string | null;
  updatedAt?: string | null;
  /** True on `session/new` so a reused rawSessionId never inherits stale mode/turns/title from an older workspace. */
  resetSessionState?: boolean;
}

type AcpLocatorRow = {
  source: string;
  publicNativeId: string;
  rawSessionId: string;
  cwd: string;
  additionalDirectoriesJson: string;
  turnRequestsJson: string;
  preferredMode: string;
  title: string;
  updatedAt: string;
};

const EPOCH_ISO = new Date(0).toISOString();

const columns =
  'source, public_native_id AS publicNativeId, raw_session_id AS rawSessionId, cwd, additional_directories AS additionalDirectoriesJson, turn_requests AS turnRequestsJson, preferred_mode AS preferredMode, title, updated_at AS updatedAt';

function normalizeOptionalTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const iso = normalizeTimestamp(raw);
  return iso === EPOCH_ISO ? '' : iso;
}

function parseAdditionalDirs(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
  } catch {
    return [];
  }
}

function parseTurnRequests(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function toRecord(row: AcpLocatorRow | undefined): AcpLocatorRecord | undefined {
  if (!row) return undefined;
  const preferredMode = row.preferredMode.trim() || undefined;
  const updatedAt = row.updatedAt.trim() || undefined;
  return {
    source: row.source,
    publicNativeId: row.publicNativeId,
    rawSessionId: row.rawSessionId,
    cwd: row.cwd,
    additionalDirectories: parseAdditionalDirs(row.additionalDirectoriesJson),
    turnRequests: parseTurnRequests(row.turnRequestsJson),
    ...(preferredMode && { preferredMode }),
    title: row.title,
    ...(updatedAt && { updatedAt }),
  };
}

export class AcpLocatorStore {
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    const directory = join(stateDir, 'acp');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'locators.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS acp_locators (
        source TEXT NOT NULL,
        public_native_id TEXT NOT NULL,
        raw_session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        additional_directories TEXT NOT NULL DEFAULT '[]',
        turn_requests TEXT NOT NULL DEFAULT '{}',
        preferred_mode TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (source, public_native_id),
        UNIQUE (source, raw_session_id)
      );
    `);
    const tableCols = this.db.prepare('PRAGMA table_info(acp_locators)').all() as Array<{
      name?: string;
    }>;
    if (!tableCols.some((c) => c.name === 'additional_directories')) {
      this.db.exec(
        "ALTER TABLE acp_locators ADD COLUMN additional_directories TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!tableCols.some((c) => c.name === 'turn_requests')) {
      this.db.exec("ALTER TABLE acp_locators ADD COLUMN turn_requests TEXT NOT NULL DEFAULT '{}'");
    }
    if (!tableCols.some((c) => c.name === 'preferred_mode')) {
      this.db.exec("ALTER TABLE acp_locators ADD COLUMN preferred_mode TEXT NOT NULL DEFAULT ''");
    }
    if (!tableCols.some((c) => c.name === 'title')) {
      this.db.exec("ALTER TABLE acp_locators ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    }
    if (!tableCols.some((c) => c.name === 'updated_at')) {
      this.db.exec("ALTER TABLE acp_locators ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    }
  }

  register(
    source: string,
    rawSessionId: string,
    cwd: string,
    additionalDirectories?: readonly string[],
    meta?: AcpLocatorRegisterMeta,
  ): AcpLocatorRecord {
    const valid = nativeIdPattern.test(rawSessionId);
    const owner = valid && this.findByPublicId(source, rawSessionId);
    const publicNativeId =
      valid && (!owner || owner.rawSessionId === rawSessionId)
        ? rawSessionId
        : 'acp_' + createHash('sha256').update(rawSessionId).digest('hex').slice(0, 32);
    const hasExplicitDirs = additionalDirectories !== undefined;
    const dirsJson = JSON.stringify(additionalDirectories ?? []);
    const title = typeof meta?.title === 'string' ? meta.title : '';
    const updatedAt = normalizeOptionalTimestamp(meta?.updatedAt);
    const reset = meta?.resetSessionState ? 1 : 0;
    const row = this.db
      .prepare(
        `
      INSERT INTO acp_locators(source, public_native_id, raw_session_id, cwd, additional_directories, title, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, raw_session_id) DO UPDATE
      SET cwd = CASE WHEN ? = 1 OR excluded.cwd != '' THEN excluded.cwd ELSE acp_locators.cwd END,
          additional_directories = CASE WHEN ? = 1 OR ? = 1 THEN excluded.additional_directories ELSE acp_locators.additional_directories END,
          turn_requests = CASE WHEN ? = 1 THEN '{}' ELSE acp_locators.turn_requests END,
          preferred_mode = CASE WHEN ? = 1 THEN '' ELSE acp_locators.preferred_mode END,
          title = CASE WHEN ? = 1 THEN excluded.title WHEN excluded.title != '' THEN excluded.title ELSE acp_locators.title END,
          updated_at = CASE
            WHEN ? = 1 THEN excluded.updated_at
            WHEN excluded.updated_at != '' AND (acp_locators.updated_at = '' OR excluded.updated_at > acp_locators.updated_at) THEN excluded.updated_at
            ELSE acp_locators.updated_at
          END
      RETURNING ${columns}
    `,
      )
      .get(
        source,
        publicNativeId,
        rawSessionId,
        cwd,
        dirsJson,
        title,
        updatedAt,
        reset,
        reset,
        hasExplicitDirs ? 1 : 0,
        reset,
        reset,
        reset,
        reset,
      ) as AcpLocatorRow | undefined;
    return toRecord(row)!;
  }

  findByPublicId(source: string, publicNativeId: string) {
    return toRecord(
      this.db
        .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ? AND public_native_id = ?`)
        .get(source, publicNativeId) as AcpLocatorRow | undefined,
    );
  }

  findByRawId(source: string, rawSessionId: string) {
    return toRecord(
      this.db
        .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ? AND raw_session_id = ?`)
        .get(source, rawSessionId) as AcpLocatorRow | undefined,
    );
  }

  listBySource(source: string) {
    return (
      this.db
        .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ?`)
        .all(source) as AcpLocatorRow[]
    ).map((row) => toRecord(row)!);
  }

  recordTurnRequest(source: string, publicNativeId: string, turnId: string, requestId: string) {
    const record = this.findByPublicId(source, publicNativeId);
    if (!record || record.turnRequests[turnId] === requestId) return;
    const next = { ...record.turnRequests, [turnId]: requestId };
    this.db
      .prepare(
        'UPDATE acp_locators SET turn_requests = ? WHERE source = ? AND public_native_id = ?',
      )
      .run(JSON.stringify(next), source, publicNativeId);
  }

  recordPreferredMode(source: string, publicNativeId: string, mode: string) {
    const result = this.db
      .prepare(
        'UPDATE acp_locators SET preferred_mode = ? WHERE source = ? AND public_native_id = ?',
      )
      .run(mode, source, publicNativeId);
    if (Number(result.changes) < 1) {
      throw new PierError('session_not_found', '持久化 ACP 权限模式失败：会话索引不存在。', 404);
    }
  }

  updateMetadata(
    source: string,
    publicNativeId: string,
    meta: { title?: string; updatedAt?: string },
  ) {
    const title = typeof meta.title === 'string' ? meta.title : '';
    const updatedAt = normalizeOptionalTimestamp(meta.updatedAt);
    if (!title && !updatedAt) return;
    this.db
      .prepare(
        `
      UPDATE acp_locators
      SET title = CASE WHEN ? != '' THEN ? ELSE title END,
          updated_at = CASE WHEN ? != '' AND (updated_at = '' OR ? > updated_at) THEN ? ELSE updated_at END
      WHERE source = ? AND public_native_id = ?
    `,
      )
      .run(title, title, updatedAt, updatedAt, updatedAt, source, publicNativeId);
  }

  remove(source: string, publicNativeId: string) {
    this.db
      .prepare('DELETE FROM acp_locators WHERE source = ? AND public_native_id = ?')
      .run(source, publicNativeId);
  }

  close() {
    this.db.close();
  }
}

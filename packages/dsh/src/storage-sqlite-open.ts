import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { PierError } from '@ai-pier/core';
import { verifyRegularFile } from './storage-jsonl.ts';

type SqlRow = Record<string, SQLOutputValue>;

function queryTableNames(db: DatabaseSync): Set<string> {
  const tables = new Set<string>();
  for (const row of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as SqlRow[]) {
    if (typeof row.name === 'string') tables.add(row.name);
  }
  return tables;
}

function buildImmutableReadonlyUri(filePath: string): string {
  const url = pathToFileURL(filePath);
  url.searchParams.set('mode', 'ro');
  url.searchParams.set('immutable', '1');
  return url.href;
}

function copyWalSnapshotToTemp(
  sqlitePath: string,
  walPath: string,
): {
  tempDir: string;
  snapshotPath: string;
} {
  const tempDir = mkdtempSync(join(tmpdir(), 'pier-dsh-ro-'));
  const dbName = basename(sqlitePath);
  const snapshotPath = join(tempDir, dbName);
  try {
    copyFileSync(sqlitePath, snapshotPath);
    if (existsSync(walPath)) {
      const walInfo = lstatSync(walPath);
      if (!walInfo.isSymbolicLink() && walInfo.isFile()) {
        copyFileSync(walPath, `${snapshotPath}-wal`);
      }
    }
    return { tempDir, snapshotPath };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export type SqliteSnapshotOutcome<T> =
  | { readonly state: 'absent' }
  | { readonly state: 'ok'; readonly value: T }
  | { readonly state: 'error'; readonly error: PierError };

/**
 * Open DSH's SQLite database with strict zero-write guarantees inside `$DSH_HOME`:
 * - When no `-wal` sidecar exists, opens via read-only immutable URI so SQLite never creates `-wal`/`-shm`.
 * - When an active `-wal` sidecar exists, snapshots the database and WAL into an isolated temporary
 *   directory and opens the copy read-only, avoiding both `$DSH_HOME` writes and writer lock contention.
 */
export function readZeroWriteSqlite<T>(
  sqlitePath: string,
  read: (db: DatabaseSync) => T,
): SqliteSnapshotOutcome<T> {
  if (!existsSync(sqlitePath)) return { state: 'absent' };

  let db: DatabaseSync | undefined;
  let tempDir: string | undefined;
  try {
    const before = verifyRegularFile(sqlitePath);
    const walPath = `${sqlitePath}-wal`;
    const hasWal = existsSync(walPath);

    if (hasWal) {
      const snapshot = copyWalSnapshotToTemp(sqlitePath, walPath);
      tempDir = snapshot.tempDir;
      db = new DatabaseSync(snapshot.snapshotPath, { readOnly: true, timeout: 250 });
    } else {
      db = new DatabaseSync(buildImmutableReadonlyUri(sqlitePath), { readOnly: true });
      const opened = verifyRegularFile(sqlitePath);
      if (before.dev !== opened.dev || before.ino !== opened.ino) {
        throw new PierError('database_unsafe', 'DSH SQLite file changed while opening.', 409);
      }
    }

    const tables = queryTableNames(db);
    if (!tables.has('sessions') || !tables.has('segments') || !tables.has('events')) {
      throw new PierError(
        'storage_corrupt',
        'DeepSeek Harness SQLite 存储缺少必需的数据表（sessions/segments/events）。',
        503,
      );
    }
    const value = read(db);
    return { state: 'ok', value };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return { state: 'absent' };
    if (error instanceof PierError) return { state: 'error', error };
    return {
      state: 'error',
      error: new PierError(
        'storage_unreadable',
        `无法只读打开 DeepSeek Harness SQLite 存储：${error instanceof Error ? error.message : String(error)}`,
        503,
      ),
    };
  } finally {
    db?.close();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

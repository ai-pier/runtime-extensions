import { lstatSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { checkSchema, type Schema } from './schema.ts';

export const readBudgets = {
  sessions: 5_000,
  messages: 10_000,
  parts: 50_000,
  entries: 5_000,
  todos: 5_000,
  bytes: 64 * 1024 * 1024,
  milliseconds: 2_000,
} as const;
type Row = Record<string, SQLOutputValue>;

export class ReadBudget {
  private bytes = 0;
  private started = Date.now();
  add(bytes = 0): void {
    this.bytes += bytes;
    if (this.bytes > readBudgets.bytes || Date.now() - this.started > readBudgets.milliseconds) {
      throw new PierError(
        'read_budget_exceeded',
        'ZCode read exceeded the bounded snapshot budget',
        413,
      );
    }
  }
  rows(db: DatabaseSync, sql: string, params: SQLInputValue[], limit: number): Row[] {
    this.add();
    const rows: Row[] = [];
    for (const row of db.prepare(sql).iterate(...params)) {
      if (rows.length >= limit)
        throw new PierError('read_budget_exceeded', 'ZCode row budget exceeded', 413);
      this.add(
        Object.values(row).reduce<number>(
          (sum, value) => sum + (typeof value === 'string' ? Buffer.byteLength(value) : 16),
          0,
        ),
      );
      rows.push(row);
    }
    return rows;
  }
}

function fileInfo(path: string) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new PierError(
      'database_unsafe',
      'ZCode database must be a regular file, not a symbolic link',
      422,
    );
  }
  return info;
}

/** Always closes the connection; BEGIN is a short read snapshot, never a write transaction. */
export function readSnapshot<T>(
  path: string,
  read: (db: DatabaseSync, schema: Schema, budget: ReadBudget) => T,
): T {
  let db: DatabaseSync | undefined;
  try {
    const before = fileInfo(path);
    db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
    const opened = fileInfo(path);
    if (before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new PierError('database_unsafe', 'ZCode database changed identity while opening', 409);
    }
    db.exec('BEGIN');
    const schema = checkSchema(db);
    const result = read(db, schema, new ReadBudget());
    const after = fileInfo(path);
    if (before.dev !== after.dev || before.ino !== after.ino) {
      throw new PierError(
        'database_unsafe',
        'ZCode database changed identity during snapshot',
        409,
      );
    }
    return result;
  } catch (error) {
    if (error instanceof PierError) throw error;
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT')
      throw new PierError('database_missing', 'ZCode database does not exist', 404);
    const sqliteCode =
      error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
        ? error.errcode & 0xff
        : undefined;
    if (
      code === 'ERR_SQLITE_CORRUPT' ||
      (code === 'ERR_SQLITE_ERROR' && (sqliteCode === 1 || sqliteCode === 11 || sqliteCode === 26))
    ) {
      throw new PierError(
        'schema_unsupported',
        `Cannot read ZCode schema: ${error instanceof Error ? error.message : String(error)}`,
        422,
      );
    }
    throw new PierError(
      'database_unavailable',
      `Cannot read ZCode database: ${error instanceof Error ? error.message : String(error)}`,
      503,
    );
  } finally {
    db?.close();
  }
}

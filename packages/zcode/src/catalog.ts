import type { DatabaseSync } from 'node:sqlite';
import {
  PierError,
  type DetailReadOptions,
  type HistoryRequest,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type ToolBodyRef,
} from '@ai-pier/core';
import { readSnapshot, ReadBudget, readBudgets } from './database.ts';
import { decode, notDeleted, partRow, sessionRow, type Schema } from './schema.ts';
import { readHistorySnapshot, windowHistory } from './history.ts';
import { digest, parseToolBody, revision } from './parts.ts';

export interface ZCodeStoredSession extends NativeSession {
  parentId?: string;
  createdAt: string;
  schemaVersion: Schema['version'];
}
function projectSession(input: unknown, schema: Schema): ZCodeStoredSession {
  const row = decode(sessionRow, input, 'session row');
  return {
    nativeId: row.id,
    title: row.title,
    cwd: row.directory,
    createdAt: new Date(row.time_created).toISOString(),
    updatedAt: new Date(row.time_updated).toISOString(),
    ...(row.parent_id && { parentId: row.parent_id }),
    schemaVersion: schema.version,
  };
}
const columns =
  'id, parent_id, directory, title, version, time_created, time_updated, time_archived';
function sessionInSnapshot(db: DatabaseSync, schema: Schema, nativeId: string): ZCodeStoredSession {
  const row = db
    .prepare(
      `SELECT ${columns} FROM session WHERE id = ? AND time_archived IS NULL${notDeleted(schema, 'session')}`,
    )
    .get(nativeId);
  if (!row)
    throw new PierError('session_not_found', 'ZCode session is missing, archived or deleted', 404);
  return projectSession(row, schema);
}
function missing<T>(read: () => T, empty: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PierError && error.code === 'database_missing') return empty();
    throw error;
  }
}

export function createZCodeStore(dbPath: string) {
  return {
    list(): ZCodeStoredSession[] {
      return missing(
        () =>
          readSnapshot(dbPath, (db, schema, budget) =>
            budget
              .rows(
                db,
                `SELECT ${columns} FROM session WHERE time_archived IS NULL AND (parent_id IS NULL OR parent_id = '')${notDeleted(schema, 'session')} ORDER BY time_updated DESC, id LIMIT ?`,
                [readBudgets.sessions + 1],
                readBudgets.sessions,
              )
              .map((row) => projectSession(row, schema)),
          ),
        () => [],
      );
    },
    lookup(nativeId: string): ZCodeStoredSession {
      return missing(
        () => readSnapshot(dbPath, (db, schema) => sessionInSnapshot(db, schema, nativeId)),
        () => {
          throw new PierError('session_not_found', 'ZCode database does not exist', 404);
        },
      );
    },
    read(nativeId: string, options: DetailReadOptions = {}) {
      return readSnapshot(dbPath, (db, schema, budget) => {
        sessionInSnapshot(db, schema, nativeId);
        return windowHistory(
          nativeId,
          readHistorySnapshot(db, schema, budget, nativeId, options),
          options,
        );
      });
    },
    readDetail(nativeId: string, options: DetailReadOptions = {}) {
      return readSnapshot(dbPath, (db, schema, budget) => {
        const session = sessionInSnapshot(db, schema, nativeId);
        const snapshot = readHistorySnapshot(db, schema, budget, nativeId, options);
        const page = windowHistory(nativeId, snapshot, options);
        return {
          session,
          page,
          ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
        };
      });
    },
    readHistory(nativeId: string, options: HistoryRequest): NativeHistoryPage {
      return readSnapshot(dbPath, (db, schema, budget) => {
        const session = sessionInSnapshot(db, schema, nativeId);
        return {
          source: { nativeId, cwd: session.cwd },
          ...windowHistory(
            nativeId,
            readHistorySnapshot(db, schema, budget, nativeId, options),
            options,
          ),
        };
      });
    },
    readToolBody(nativeId: string, ref: ToolBodyRef): NativeToolBody {
      return readSnapshot(dbPath, (db, schema, budget) => {
        const session = sessionInSnapshot(db, schema, nativeId);
        const rows = budget.rows(
          db,
          `SELECT id, message_id, session_id, sequence, time_created, time_updated, data FROM part WHERE id = ? AND session_id = ?${notDeleted(schema, 'part')} LIMIT 1`,
          [ref.itemId, nativeId],
          1,
        );
        if (!rows[0])
          throw new PierError('tool_body_unavailable', 'ZCode tool body does not exist', 404);
        const row = decode(partRow, rows[0], 'tool body row');
        if (revision(row) !== ref.revision)
          throw new PierError('tool_body_changed', 'ZCode tool body revision changed', 409);
        const snapshot = readHistorySnapshot(db, schema, budget, nativeId, {
          toolBodies: 'on-demand',
        });
        if (
          !snapshot.messages.some(
            (message) => message.id === ref.itemId && message.turnId === ref.turnId,
          )
        )
          throw new PierError(
            'tool_body_unavailable',
            'ZCode tool body is not in the requested native turn',
            404,
          );
        return { source: { nativeId, cwd: session.cwd }, body: parseToolBody(row) };
      });
    },
    fingerprints(): Map<string, string> {
      return missing(
        () => readSnapshot(dbPath, (db, schema, budget) => fingerprints(db, schema, budget)),
        () => new Map(),
      );
    },
  };
}
export type ZCodeStore = ReturnType<typeof createZCodeStore>;

function fingerprints(db: DatabaseSync, schema: Schema, budget: ReadBudget): Map<string, string> {
  const sessions = budget.rows(
    db,
    `SELECT ${columns}${schema.deleted.has('session') ? ', time_deleted' : ''} FROM session ORDER BY id LIMIT ?`,
    [readBudgets.sessions + 1],
    readBudgets.sessions,
  );
  const facts = new Map(sessions.map((row) => [String(row.id), [row]]));
  for (const [table, limit] of [
    ['message', readBudgets.messages],
    ['part', readBudgets.parts],
    ['todo', readBudgets.todos],
    ['session_entry', readBudgets.entries],
  ] as const) {
    const extra =
      table === 'todo'
        ? ', position, content, status'
        : table === 'session_entry'
          ? ', id, type'
          : ', id, sequence';
    const rows = budget.rows(
      db,
      `SELECT session_id, time_created, time_updated${extra}${schema.deleted.has(table) ? ', time_deleted' : ''} FROM ${table} ORDER BY session_id, time_created LIMIT ?`,
      [limit + 1],
      limit,
    );
    for (const row of rows) facts.get(String(row.session_id))?.push(row);
  }
  return new Map([...facts].map(([id, rows]) => [id, digest(rows)]));
}

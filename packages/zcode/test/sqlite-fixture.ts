import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function sqliteFixture(softDelete = false) {
  const base = join(process.cwd(), 'node_modules');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, '.zcode-sqlite-'));
  const dbPath = join(root, 'db.sqlite');
  const writer = new DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.exec(await readFile(new URL('./schema-3.14.3.sql', import.meta.url), 'utf8'));
  if (softDelete)
    for (const table of ['session', 'message', 'part', 'todo', 'session_entry'])
      writer.exec(`ALTER TABLE ${table} ADD COLUMN time_deleted INTEGER`);
  if (softDelete)
    writer
      .prepare(
        "INSERT INTO schema_migration VALUES('0023_session_soft_delete_outcome', 'synthetic-fixture-checksum', NULL, 1)",
      )
      .run();
  const session = (id = 's', parent: string | null = null) => {
    writer
      .prepare(
        'INSERT INTO session(id, project_id, slug, directory, title, version, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        'project',
        id,
        '/public/project',
        `Session ${id}`,
        softDelete ? '4.2.0' : '3.14.3',
        parent,
        1000,
        2000,
      );
  };
  const message = (
    id: string,
    role: 'user' | 'assistant',
    seq: number,
    created = 1000,
    sessionId = 's',
    extra: Record<string, unknown> = {},
  ) => {
    writer
      .prepare(
        'INSERT INTO message(id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?)',
      )
      .run(
        id,
        sessionId,
        seq,
        created,
        created,
        JSON.stringify({
          role,
          time: { created, ...(role === 'assistant' && { completed: created + 1 }) },
          ...extra,
        }),
      );
  };
  const part = (
    id: string,
    messageId: string,
    seq: number,
    data: Record<string, unknown>,
    created = 1000,
    sessionId = 's',
  ) => {
    writer
      .prepare(
        'INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)',
      )
      .run(id, messageId, sessionId, seq, created, created, JSON.stringify(data));
  };
  session();
  return {
    root,
    dbPath,
    writer,
    session,
    message,
    part,
    async close() {
      writer.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

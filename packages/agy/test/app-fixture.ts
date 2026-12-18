import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function seedAppDb(
  profile: string,
  rows: Array<{
    id: string;
    cwd: string;
    title: string;
    updatedAt: string;
    status?: string;
    notFullyIdle?: number;
    appDataDir?: string;
    parentId?: string;
    agentName?: string;
    killed?: number;
  }>,
) {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT ''
    );
  `);
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir, agent_name)
     VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.title,
      r.title,
      r.updatedAt,
      JSON.stringify(['file://' + r.cwd]),
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.parentId ?? '',
      r.notFullyIdle ?? 0,
      r.killed ?? 0,
      r.appDataDir ?? 'antigravity',
      r.agentName ?? '',
    );
  }
  db.close();
}

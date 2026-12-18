import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ReplyModels } from '@ai-pier/core';

export const sampleModels: ReplyModels = {
  controls: { model: true, effort: true },
  current: { model: 'gemini-4-neon', effort: 'high' },
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      aliases: ['gemini-4-neon-low', 'gemini-4-neon-high'],
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'high', description: 'High' },
      ],
      defaultEffort: 'high',
      acceptsImages: true,
    },
  ],
};

export function seedSummaryDb(
  profile: string,
  sessions: Array<{
    id: string;
    cwd: string;
    title: string;
    updatedAt: string;
    status?: string;
    notFullyIdle?: number;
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
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed)
     VALUES (?, ?, ?, 2, ?, ?, ?, '', ?, 0)`,
  );
  for (const s of sessions) {
    stmt.run(
      s.id,
      s.title,
      s.title,
      s.updatedAt,
      JSON.stringify(['file://' + s.cwd]),
      s.status ?? 'CASCADE_RUN_STATUS_IDLE',
      s.notFullyIdle ?? 0,
    );
  }
  db.close();
}

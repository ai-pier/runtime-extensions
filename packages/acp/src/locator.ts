import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nativeIdPattern } from '@ai-pier/core';

export type AcpLocatorRecord = {
  source: string;
  publicNativeId: string;
  rawSessionId: string;
  cwd: string;
};

const columns = 'source, public_native_id AS publicNativeId, raw_session_id AS rawSessionId, cwd';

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
        PRIMARY KEY (source, public_native_id),
        UNIQUE (source, raw_session_id)
      );
    `);
  }

  register(source: string, rawSessionId: string, cwd: string): AcpLocatorRecord {
    const valid = nativeIdPattern.test(rawSessionId);
    const owner = valid && this.findByPublicId(source, rawSessionId);
    const publicNativeId =
      valid && (!owner || owner.rawSessionId === rawSessionId)
        ? rawSessionId
        : 'acp_' + createHash('sha256').update(rawSessionId).digest('hex').slice(0, 32);
    return this.db
      .prepare(
        `
      INSERT INTO acp_locators VALUES (?, ?, ?, ?)
      ON CONFLICT(source, raw_session_id) DO UPDATE
      SET cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE acp_locators.cwd END
      RETURNING ${columns}
    `,
      )
      .get(source, publicNativeId, rawSessionId, cwd) as AcpLocatorRecord;
  }

  findByPublicId(source: string, publicNativeId: string) {
    return this.db
      .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ? AND public_native_id = ?`)
      .get(source, publicNativeId) as AcpLocatorRecord | undefined;
  }

  findByRawId(source: string, rawSessionId: string) {
    return this.db
      .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ? AND raw_session_id = ?`)
      .get(source, rawSessionId) as AcpLocatorRecord | undefined;
  }

  listBySource(source: string) {
    return this.db
      .prepare(`SELECT ${columns} FROM acp_locators WHERE source = ?`)
      .all(source) as AcpLocatorRecord[];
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

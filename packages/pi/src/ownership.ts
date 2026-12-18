import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';

/** Durable admission facts; an unclean owner is never inferred to have released its writer. */
export class PiOwnership {
  private readonly db: DatabaseSync;
  readonly owner = randomUUID();
  private readonly source: string;
  constructor(stateDir: string, source: string) {
    this.source = source;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, 'pi-ownership.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS writers (
      source TEXT NOT NULL, native_id TEXT NOT NULL, file TEXT NOT NULL,
      owner TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','released')),
      PRIMARY KEY(source,native_id), UNIQUE(source,file)
    )`);
  }
  register(nativeId: string, file: string) {
    this.db
      .prepare('INSERT INTO writers VALUES (?, ?, ?, ?, ?)')
      .run(this.source, nativeId, file, this.owner, 'active');
  }
  canAcquire(nativeId: string): boolean {
    const row = this.db
      .prepare('SELECT state FROM writers WHERE source=? AND native_id=?')
      .get(this.source, nativeId);
    return row?.state === 'released';
  }
  acquire(nativeId: string, file: string) {
    const result = this.db
      .prepare(
        "UPDATE writers SET state='active',owner=? WHERE source=? AND native_id=? AND file=? AND state='released'",
      )
      .run(this.owner, this.source, nativeId, file);
    if (result.changes !== 1)
      throw new PierError(
        'session_in_use',
        'Pi session is external or has no confirmed writer release.',
        409,
      );
  }
  release(nativeId: string) {
    const result = this.db
      .prepare(
        "UPDATE writers SET state='released' WHERE source=? AND native_id=? AND owner=? AND state='active'",
      )
      .run(this.source, nativeId, this.owner);
    if (result.changes !== 1)
      throw new PierError('pi_ownership', 'Pi writer release lost its owner.', 409);
  }
  close() {
    this.db.close();
  }
}

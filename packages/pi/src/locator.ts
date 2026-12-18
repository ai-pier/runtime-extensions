import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nativeIdPattern, PierError } from '@ai-pier/core';
import { z } from 'zod';

const locatorSchema = z.object({
  publicId: z.string().regex(nativeIdPattern),
  rawId: z.string().min(1),
  file: z.string().min(1),
});
export type PiLocator = z.infer<typeof locatorSchema>;

export function publicPiId(rawId: string): string {
  if (nativeIdPattern.test(rawId)) return rawId;
  return 'pi-' + createHash('sha256').update(rawId).digest('hex');
}

/** Only locators are persisted here; native JSONL remains the sole transcript source. */
export class PiLocatorStore {
  readonly storage: string;
  readonly known = new Map<string, PiLocator>();
  private database?: DatabaseSync;

  constructor(storage: string, stateDir?: string) {
    this.storage = storage;
    if (!stateDir) return;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(join(stateDir, 'pi-locators.sqlite'));
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS pi_locator (
        storage TEXT NOT NULL, public_id TEXT NOT NULL, raw_id TEXT NOT NULL,
        file TEXT NOT NULL,
        PRIMARY KEY (storage, public_id),
        UNIQUE (storage, raw_id),
        UNIQUE (storage, file)
      );
    `);
    const rows = this.database
      .prepare(
        'SELECT public_id AS publicId, raw_id AS rawId, file FROM pi_locator WHERE storage = ?',
      )
      .all(storage);
    for (const row of rows) {
      const locator = locatorSchema.parse(row);
      this.known.set(locator.publicId, locator);
    }
  }

  register(rawId: string, file: string): PiLocator {
    const publicId = publicPiId(rawId);
    if (publicId !== rawId && !this.database)
      throw new PierError(
        'pi_state_required',
        'A persistent stateDir is required to expose a custom Pi session identifier',
        503,
      );
    const previous = this.known.get(publicId);
    if (previous && previous.rawId !== rawId)
      throw new PierError('pi_session_conflict', `Public session ID collision: ${publicId}`, 409);
    if (previous?.file === file) return previous;
    for (const locator of this.known.values()) {
      if (locator.file === file && locator.rawId !== rawId)
        throw new PierError('pi_session_conflict', `Session file identity changed: ${file}`, 409);
    }
    const locator = { publicId, rawId, file };
    if (this.database) {
      try {
        this.database
          .prepare(
            `INSERT INTO pi_locator (storage, public_id, raw_id, file) VALUES (?, ?, ?, ?)
             ON CONFLICT (storage, public_id) DO UPDATE SET file = excluded.file
             WHERE raw_id = excluded.raw_id`,
          )
          .run(this.storage, publicId, rawId, file);
        const persisted = locatorSchema.parse(
          this.database
            .prepare(
              'SELECT public_id AS publicId, raw_id AS rawId, file FROM pi_locator WHERE storage = ? AND public_id = ?',
            )
            .get(this.storage, publicId),
        );
        if (persisted.rawId !== rawId || persisted.file !== file)
          throw new Error(`Concurrent locator conflict for ${publicId}`);
      } catch (error) {
        throw new PierError(
          'pi_session_conflict',
          `Cannot persist session locator: ${error instanceof Error ? error.message : String(error)}`,
          409,
        );
      }
    }
    this.known.set(publicId, locator);
    return locator;
  }

  /** No filesystem access: a fresh instance loads persisted mappings in its constructor. */
  nativeSessionRef(nativeId: string) {
    const rawId = this.known.get(nativeId)?.rawId;
    return { family: 'pi' as const, storage: this.storage, nativeId: rawId ?? nativeId };
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }
}

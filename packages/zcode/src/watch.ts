import { once } from 'node:events';
import { statSync } from 'node:fs';
import { watch } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';
import { createZCodeStore } from './catalog.ts';

function dbRevision(dbPath: string): string {
  // The WAL sidecar may not exist; its absence is part of the revision.
  let wal = 'absent';
  try {
    const w = statSync(dbPath + '-wal', { bigint: true });
    wal = `${w.dev}:${w.ino}:${w.size}:${w.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const db = statSync(dbPath, { bigint: true });
  return `${db.dev}:${db.ino}:${db.size}:${db.mtimeNs}|${wal}`;
}

/** File events are only hints; committed sequence/time facts decide whether to emit. */
export async function observeZCodeStore(
  dbPath: string,
  publish: (change: NativeChange) => void,
): Promise<() => void> {
  const store = createZCodeStore(dbPath);
  // Revision first, fingerprints second: any write after the stat makes the
  // debounced pass re-query instead of trusting a stale baseline.
  let revision: string | undefined;
  try {
    revision = dbRevision(dbPath);
  } catch {
    // A missing/unreadable db is reported through the fingerprint path.
  }
  let previous = store.fingerprints();
  const watcher = watch([dbPath, dbPath + '-wal'], { ignoreInitial: true, followSymlinks: false });
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  function report(error: unknown): void {
    process.emitWarning(error instanceof Error ? error.message : String(error), {
      code: 'ZCODE_WATCH',
    });
  }
  function invalidate(): void {
    if (closed || timer) return;
    // Fixed deadline, not a resettable timer: frequent WAL writes cannot starve reads.
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      try {
        let nextRevision: string | undefined;
        try {
          nextRevision = dbRevision(dbPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (nextRevision !== undefined && nextRevision === revision) return;
        const current = store.fingerprints();
        const changed = new Set([...previous.keys(), ...current.keys()]);
        for (const nativeId of changed)
          if (previous.get(nativeId) !== current.get(nativeId))
            publish({ nativeId, scope: 'messages' });
        previous = current;
        if (nextRevision !== undefined) revision = nextRevision;
      } catch (error) {
        report(error);
      }
    }, 80);
    timer.unref();
  }
  watcher.on('all', invalidate);
  watcher.on('error', report);
  try {
    await once(watcher, 'ready');
  } catch (error) {
    await watcher.close();
    throw error;
  }
  // Reconcile commits between baseline and watcher readiness.
  invalidate();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    void watcher.close().catch(report);
  };
}

import { once } from 'node:events';
import { watch } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';
import { createZCodeStore } from './catalog.ts';

/** File events are only hints; committed sequence/time facts decide whether to emit. */
export async function observeZCodeStore(
  dbPath: string,
  publish: (change: NativeChange) => void,
): Promise<() => void> {
  const store = createZCodeStore(dbPath);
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
        const current = store.fingerprints();
        const changed = new Set([...previous.keys(), ...current.keys()]);
        for (const nativeId of changed)
          if (previous.get(nativeId) !== current.get(nativeId))
            publish({ nativeId, scope: 'messages' });
        previous = current;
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

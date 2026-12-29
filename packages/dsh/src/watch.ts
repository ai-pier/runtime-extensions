import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { watch } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';
import type { DshConfig } from './config.ts';
import { fingerprintStoredSessions } from './storage.ts';

/** Watch DSH session storage (SQLite WAL and JSONL files) and emit debounced diff hints. */
export async function observeDshStorage(
  config: DshConfig,
  publish: (change: NativeChange) => void,
): Promise<() => Promise<void>> {
  let previous = fingerprintStoredSessions(config);
  const targets = existsSync(config.sessionsRoot) ? [config.sessionsRoot] : [config.dshHome];
  const existingTargets = targets.filter((t) => existsSync(t));
  if (existingTargets.length === 0) {
    return async () => {};
  }

  const watcher = watch(existingTargets, {
    ignoreInitial: true,
    followSymlinks: false,
    depth: 4,
    ignored: /(?:^|[/\\])(?:\.credentials\.yaml|\.anonymous-user-id|\.route-.*\.tmp)$/,
  });

  let closed = false;
  let timer: NodeJS.Timeout | undefined;

  const reportWarning = (error: unknown): void => {
    process.emitWarning(error instanceof Error ? error.message : String(error), {
      code: 'DSH_WATCH',
    });
  };

  const reconcile = (): void => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      try {
        const current = fingerprintStoredSessions(config);
        const ids = new Set([...previous.keys(), ...current.keys()]);
        for (const nativeId of ids) {
          if (previous.get(nativeId) !== current.get(nativeId)) {
            publish({ nativeId, scope: 'messages' });
          }
        }
        previous = current;
      } catch (error) {
        reportWarning(error);
      }
    }, 80);
    timer.unref();
  };

  watcher.on('all', reconcile);
  watcher.on('error', reportWarning);

  try {
    await once(watcher, 'ready');
  } catch (error) {
    await watcher.close();
    throw error;
  }

  return async () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    await watcher.close().catch(reportWarning);
  };
}

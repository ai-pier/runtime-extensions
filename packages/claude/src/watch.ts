import { once } from 'node:events';
import { relative, sep } from 'node:path';
import { watch } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';
import { readRegistration, type Inventory } from './activity.ts';

const transcript = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const processFile = /^([1-9]\d*)\.json$/;

/** File notifications are scheduling hints only. The consumer always rereads the selected SDK branch. */
export async function observeClaude(
  profile: string,
  inventory: () => Promise<Inventory>,
  publish: (change: NativeChange) => void,
) {
  const owners = new Map<number, string>();
  const base = await inventory();
  if ('sessions' in base) {
    for (const [id, rows] of base.sessions) {
      for (const { pid } of rows) if (typeof pid === 'number') owners.set(pid, id);
    }
  }
  // Limit traversal to the main transcript files and per-process status registrations.
  // Subagent histories, attachments, settings, auth and private peer files are outside the watch.
  const watcher = watch(profile, {
    ignoreInitial: true,
    followSymlinks: false,
    depth: 3,
    ignored(path, stats) {
      const name = relative(profile, path);
      if (!name || name.startsWith('..' + sep) || name === '..') return false;
      const [folder, project, file, extra] = name.split(sep);
      if (folder === 'sessions') return !!file || (!!project && !processFile.test(project));
      if (folder !== 'projects' || extra) return true;
      if (!file) return !!project && !!stats && !stats.isDirectory();
      return !transcript.test(file);
    },
  });
  let closed = false;
  let updates = Promise.resolve();
  const hint = (nativeId: string, scope: NativeChange['scope']) => {
    if (!closed) publish({ nativeId, scope });
  };
  async function changed(event: string, path: string) {
    const [folder, entry, file] = relative(profile, path).split(sep);
    const id = folder === 'projects' && file && transcript.exec(file)?.[1];
    if (id) {
      // A detail reread includes metadata (e.g. rename) appended to this transcript.
      // Adding/removing the file also changes membership in the native catalog.
      hint(id, event === 'change' ? 'messages' : 'session');
      return;
    }
    if (folder !== 'sessions' || !processFile.test(entry)) return;
    const pid = Number.parseInt(entry, 10);
    const current = event === 'unlink' ? undefined : await readRegistration(profile, pid);
    const old = owners.get(pid);
    if (event === 'unlink' || current) owners.delete(pid);
    if (old && old !== current?.sessionId) hint(old, 'session');
    if (current) {
      owners.set(pid, current.sessionId);
      hint(current.sessionId, 'session');
    }
  }
  function report(error: unknown) {
    // No paths, session content or credentials in operational diagnostics.
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'CLAUDE_WATCH';
    process.emitWarning('Claude 文件监听异常', { code });
  }
  watcher.on('all', (event, path) => {
    if (event === 'add' || event === 'change' || event === 'unlink') {
      // Keep PID reuse and unlink in native event order, including the asynchronous registration read.
      updates = updates.then(() => changed(event, path)).catch(report);
    }
  });
  try {
    await once(watcher, 'ready');
  } catch (error) {
    await watcher.close();
    throw error;
  }
  watcher.on('error', report);
  return () => {
    closed = true;
    void watcher.close();
  };
}

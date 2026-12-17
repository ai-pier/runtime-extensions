import { once } from 'node:events';
import { relative, sep } from 'node:path';
import { watch } from 'chokidar';
import { PierError, type NativeChange } from '@ai-pier/core';
import { readRegistration, type Inventory } from './activity.ts';
import type { createProfileReader } from './profile-reader.ts';

const transcript = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const processFile = /^([1-9]\d*)\.json$/;

/** The CLI result and the filesystem can report the same turn in either order. */
export async function observeClaude(
  profile: string,
  inventory: () => Promise<Inventory>,
  terminals: ReturnType<typeof createProfileReader>['terminals'],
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
    alwaysStat: true,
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
  // Record byte boundaries without reading every transcript at startup.
  const baseline = new Map<string, number>();
  const emitted = new Set<string>();
  let ready = false;
  let closed = false;
  let updates = Promise.resolve();
  function terminal(nativeId: string, turnId: string, status: 'completed' | 'failed') {
    const key = nativeId + ':' + turnId;
    if (closed || emitted.has(key)) return;
    emitted.add(key);
    publish({
      nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type: `turn.${status}`, turnId },
    });
  }
  const hint = (nativeId: string, scope: NativeChange['scope']) => {
    if (!closed) publish({ nativeId, scope });
  };
  const queued = new Set<string>();
  function scan(id: string) {
    if (queued.has(id)) return;
    queued.add(id);
    updates = updates
      .then(async () => {
        queued.delete(id);
        if (closed) return;
        for (const turn of await terminals(id, baseline.get(id) ?? 0))
          terminal(id, turn.id, turn.status);
      })
      .catch((error) => {
        // Closing the reader rejects pending scans. Files can also disappear before a read.
        if (!closed && !(error instanceof PierError && error.code === 'session_not_found'))
          report(error);
      });
  }
  async function changed(event: string, path: string) {
    const [folder, entry] = relative(profile, path).split(sep);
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
  function transcriptId(path: string) {
    const [folder, , file, extra] = relative(profile, path).split(sep);
    if (folder === 'projects' && file && !extra) return transcript.exec(file)?.[1];
  }
  // Chokidar throttles consecutive change hints. A second append can contain the final stop.
  watcher.on('raw', (event, _, info) => {
    if (!ready || event !== 'change' || !info || typeof info !== 'object') return;
    if ('watchedPath' in info && typeof info.watchedPath === 'string') {
      const id = transcriptId(info.watchedPath);
      if (id) scan(id);
    }
  });
  watcher.on('all', (event, path, stats) => {
    if (event === 'add' || event === 'change' || event === 'unlink') {
      const id = transcriptId(path);
      if (!ready) {
        if (id && stats) baseline.set(id, stats.size);
        return;
      }
      if (id) {
        if (event !== 'unlink') scan(id);
        // Also refresh session membership and metadata such as a rename.
        hint(id, event === 'change' ? 'messages' : 'session');
        return;
      }
      // Keep PID reuse and unlink in native event order, including the asynchronous registration read.
      updates = updates.then(() => changed(event, path)).catch(report);
    }
  });
  try {
    await once(watcher, 'ready');
    ready = true;
  } catch (error) {
    await watcher.close();
    throw error;
  }
  watcher.on('error', report);
  return {
    terminal,
    close() {
      closed = true;
      void watcher.close();
    },
  };
}

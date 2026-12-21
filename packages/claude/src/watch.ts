import { once } from 'node:events';
import type { BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';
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
  // Last successfully scanned bigint stat revision per transcript.
  const signatures = new Map<string, string>();
  const emitted = new Set<string>();
  let ready = false;
  let closed = false;
  let updates = Promise.resolve();
  function terminal(
    nativeId: string,
    turnId: string,
    status: 'completed' | 'failed' | 'interrupted',
  ) {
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
  function scan(id: string, file: string) {
    if (queued.has(id)) return;
    queued.add(id);
    updates = updates
      .then(async () => {
        queued.delete(id);
        if (closed) return;
        let info: BigIntStats;
        try {
          info = await stat(file, { bigint: true });
        } catch (error) {
          // Files can disappear between the event and the scan.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        if (!info.isFile()) return;
        const sig = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
        // Burst events can arrive after the last successful scan with no new
        // bytes; skip the cross-process terminal RPC in that case.
        if (signatures.get(id) === sig) return;
        const size = Number(info.size);
        const storedBaseline = baseline.get(id) ?? 0;
        // Transcripts are append-only. A smaller size means a rewrite: drop
        // the high-water mark so low-offset turns in the new file are evaluated.
        const effectiveBaseline = size < storedBaseline ? 0 : storedBaseline;
        for (const turn of await terminals(id, effectiveBaseline))
          terminal(id, turn.id, turn.status);
        // Advance to the boundary observed before the RPC: every complete
        // record at or below this size was evaluated. An append racing the read
        // sits above it and is re-evaluated by the next invalidation; emitted
        // dedupes a terminal returned twice.
        baseline.set(id, size);
        signatures.set(id, sig);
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
      if (id) scan(id, info.watchedPath);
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
        if (event === 'unlink') {
          baseline.delete(id);
          signatures.delete(id);
        } else {
          scan(id, path);
        }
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
    hint,
    close() {
      closed = true;
      void watcher.close();
    },
  };
}

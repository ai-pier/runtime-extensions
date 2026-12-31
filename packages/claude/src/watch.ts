import { once } from 'node:events';
import type { BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { watch } from 'chokidar';
import { LRUCache } from 'lru-cache';
import { PierError, type NativeChange } from '@ai-pier/core';
import { readRegistration, type Inventory } from './activity.ts';
import type { createProfileReader } from './profile-reader.ts';

const transcript = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const processFile = /^([1-9]\d*)\.json$/;

export const CLAUDE_WATCH_BASELINE_MAX = 4096;
export const CLAUDE_WATCH_SIGNATURES_MAX = 4096;
export const CLAUDE_WATCH_EMITTED_MAX = 8192;
export const CLAUDE_WATCH_OWNERS_MAX = 2048;

export interface ObserveClaudeOptions {
  maxTrackedTranscripts?: number;
  maxEmittedTerminals?: number;
  maxTrackedOwners?: number;
}

/** The CLI result and the filesystem can report the same turn in either order. */
export async function observeClaude(
  profile: string,
  inventory: () => Promise<Inventory>,
  terminals: ReturnType<typeof createProfileReader>['terminals'],
  publish: (change: NativeChange) => void,
  options: ObserveClaudeOptions = {},
) {
  const resolvedProfile = resolve(profile);
  const sessionsDir = join(resolvedProfile, 'sessions');
  const maxTracked = Math.max(1, options.maxTrackedTranscripts ?? CLAUDE_WATCH_BASELINE_MAX);
  const maxEmitted = Math.max(1, options.maxEmittedTerminals ?? CLAUDE_WATCH_EMITTED_MAX);
  const maxOwners = Math.max(1, options.maxTrackedOwners ?? CLAUDE_WATCH_OWNERS_MAX);

  const owners = new LRUCache<number, string>({ max: maxOwners });
  const base = await inventory();
  if ('sessions' in base) {
    for (const [id, rows] of base.sessions) {
      for (const { pid } of rows) if (typeof pid === 'number') owners.set(pid, id);
    }
  }
  // Limit traversal to main transcript files and a single parent-directory watch on
  // `sessions/` (avoiding thousands of per-file watches on historical PID `.json` files).
  // Subagent histories, attachments, settings, auth and private peer files are outside the watch.
  const watcher = watch(resolvedProfile, {
    alwaysStat: true,
    followSymlinks: false,
    depth: 3,
    ignored(path, stats) {
      const name = relative(resolvedProfile, path);
      if (!name || name.startsWith('..' + sep) || name === '..') return false;
      const [folder, project, file, extra] = name.split(sep);
      // Watch `sessions/` itself as a single directory handle; ignore individual `.json` files
      // so stale historical PID registrations never allocate per-file OS watches.
      if (folder === 'sessions') return !!project;
      if (folder !== 'projects' || extra) return true;
      if (!file) return !!project && !!stats && !stats.isDirectory();
      return !transcript.test(file);
    },
  });
  // Record byte boundaries without reading every transcript at startup.
  const baseline = new LRUCache<string, number>({ max: maxTracked });
  // Last successfully scanned bigint stat revision per transcript.
  const signatures = new LRUCache<string, string>({
    max: Math.max(1, options.maxTrackedTranscripts ?? CLAUDE_WATCH_SIGNATURES_MAX),
  });
  const emitted = new LRUCache<string, true>({ max: maxEmitted });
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
    emitted.set(key, true);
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
  async function changedSessionFile(entry: string) {
    if (!processFile.test(entry)) return;
    const pid = Number.parseInt(entry, 10);
    const filePath = join(sessionsDir, entry);
    let exists = true;
    try {
      await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false;
      else throw error;
    }
    const current = exists ? await readRegistration(resolvedProfile, pid) : undefined;
    const old = owners.get(pid);
    if (!exists || current) owners.delete(pid);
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
    const [folder, , file, extra] = relative(resolvedProfile, path).split(sep);
    if (folder === 'projects' && file && !extra) return transcript.exec(file)?.[1];
  }
  // Chokidar throttles consecutive change hints. A second append can contain the final stop.
  // Directory-level `sessions/` events also arrive here via a single OS watch handle.
  watcher.on('raw', (event, rawPath, info) => {
    if (!ready || !info || typeof info !== 'object') return;
    if (!('watchedPath' in info) || typeof info.watchedPath !== 'string') return;
    if (info.watchedPath === sessionsDir) {
      if (typeof rawPath === 'string' && !rawPath.includes(sep)) {
        const entry = basename(rawPath);
        if (processFile.test(entry)) {
          updates = updates.then(() => changedSessionFile(entry)).catch(report);
        }
      }
      return;
    }
    if (event !== 'change') return;
    const id = transcriptId(info.watchedPath);
    if (id) scan(id, info.watchedPath);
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
      }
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
    stats() {
      return {
        baseline: baseline.size,
        signatures: signatures.size,
        emitted: emitted.size,
        owners: owners.size,
      };
    },
    close() {
      closed = true;
      void watcher.close();
    },
  };
}

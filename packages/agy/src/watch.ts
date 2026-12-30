import { once } from 'node:events';
import { statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import { LRUCache } from 'lru-cache';
import type { NativeChange } from '@ai-pier/core';
import {
  invalidateAnnotationCache,
  invalidateAnnotationTitle,
  registerAnnotationProfileWatch,
} from './annotation-cache.ts';
import { invalidatePresence } from './presence-snapshot.ts';

const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const lockFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.lock$/;
const annotationFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.pbtxt$/;
const dbFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.db(?:-wal)?$/;

/** Bounded exponential backoff; the final delay is the permanent ceiling. */
export const WATCH_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000] as const;

const watchDiagnostics = channel('ai-pier.agy.watch');

export type AgyWatchFactory = (
  profile: string,
  options: Parameters<typeof chokidarWatch>[1],
) => FSWatcher;

export interface ObserveAgyFilesOptions {
  /** Called (debounced) when `conversation_summaries.db` or its WAL updates. */
  onSummaryChange?: () => void;
  /** Override the bounded retry schedule; regression tests use tiny delays. */
  retryDelaysMs?: readonly number[];
  /** Watcher factory override; regression tests inject synthetic watchers. */
  watchFactory?: AgyWatchFactory;
}

const WATCH_KNOWN_FILES_MAX = 4096;

interface FileMetaSignature {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function sameMaterialFileMeta(prev: FileMetaSignature, next: FileMetaSignature): boolean {
  return (
    prev.dev === next.dev &&
    prev.ino === next.ino &&
    prev.size === next.size &&
    prev.mtimeNs === next.mtimeNs
  );
}

async function seedFlatDirBaseline(
  dir: string,
  pattern: RegExp,
  knownFiles: LRUCache<string, FileMetaSignature>,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return;
    throw error;
  }
  await Promise.all(
    entries.map(async (name) => {
      if (!pattern.test(name)) return;
      const filePath = join(dir, name);
      if (knownFiles.peek(filePath)) return;
      try {
        const st = await stat(filePath, { bigint: true });
        if (!st.isFile() || knownFiles.peek(filePath)) return;
        knownFiles.set(filePath, {
          dev: st.dev,
          ino: st.ino,
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return;
        throw error;
      }
    }),
  );
}

async function seedBrainTranscriptBaseline(
  profile: string,
  knownFiles: LRUCache<string, FileMetaSignature>,
): Promise<void> {
  const brainDir = join(profile, 'brain');
  let entries: string[];
  try {
    entries = await readdir(brainDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return;
    throw error;
  }
  for (let i = 0; i < entries.length; i += 24) {
    await Promise.all(
      entries.slice(i, i + 24).map(async (sessionId) => {
        if (!sessionIdPattern.test(sessionId)) return;
        const filePath = join(
          brainDir,
          sessionId,
          '.system_generated',
          'logs',
          'transcript_full.jsonl',
        );
        if (knownFiles.peek(filePath)) return;
        try {
          const st = await stat(filePath, { bigint: true });
          if (!st.isFile() || knownFiles.peek(filePath)) return;
          knownFiles.set(filePath, {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeNs: st.mtimeNs,
            ctimeNs: st.ctimeNs,
          });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return;
          throw error;
        }
      }),
    );
  }
}

function watchErrorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'AGY_WATCH';
}

/**
 * Watch Agy CLI / App local profile for transcript updates, lock transitions, title edits,
 * summary DB status transitions, and new sessions written by external native processes.
 *
 * The watcher error listener is attached synchronously at construction: an error before
 * `ready` must never become an uncaught exception. Fatal errors (for example ENOSPC) tear
 * down the dead watcher and rebuild it with bounded exponential backoff until `stop()`.
 */
export async function observeAgyFiles(
  profile: string,
  publish: (change: NativeChange) => void,
  options: ObserveAgyFilesOptions = {},
): Promise<() => void> {
  const createWatcher = options.watchFactory ?? chokidarWatch;
  const retryDelays =
    options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : WATCH_RETRY_DELAYS_MS;
  let closed = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let summaryTimer: NodeJS.Timeout | undefined;
  let current: FSWatcher | undefined;
  let releaseAnnotationWatch: (() => void) | undefined;
  let retryIndex = 0;
  let generation = 0;
  const knownFiles = new LRUCache<string, FileMetaSignature>({ max: WATCH_KNOWN_FILES_MAX });

  const emit = (nativeId: string, scope: NativeChange['scope']) => {
    if (!closed && sessionIdPattern.test(nativeId)) publish({ nativeId, scope });
  };
  const shouldEmitFileEvent = (event: string, filePath: string): boolean => {
    if (event === 'unlink') {
      knownFiles.delete(filePath);
      return true;
    }
    let st;
    try {
      st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
        knownFiles.delete(filePath);
        return true;
      }
      throw error;
    }
    if (!st) {
      knownFiles.delete(filePath);
      return true;
    }
    const next: FileMetaSignature = {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
    const prev = knownFiles.get(filePath);
    if (prev && sameMaterialFileMeta(prev, next)) {
      return false;
    }
    knownFiles.set(filePath, next);
    return true;
  };
  const scheduleSummaryChange = () => {
    if (closed || !options.onSummaryChange || summaryTimer) return;
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      if (!closed) options.onSummaryChange?.();
    }, 120);
    summaryTimer.unref();
  };

  function report(error: unknown, attempt: number) {
    const code = watchErrorCode(error);
    // Structured diagnostics carry only the error code, never paths or content.
    watchDiagnostics.publish({ stage: 'error', code, attempt });
    process.emitWarning('Agy CLI 文件监听异常，将按退避策略重建监听', { code });
  }

  function handleEvent(watcher: FSWatcher, event: string, filePath: string) {
    if (event !== 'add' && event !== 'change' && event !== 'unlink') return;
    const rel = relative(profile, filePath);
    if (!rel || rel.startsWith('..')) return;
    const parts = rel.split(sep);
    const [top, second, third, fourth, fifth] = parts;
    if (
      !second &&
      (top === 'conversation_summaries.db' || top === 'conversation_summaries.db-wal')
    ) {
      scheduleSummaryChange();
      return;
    }
    if (top === 'presence' && second) {
      const match = lockFilePattern.exec(second);
      if (match) {
        invalidatePresence(profile);
        emit(match[1], 'session');
      }
      return;
    }
    if (top === 'annotations' && second) {
      const match = annotationFilePattern.exec(second);
      if (match && shouldEmitFileEvent(event, filePath)) {
        invalidateAnnotationTitle(profile, match[1], event);
        emit(match[1], 'session');
      }
      return;
    }
    if (top === 'conversations' && second) {
      const match = dbFilePattern.exec(second);
      if (match && shouldEmitFileEvent(event, filePath)) {
        emit(match[1], event === 'change' ? 'messages' : 'session');
      }
      return;
    }
    if (
      top === 'brain' &&
      second &&
      third === '.system_generated' &&
      fourth === 'logs' &&
      fifth === 'transcript_full.jsonl'
    ) {
      if (shouldEmitFileEvent(event, filePath)) {
        emit(second, event === 'change' ? 'messages' : 'session');
      }
    }
  }

  function scheduleRebuild() {
    if (closed || retryTimer) return;
    const delay = retryDelays[Math.min(retryIndex, retryDelays.length - 1)] ?? 60_000;
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (closed) return;
      void startWatch();
    }, delay);
    retryTimer.unref?.();
  }

  async function startWatch(): Promise<void> {
    if (closed) return;
    const token = generation;
    let watcher: FSWatcher;
    try {
      watcher = createWatcher(profile, {
        ignoreInitial: true,
        followSymlinks: false,
        depth: 5,
        ignored(path, stats) {
          const rel = relative(profile, path);
          if (!rel || rel === '..' || rel.startsWith('..' + sep)) return false;
          const parts = rel.split(sep);
          const [top, second, third, fourth, fifth, extra] = parts;
          if (
            !second &&
            (top === 'conversation_summaries.db' || top === 'conversation_summaries.db-wal')
          ) {
            return false;
          }
          if (top === 'presence') {
            if (third) return true;
            return !!second && !lockFilePattern.test(second);
          }
          if (top === 'annotations') {
            if (third) return true;
            return !!second && !annotationFilePattern.test(second);
          }
          if (top === 'conversations') {
            if (third) return true;
            return !!second && !dbFilePattern.test(second);
          }
          if (top === 'brain') {
            if (extra) return true;
            if (!second) return false;
            if (!sessionIdPattern.test(second)) return true;
            if (!third) return !!stats && !stats.isDirectory();
            if (third !== '.system_generated') return true;
            if (!fourth) return !!stats && !stats.isDirectory();
            if (fourth !== 'logs') return true;
            if (!fifth) return !!stats && !stats.isDirectory();
            return fifth !== 'transcript_full.jsonl';
          }
          return true;
        },
      });
    } catch (error) {
      if (closed || token !== generation) return;
      report(error, retryIndex + 1);
      generation += 1;
      scheduleRebuild();
      return;
    }
    current = watcher;
    // Attach before any async readiness work so initialization errors are captured.
    watcher.on('error', (error: unknown) => {
      if (closed || token !== generation) return;
      releaseAnnotationWatch?.();
      releaseAnnotationWatch = undefined;
      invalidateAnnotationCache(profile);
      invalidatePresence(profile);
      report(error, retryIndex + 1);
      generation += 1;
      void watcher.close().catch(() => undefined);
      if (current === watcher) current = undefined;
      scheduleRebuild();
    });
    watcher.on('all', (event, filePath) => handleEvent(watcher, event, filePath));

    try {
      await once(watcher, 'ready');
    } catch (error) {
      // The immediate error listener usually handles this first; this guard also
      // covers a ready rejection without a preceding error event.
      if (closed || token !== generation) return;
      report(error, retryIndex + 1);
      generation += 1;
      await watcher.close().catch(() => undefined);
      if (current === watcher) current = undefined;
      scheduleRebuild();
      return;
    }
    if (closed || token !== generation) {
      await watcher.close().catch(() => undefined);
      return;
    }
    // A healthy watcher resets the backoff sequence.
    retryIndex = 0;
    if (!releaseAnnotationWatch) {
      releaseAnnotationWatch = registerAnnotationProfileWatch(profile);
    }
    await Promise.all([
      seedFlatDirBaseline(join(profile, 'annotations'), annotationFilePattern, knownFiles),
      seedFlatDirBaseline(join(profile, 'conversations'), dbFilePattern, knownFiles),
      seedBrainTranscriptBaseline(profile, knownFiles),
    ]);
  }

  await startWatch();

  return () => {
    closed = true;
    generation += 1;
    releaseAnnotationWatch?.();
    releaseAnnotationWatch = undefined;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = undefined;
    }
    void current?.close().catch(() => undefined);
    current = undefined;
  };
}

import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import { LRUCache } from 'lru-cache';
import type { NativeChange } from '@ai-pier/core';
import {
  invalidateAnnotationCache,
  invalidateAnnotationTitle,
  registerAnnotationProfileWatch,
} from './annotation-cache.ts';
import {
  createSessionChangeCoalescer,
  DEFAULT_MESSAGES_COALESCE_MS,
  probeFileContentSignature,
  seedFileContentSignature,
  type FileChangeKind,
  type FileContentSignature,
} from './observation/index.ts';
import { invalidatePresence } from './presence-snapshot.ts';
import { deleteObservedTurnInventory } from './transcript-observed-inventory.ts';
import { invalidateTranscriptCacheForFile } from './transcript-reader.ts';
import { invalidateTailCacheForFile } from './transcript-tail-reader.ts';
import { invalidateTurnIndexForFile } from './transcript-turn-index.ts';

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
  /** Minimum interval between coalesced non-structural `messages` hints per session (ms). */
  coalesceMessagesMs?: number;
  /** Injectable clock for deterministic coalescing tests. */
  now?: () => number;
}

export const WATCH_KNOWN_FILES_MAX = 16_384;

function invalidateTranscriptCachesForRewrite(filePath: string): void {
  invalidateTranscriptCacheForFile(filePath);
  invalidateTailCacheForFile(filePath);
  invalidateTurnIndexForFile(filePath);
  deleteObservedTurnInventory(filePath);
}

async function seedFlatDirBaseline(
  dir: string,
  pattern: RegExp,
  knownFiles: LRUCache<string, FileContentSignature>,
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
      const sig = await seedFileContentSignature(filePath);
      if (sig && !knownFiles.peek(filePath)) {
        knownFiles.set(filePath, sig);
      }
    }),
  );
}

async function seedBrainTranscriptBaseline(
  profile: string,
  knownFiles: LRUCache<string, FileContentSignature>,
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
        const sig = await seedFileContentSignature(filePath);
        if (sig && !knownFiles.peek(filePath)) {
          knownFiles.set(filePath, sig);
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
 * State (file content signatures, coalescer buckets, retry timers) is strictly isolated
 * per profile instance. No-op stat/utimes/self-read notifications and transient 0-byte
 * rewrite windows are filtered before emitting hints, and high-frequency message growth
 * bursts are coalesced per session.
 */
export async function observeAgyFiles(
  rawProfile: string,
  publish: (change: NativeChange) => void,
  options: ObserveAgyFilesOptions = {},
): Promise<() => void> {
  const profile = resolve(rawProfile);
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
  const knownFiles = new LRUCache<string, FileContentSignature>({ max: WATCH_KNOWN_FILES_MAX });

  const coalescer = createSessionChangeCoalescer({
    minMessagesIntervalMs: options.coalesceMessagesMs ?? DEFAULT_MESSAGES_COALESCE_MS,
    now: options.now,
    emit: (change) => {
      if (!closed && sessionIdPattern.test(change.nativeId)) publish(change);
    },
  });

  const emit = (
    nativeId: string,
    scope: NativeChange['scope'],
    extra?: Pick<NativeChange, 'historyRewritten'>,
  ) => {
    if (closed || !sessionIdPattern.test(nativeId)) return;
    coalescer.submit({
      nativeId,
      scope,
      ...(extra?.historyRewritten && { historyRewritten: true }),
    });
  };

  /**
   * Inspect real file identity (dev/ino/size/mtime) and bounded section content hash.
   * Returns `undefined` when nothing materially changed, when a previously non-empty
   * file transiently dropped to 0 bytes mid-rewrite, or when a `.db-wal` sidecar is
   * empty (0 bytes) or vanishes without ever having recorded non-empty WAL frames.
   */
  const classifyWatchedFileEvent = (
    event: string,
    filePath: string,
    isTranscript: boolean,
    isWal = false,
  ): FileChangeKind | 'unlink' | undefined => {
    if (event === 'unlink') {
      const prev = knownFiles.get(filePath);
      knownFiles.delete(filePath);
      if (isTranscript) invalidateTranscriptCachesForRewrite(filePath);
      if (isWal && (!prev || prev.size === 0n)) return undefined;
      return 'unlink';
    }
    const prev = knownFiles.get(filePath);
    const probed = probeFileContentSignature(filePath, prev);
    if (!probed.exists) {
      knownFiles.delete(filePath);
      if (isTranscript && prev) invalidateTranscriptCachesForRewrite(filePath);
      if (isWal) return prev && prev.size > 0n ? 'unlink' : undefined;
      // Missing synthetic paths in unit tests (no prior baseline) preserve event delivery.
      return prev ? 'unlink' : 'created';
    }
    if (isWal && probed.signature && probed.signature.size === 0n) {
      // Never emit on 0-byte `.db-wal` creation, touch, or checkpoint truncation;
      // record the 0-byte baseline so a subsequent `unlink` is also ignored.
      knownFiles.set(filePath, probed.signature);
      return undefined;
    }
    if (probed.kind === 'unchanged') {
      if (probed.signature && probed.signature !== prev) {
        knownFiles.set(filePath, probed.signature);
      }
      return undefined;
    }
    if (probed.kind === 'transient-empty') {
      // Do NOT update `knownFiles` to 0 bytes or emit an empty-file hint mid-rewrite:
      // once the rewritten bytes land, comparing against the non-empty `prev` classifies
      // the transition cleanly as `rewrite` with `historyRewritten: true`.
      return undefined;
    }
    if (probed.signature) {
      knownFiles.set(filePath, probed.signature);
    }
    if (isTranscript && probed.kind === 'rewrite') {
      invalidateTranscriptCachesForRewrite(filePath);
    }
    return probed.kind;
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
    watchDiagnostics.publish({ stage: 'error', code, attempt });
    process.emitWarning('Agy CLI 文件监听异常，将按退避策略重建监听', { code });
  }

  function handleEvent(_watcher: FSWatcher, event: string, filePath: string) {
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
      if (match && classifyWatchedFileEvent(event, filePath, false)) {
        invalidateAnnotationTitle(profile, match[1], event);
        emit(match[1], 'session');
      }
      return;
    }
    if (top === 'conversations' && second) {
      const match = dbFilePattern.exec(second);
      if (match && classifyWatchedFileEvent(event, filePath, false, second.endsWith('.db-wal'))) {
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
      const kind = classifyWatchedFileEvent(event, filePath, true);
      if (!kind) return;
      if (kind === 'rewrite') {
        emit(second, 'messages', { historyRewritten: true });
      } else if (kind === 'unlink') {
        emit(second, 'session');
      } else {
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
    watcher.on('error', (error: unknown) => {
      if (closed || token !== generation) return;
      releaseAnnotationWatch?.();
      releaseAnnotationWatch = undefined;
      invalidateAnnotationCache(profile);
      invalidatePresence(profile);
      report(error, retryIndex + 1);
      generation += 1;
      void watcher.close().catch((closeError: unknown) => {
        watchDiagnostics.publish({ stage: 'close-error', code: watchErrorCode(closeError) });
      });
      if (current === watcher) current = undefined;
      scheduleRebuild();
    });
    watcher.on('all', (event, filePath) => handleEvent(watcher, event, filePath));

    try {
      await once(watcher, 'ready');
    } catch (error) {
      if (closed || token !== generation) return;
      report(error, retryIndex + 1);
      generation += 1;
      await watcher.close().catch((closeError: unknown) => {
        watchDiagnostics.publish({ stage: 'close-error', code: watchErrorCode(closeError) });
      });
      if (current === watcher) current = undefined;
      scheduleRebuild();
      return;
    }
    if (closed || token !== generation) {
      await watcher.close().catch((closeError: unknown) => {
        watchDiagnostics.publish({ stage: 'close-error', code: watchErrorCode(closeError) });
      });
      return;
    }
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
    coalescer.dispose();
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
    void current?.close().catch((closeError: unknown) => {
      watchDiagnostics.publish({ stage: 'close-error', code: watchErrorCode(closeError) });
    });
    current = undefined;
  };
}

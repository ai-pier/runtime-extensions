import { once } from 'node:events';
import { relative, sep } from 'node:path';
import { watch } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';

const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const lockFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.lock$/;
const annotationFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.pbtxt$/;
const dbFilePattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.db(?:-wal)?$/;

export interface ObserveAgyFilesOptions {
  /** Called (debounced) when `conversation_summaries.db` or its WAL updates. */
  onSummaryChange?: () => void;
}

/**
 * Watch Agy CLI / App local profile for transcript updates, lock transitions, title edits,
 * summary DB status transitions, and new sessions written by external native processes.
 */
export async function observeAgyFiles(
  profile: string,
  publish: (change: NativeChange) => void,
  options: ObserveAgyFilesOptions = {},
): Promise<() => void> {
  const watcher = watch(profile, {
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

  // Also watch the exact transcript_full.jsonl files inside brain/<id>/.system_generated/logs.
  // Because depth=4 stops at logs/, add a targeted depth=5 rule by checking path directly below.
  let closed = false;
  let summaryTimer: NodeJS.Timeout | undefined;
  const emit = (nativeId: string, scope: NativeChange['scope']) => {
    if (!closed && sessionIdPattern.test(nativeId)) publish({ nativeId, scope });
  };
  const scheduleSummaryChange = () => {
    if (closed || !options.onSummaryChange || summaryTimer) return;
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      if (!closed) options.onSummaryChange?.();
    }, 120);
    summaryTimer.unref();
  };

  function report(error: unknown) {
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'AGY_WATCH';
    process.emitWarning('Agy CLI 文件监听异常', { code });
  }

  watcher.on('all', (event, filePath) => {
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
      if (match) emit(match[1], 'session');
      return;
    }
    if (top === 'annotations' && second) {
      const match = annotationFilePattern.exec(second);
      if (match) emit(match[1], 'session');
      return;
    }
    if (top === 'conversations' && second) {
      const match = dbFilePattern.exec(second);
      if (match) emit(match[1], event === 'change' ? 'messages' : 'session');
      return;
    }
    if (
      top === 'brain' &&
      second &&
      third === '.system_generated' &&
      fourth === 'logs' &&
      fifth === 'transcript_full.jsonl'
    ) {
      emit(second, event === 'change' ? 'messages' : 'session');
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
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = undefined;
    }
    void watcher.close();
  };
}

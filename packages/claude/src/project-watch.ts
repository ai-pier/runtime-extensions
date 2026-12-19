import { watch, type FSWatcher } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';

/**
 * Native CLI project directory naming. The CLI derives
 * `projects/<sanitizePath(cwd)>` by replacing every character outside
 * `[A-Za-z0-9]` with `-`; names longer than 200 characters are truncated and
 * suffixed with a deterministic djb2 hash. Keeping this rule in one module is
 * the single source of truth shared by the watcher and regression fixtures.
 */
export const PROJECT_DIR_NAME_LIMIT = 200;

export function djb2Hash(input: string): number {
  let hash = 0;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) - hash + input.charCodeAt(index)) | 0;
  }
  return hash;
}

export function encodeProjectDirName(cwd: string): string {
  const normalized = cwd.normalize('NFC');
  const sanitized = normalized.replace(/[^A-Za-z0-9]/g, '-');
  if (sanitized.length <= PROJECT_DIR_NAME_LIMIT) return sanitized;
  return `${sanitized.slice(0, PROJECT_DIR_NAME_LIMIT)}-${Math.abs(djb2Hash(normalized)).toString(36)}`;
}

/**
 * Resolve the single project directory the native CLI writes transcripts into.
 * The CLI computes its key from `process.cwd()`, which the kernel resolves to
 * the physical path, so symlinked working directories must be canonicalized
 * before encoding. When the directory is absent the lexical path is the only
 * available spelling; spawning the CLI then fails with a start error.
 */
export async function resolveProjectDirectory(profile: string, cwd: string): Promise<string> {
  const canonical = await realpath(cwd).catch(() => resolve(cwd));
  return join(profile, 'projects', encodeProjectDirName(canonical));
}

export type ProjectWatcher = Pick<FSWatcher, 'close' | 'on'> & {
  close(): void | Promise<void>;
};

export type ProjectWatchFactory = (directory: string, onChange: () => void) => ProjectWatcher;

/**
 * One non-recursive watch on the exact project directory. A recursive watch on
 * the whole profile consumes hundreds of inotify watches per create and can
 * exhaust the host budget (ENOSPC); transcripts live directly in this folder.
 */
export const createProjectWatcher: ProjectWatchFactory = (directory, onChange) =>
  watch(directory, { recursive: false }, onChange) as unknown as ProjectWatcher;

const RESOURCE_EXHAUSTED_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE']);

/**
 * Classify OS watch/FD exhaustion as a typed 503 instead of leaking a raw
 * ErrnoException that the daemon normalizes into a misleading 502. Other
 * errors keep their original fact so upstream classification is unchanged.
 */
export function toWatchFailure(error: unknown): unknown {
  if (error instanceof PierError) return error;
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code === 'string' && RESOURCE_EXHAUSTED_CODES.has(code)) {
    return new PierError(
      'runtime_resource_exhausted',
      `原生会话文件监听所需的系统资源已耗尽（${code}），请调高 inotify watch / 文件句柄上限后重试。`,
      503,
    );
  }
  return error;
}

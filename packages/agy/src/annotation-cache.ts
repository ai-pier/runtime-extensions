import { channel } from 'node:diagnostics_channel';
import { statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';

const ANNOTATION_PROFILE_CACHE_MAX = 16;
const ANNOTATION_ENTRIES_PER_PROFILE_MAX = 8192;
const ANNOTATION_FILE_SUFFIX = '.pbtxt';

const annotationDiagnostics = channel('ai-pier.agy.annotation');

interface CachedAnnotationEntry {
  exists: boolean;
  title?: string;
  ino?: bigint;
  size?: bigint;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
}

interface ProfileAnnotationCache {
  entries: LRUCache<string, CachedAnnotationEntry>;
  /** Monotonic per-id invalidation counter to prevent in-flight stale reads from overwriting newer state. */
  generations: LRUCache<string, number>;
  dirChecked: boolean;
  dirMissing: boolean;
  dirDev?: bigint;
  dirIno?: bigint;
  dirMtimeNs?: bigint;
  dirCtimeNs?: bigint;
  /** Exact set of `.pbtxt` nativeIds observed in `annotations/` during the last directory sync. */
  presentIds?: Set<string>;
}

const profileCaches = new LRUCache<string, ProfileAnnotationCache>({
  max: ANNOTATION_PROFILE_CACHE_MAX,
});

const watchedProfileCounts = new Map<string, number>();

function normalizeProfile(profile: string): string {
  return resolve(profile);
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return 'UNKNOWN';
}

function isNotFoundCode(code: string): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function reportAnnotationReadError(stage: string, error: unknown): void {
  const code = errorCodeOf(error);
  annotationDiagnostics.publish({ stage, code });
  process.emitWarning(`Agy annotation 读取异常（${code}），已回退使用摘要标题`, {
    code: 'AGY_ANNOTATION_READ',
  });
}

function getOrCreateProfileCache(profileKey: string): ProfileAnnotationCache {
  let cache = profileCaches.get(profileKey);
  if (!cache) {
    cache = {
      entries: new LRUCache<string, CachedAnnotationEntry>({
        max: ANNOTATION_ENTRIES_PER_PROFILE_MAX,
      }),
      generations: new LRUCache<string, number>({
        max: ANNOTATION_ENTRIES_PER_PROFILE_MAX,
      }),
      dirChecked: false,
      dirMissing: false,
    };
    profileCaches.set(profileKey, cache);
  }
  return cache;
}

function getEntryGeneration(cache: ProfileAnnotationCache, nativeId: string): number {
  return cache.generations.get(nativeId) ?? 0;
}

function bumpEntryGeneration(cache: ProfileAnnotationCache, nativeId: string): number {
  const next = (cache.generations.get(nativeId) ?? 0) + 1;
  cache.generations.set(nativeId, next);
  return next;
}

function parseAnnotationTitle(raw: string): string | undefined {
  const match = /^\s*title\s*:\s*"((?:\\.|[^"\\])*)"/m.exec(raw);
  if (!match) return undefined;
  try {
    return JSON.parse('"' + match[1] + '"') as string;
  } catch {
    return match[1];
  }
}

export function isAnnotationProfileWatched(profile: string): boolean {
  return (watchedProfileCounts.get(normalizeProfile(profile)) ?? 0) > 0;
}

/**
 * Mark a profile as actively watched by `observeAgyFiles`. Watcher events drive
 * immediate cache invalidation and generation bumps, while filesystem metadata
 * (`dev/ino/size/mtimeNs/ctimeNs`) remains the single source of truth so rapid
 * back-to-back writes or coalesced chokidar events never serve stale titles.
 */
export function registerAnnotationProfileWatch(profile: string): () => void {
  const key = normalizeProfile(profile);
  watchedProfileCounts.set(key, (watchedProfileCounts.get(key) ?? 0) + 1);
  profileCaches.delete(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (watchedProfileCounts.get(key) ?? 1) - 1;
    if (next <= 0) watchedProfileCounts.delete(key);
    else watchedProfileCounts.set(key, next);
  };
}

/**
 * Invalidate one session's cached annotation title (called by `watch.ts` on
 * `add`/`change`/`unlink` of `annotations/<id>.pbtxt`).
 */
export function invalidateAnnotationTitle(
  profile: string,
  nativeId: string,
  event?: 'add' | 'change' | 'unlink',
): void {
  const cache = profileCaches.get(normalizeProfile(profile));
  if (!cache) return;
  bumpEntryGeneration(cache, nativeId);
  if (event === 'unlink') {
    cache.entries.set(nativeId, { exists: false });
    cache.presentIds?.delete(nativeId);
    return;
  }
  cache.entries.delete(nativeId);
  if (event === 'add') {
    cache.dirMissing = false;
    cache.presentIds?.add(nativeId);
  }
}

/** Drop all cached annotation entries for one profile (or all profiles when omitted). */
export function invalidateAnnotationCache(profile?: string): void {
  if (profile === undefined) {
    profileCaches.clear();
    return;
  }
  profileCaches.delete(normalizeProfile(profile));
}

export function getAnnotationCacheStats(profile: string): {
  entries: number;
  watched: boolean;
  presentCount: number;
} {
  const key = normalizeProfile(profile);
  const cache = profileCaches.get(key);
  return {
    entries: cache?.entries.size ?? 0,
    watched: (watchedProfileCounts.get(key) ?? 0) > 0,
    presentCount: cache?.presentIds?.size ?? 0,
  };
}

/**
 * Synchronize the `annotations/` directory snapshot before a bulk listing.
 * - Uses 1 `stat(annotationsDir)` syscall; if the directory is missing, every
 *   session hits the negative cache with 0 further syscalls.
 * - Only runs `readdir` when the directory's `(dev, ino, mtimeNs, ctimeNs)`
 *   changed (or on first inspection), populating `presentIds` so absent `.pbtxt`
 *   files are negatively cached in O(1) without touching the filesystem.
 */
export async function syncAnnotationDirectory(profile: string): Promise<void> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);

  const dirPath = join(profile, 'annotations');
  let dirInfo;
  try {
    dirInfo = await stat(dirPath, { bigint: true });
  } catch (error) {
    const code = errorCodeOf(error);
    if (isNotFoundCode(code)) {
      cache.dirChecked = true;
      cache.dirMissing = true;
      cache.dirDev = undefined;
      cache.dirIno = undefined;
      cache.dirMtimeNs = undefined;
      cache.dirCtimeNs = undefined;
      cache.presentIds = undefined;
      cache.entries.clear();
      return;
    }
    reportAnnotationReadError('stat-dir', error);
    cache.dirChecked = false;
    cache.presentIds = undefined;
    return;
  }

  if (!dirInfo.isDirectory()) {
    cache.dirChecked = true;
    cache.dirMissing = true;
    cache.presentIds = undefined;
    cache.entries.clear();
    return;
  }

  const unchanged =
    cache.dirChecked &&
    !cache.dirMissing &&
    cache.dirDev === dirInfo.dev &&
    cache.dirIno === dirInfo.ino &&
    cache.dirMtimeNs === dirInfo.mtimeNs &&
    cache.dirCtimeNs === dirInfo.ctimeNs;
  if (unchanged) return;

  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch (error) {
    const code = errorCodeOf(error);
    if (isNotFoundCode(code)) {
      cache.dirChecked = true;
      cache.dirMissing = true;
      cache.presentIds = undefined;
      cache.entries.clear();
      return;
    }
    reportAnnotationReadError('readdir', error);
    cache.dirChecked = false;
    cache.presentIds = undefined;
    return;
  }

  const nextPresent = new Set<string>();
  for (const name of names) {
    if (name.endsWith(ANNOTATION_FILE_SUFFIX)) {
      nextPresent.add(name.slice(0, -ANNOTATION_FILE_SUFFIX.length));
    }
  }

  const prevPresent = cache.presentIds;
  if (prevPresent) {
    for (const id of prevPresent) {
      if (!nextPresent.has(id)) {
        bumpEntryGeneration(cache, id);
        cache.entries.set(id, { exists: false });
      }
    }
    for (const id of nextPresent) {
      if (!prevPresent.has(id)) {
        bumpEntryGeneration(cache, id);
        cache.entries.delete(id);
      }
    }
  } else {
    cache.entries.clear();
  }

  cache.dirChecked = true;
  cache.dirMissing = false;
  cache.dirDev = dirInfo.dev;
  cache.dirIno = dirInfo.ino;
  cache.dirMtimeNs = dirInfo.mtimeNs;
  cache.dirCtimeNs = dirInfo.ctimeNs;
  cache.presentIds = nextPresent;
}

async function readSingleAnnotationTitle(
  profile: string,
  profileKey: string,
  cache: ProfileAnnotationCache,
  nativeId: string,
  allowRetry = true,
): Promise<string | undefined> {
  const genBefore = getEntryGeneration(cache, nativeId);
  const cached = cache.entries.get(nativeId);
  const filePath = join(profile, 'annotations', nativeId + ANNOTATION_FILE_SUFFIX);

  let info;
  try {
    info = statSync(filePath, { bigint: true });
  } catch (error) {
    const code = errorCodeOf(error);
    if (isNotFoundCode(code)) {
      if (
        profileCaches.get(profileKey) === cache &&
        getEntryGeneration(cache, nativeId) === genBefore
      ) {
        cache.entries.set(nativeId, { exists: false });
        cache.presentIds?.delete(nativeId);
      }
      return undefined;
    }
    // Unexpected I/O error (e.g., EACCES): report explicitly and never poison negative cache.
    if (profileCaches.get(profileKey) === cache) {
      cache.entries.delete(nativeId);
    }
    reportAnnotationReadError('stat-file', error);
    return undefined;
  }

  if (!info.isFile()) {
    if (
      profileCaches.get(profileKey) === cache &&
      getEntryGeneration(cache, nativeId) === genBefore
    ) {
      cache.entries.set(nativeId, { exists: false });
    }
    return undefined;
  }

  if (
    cached &&
    cached.exists &&
    cached.ino === info.ino &&
    cached.size === info.size &&
    cached.mtimeNs === info.mtimeNs &&
    cached.ctimeNs === info.ctimeNs
  ) {
    return cached.title;
  }

  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = errorCodeOf(error);
    if (isNotFoundCode(code)) {
      if (
        profileCaches.get(profileKey) === cache &&
        getEntryGeneration(cache, nativeId) === genBefore
      ) {
        cache.entries.set(nativeId, { exists: false });
        cache.presentIds?.delete(nativeId);
      }
      return undefined;
    }
    if (profileCaches.get(profileKey) === cache) {
      cache.entries.delete(nativeId);
    }
    reportAnnotationReadError('read-file', error);
    return undefined;
  }

  const title = parseAnnotationTitle(raw);
  const currentCache = profileCaches.get(profileKey);
  if (currentCache !== cache || getEntryGeneration(cache, nativeId) !== genBefore) {
    // A concurrent watcher invalidation or directory change raced with our read:
    // never store stale data; perform one fresh reread to return the latest title.
    if (allowRetry) {
      const latestCache = getOrCreateProfileCache(profileKey);
      return readSingleAnnotationTitle(profile, profileKey, latestCache, nativeId, false);
    }
    return title;
  }

  cache.entries.set(nativeId, {
    exists: true,
    title,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  });
  cache.presentIds?.add(nativeId);
  return title;
}

/**
 * Batch-read annotation titles for a list of sessions in one profile.
 * - Syncs `annotations/` with 1 `stat()` call so absent `.pbtxt` files resolve
 *   in O(1) from negative cache with 0 per-file syscalls.
 * - Validates every present `.pbtxt` against `(ino, size, mtimeNs, ctimeNs)` so
 *   rapid back-to-back writes and same-mtime in-place rewrites never return stale
 *   titles; metadata hits resolve synchronously without libuv queue hops and only
 *   changed/uncached files perform async `readFile`.
 */
export async function readCachedAnnotationTitles(
  profile: string,
  nativeIds: readonly string[],
  concurrency: number,
): Promise<Array<string | undefined>> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);
  await syncAnnotationDirectory(profile);

  const results = new Array<string | undefined>(nativeIds.length);
  if (cache.dirChecked && cache.dirMissing) return results;

  const needReadIndices: number[] = [];
  const presentIds = cache.presentIds;
  const annDir = join(profile, 'annotations');
  for (let i = 0; i < nativeIds.length; i++) {
    const nativeId = nativeIds[i];
    if (presentIds && !presentIds.has(nativeId)) {
      if (!cache.entries.has(nativeId)) cache.entries.set(nativeId, { exists: false });
      continue;
    }
    const cached = cache.entries.get(nativeId);
    if (cached && cached.exists) {
      try {
        const info = statSync(join(annDir, nativeId + ANNOTATION_FILE_SUFFIX), { bigint: true });
        if (
          info.isFile() &&
          cached.ino === info.ino &&
          cached.size === info.size &&
          cached.mtimeNs === info.mtimeNs &&
          cached.ctimeNs === info.ctimeNs
        ) {
          results[i] = cached.title;
          continue;
        }
      } catch (error) {
        const code = errorCodeOf(error);
        if (isNotFoundCode(code)) {
          cache.entries.set(nativeId, { exists: false });
          cache.presentIds?.delete(nativeId);
          continue;
        }
        cache.entries.delete(nativeId);
        reportAnnotationReadError('stat-file', error);
        continue;
      }
    }
    needReadIndices.push(i);
  }

  if (needReadIndices.length === 0) return results;

  let next = 0;
  const workerCount = Math.max(1, Math.min(concurrency, needReadIndices.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < needReadIndices.length) {
        const idx = needReadIndices[next++];
        results[idx] = await readSingleAnnotationTitle(profile, key, cache, nativeIds[idx]);
      }
    }),
  );
  return results;
}

/**
 * Read one session's optional `annotations/<nativeId>.pbtxt` title using
 * `(ino, size, mtimeNs, ctimeNs)` + ENOENT negative caching.
 */
export async function readCachedAnnotationTitle(
  profile: string,
  nativeId: string,
  options?: { directorySynced?: boolean },
): Promise<string | undefined> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);

  if (options?.directorySynced) {
    if (cache.dirChecked && cache.dirMissing) return undefined;
    if (cache.presentIds && !cache.presentIds.has(nativeId)) {
      if (!cache.entries.has(nativeId)) cache.entries.set(nativeId, { exists: false });
      return undefined;
    }
  }

  return readSingleAnnotationTitle(profile, key, cache, nativeId);
}

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';

const ANNOTATION_PROFILE_CACHE_MAX = 16;
const ANNOTATION_ENTRIES_PER_PROFILE_MAX = 8192;
const ANNOTATION_FILE_SUFFIX = '.pbtxt';

interface CachedAnnotationEntry {
  exists: boolean;
  title?: string;
  mtimeNs?: bigint;
  size?: bigint;
}

interface ProfileAnnotationCache {
  entries: LRUCache<string, CachedAnnotationEntry>;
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

function getOrCreateProfileCache(profileKey: string): ProfileAnnotationCache {
  let cache = profileCaches.get(profileKey);
  if (!cache) {
    cache = {
      entries: new LRUCache<string, CachedAnnotationEntry>({
        max: ANNOTATION_ENTRIES_PER_PROFILE_MAX,
      }),
      dirChecked: false,
      dirMissing: false,
    };
    profileCaches.set(profileKey, cache);
  }
  return cache;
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
 * Mark a profile as actively watched by `observeAgyFiles`. While watched,
 * `add`/`change`/`unlink` events drive exact cache invalidation, allowing
 * repeated `listStoredSessions` sweeps to avoid per-file disk stat/read calls.
 */
export function registerAnnotationProfileWatch(profile: string): () => void {
  const key = normalizeProfile(profile);
  watchedProfileCounts.set(key, (watchedProfileCounts.get(key) ?? 0) + 1);
  // Drop stale unwatched state so the first read under watch starts fresh.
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
 * - Only runs `readdir` when the directory's `dev/ino/mtimeNs/ctimeNs` changed
 *   (or on first inspection), populating `presentIds` so absent `.pbtxt` files
 *   are negatively cached in O(1) without touching the filesystem.
 */
export async function syncAnnotationDirectory(profile: string): Promise<void> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);
  const watched = (watchedProfileCounts.get(key) ?? 0) > 0;
  if (watched && cache.dirChecked) return;

  const dirPath = join(profile, 'annotations');
  let dirInfo;
  try {
    dirInfo = await stat(dirPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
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
    throw error;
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
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      cache.dirChecked = true;
      cache.dirMissing = true;
      cache.presentIds = undefined;
      cache.entries.clear();
      return;
    }
    throw error;
  }

  const nextPresent = new Set<string>();
  for (const name of names) {
    if (name.endsWith(ANNOTATION_FILE_SUFFIX)) {
      nextPresent.add(name.slice(0, -ANNOTATION_FILE_SUFFIX.length));
    }
  }

  // Evict negative entries for newly created files and positive entries for deleted files.
  const prevPresent = cache.presentIds;
  if (prevPresent) {
    for (const id of prevPresent) {
      if (!nextPresent.has(id)) cache.entries.set(id, { exists: false });
    }
    for (const id of nextPresent) {
      if (!prevPresent.has(id)) cache.entries.delete(id);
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

/**
 * Batch-read annotation titles for a list of sessions in one profile.
 * Resolves the profile path and syncs `annotations/` once, serves all watched
 * or negatively-cached entries synchronously in O(N) without Promise churn, and
 * only hits the filesystem concurrently for uncached/stale `.pbtxt` files.
 */
export async function readCachedAnnotationTitles(
  profile: string,
  nativeIds: readonly string[],
  concurrency: number,
): Promise<Array<string | undefined>> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);
  const watched = (watchedProfileCounts.get(key) ?? 0) > 0;
  await syncAnnotationDirectory(profile);

  const results = new Array<string | undefined>(nativeIds.length);
  if (cache.dirChecked && cache.dirMissing) return results;

  const missingIndices: number[] = [];
  const presentIds = cache.presentIds;
  for (let i = 0; i < nativeIds.length; i++) {
    const nativeId = nativeIds[i];
    if (presentIds && !presentIds.has(nativeId)) {
      if (!cache.entries.has(nativeId)) cache.entries.set(nativeId, { exists: false });
      continue;
    }
    const cached = cache.entries.get(nativeId);
    if (watched && cached) {
      results[i] = cached.exists ? cached.title : undefined;
      continue;
    }
    missingIndices.push(i);
  }

  if (missingIndices.length === 0) return results;

  let next = 0;
  const workerCount = Math.max(1, Math.min(concurrency, missingIndices.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < missingIndices.length) {
        const idx = missingIndices[next++];
        results[idx] = await readSingleAnnotationTitle(profile, cache, nativeIds[idx]);
      }
    }),
  );
  return results;
}

async function readSingleAnnotationTitle(
  profile: string,
  cache: ProfileAnnotationCache,
  nativeId: string,
): Promise<string | undefined> {
  const cached = cache.entries.get(nativeId);
  const filePath = join(profile, 'annotations', nativeId + ANNOTATION_FILE_SUFFIX);
  let info;
  try {
    info = await stat(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      cache.entries.set(nativeId, { exists: false });
      cache.presentIds?.delete(nativeId);
      return undefined;
    }
    return undefined;
  }

  if (!info.isFile()) {
    cache.entries.set(nativeId, { exists: false });
    return undefined;
  }

  if (cached && cached.exists && cached.mtimeNs === info.mtimeNs && cached.size === info.size) {
    return cached.title;
  }

  try {
    const raw = await readFile(filePath, 'utf8');
    const title = parseAnnotationTitle(raw);
    cache.entries.set(nativeId, {
      exists: true,
      title,
      mtimeNs: info.mtimeNs,
      size: info.size,
    });
    cache.presentIds?.add(nativeId);
    return title;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      cache.entries.set(nativeId, { exists: false });
      cache.presentIds?.delete(nativeId);
    }
    return undefined;
  }
}

/**
 * Read one session's optional `annotations/<nativeId>.pbtxt` title using
 * mtime + ENOENT negative caching.
 */
export async function readCachedAnnotationTitle(
  profile: string,
  nativeId: string,
  options?: { directorySynced?: boolean },
): Promise<string | undefined> {
  const key = normalizeProfile(profile);
  const cache = getOrCreateProfileCache(key);
  const watched = (watchedProfileCounts.get(key) ?? 0) > 0;

  if (options?.directorySynced || watched) {
    if (cache.dirChecked && cache.dirMissing) return undefined;
    if (cache.presentIds && !cache.presentIds.has(nativeId)) {
      if (!cache.entries.has(nativeId)) cache.entries.set(nativeId, { exists: false });
      return undefined;
    }
  }

  const cached = cache.entries.get(nativeId);
  if (watched && cached) {
    return cached.exists ? cached.title : undefined;
  }

  return readSingleAnnotationTitle(profile, cache, nativeId);
}

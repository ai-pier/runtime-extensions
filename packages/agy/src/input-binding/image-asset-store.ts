import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { readRegularFile } from '../local-file.ts';
import { safeCacheFileKey } from '../transcript-turn-index.ts';
import {
  detectRasterMediaType,
  normalizeRelativeLocator,
  type ImageAssetRootKind,
} from './image-keys.ts';

export const imageAssetDiagnostics = channel('ai-pier.agy.image-assets');

export const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
export const IMAGE_INDEX_VERSION = 1;
const IMAGE_INDEX_CACHE_MAX = 256;
const IMAGE_INDEX_CACHE_TTL_MS = 15 * 60_000;
const MAX_ASSETS_PER_SESSION = 1024;

const assetRecordSchema = z.object({
  assetId: z.string().regex(/^[a-f0-9]{64}$/),
  rootKind: z.enum(['brain', 'sidecar-upload']),
  relativePath: z.string().min(1),
  normalizedPath: z.string().min(1),
  canonicalPath: z.string().optional(),
  name: z.string().min(1),
  mediaType: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  uploadId: z.string().optional(),
  ordinal: z.number().int().nonnegative().optional(),
  origin: z.enum(['upload', 'native-history']),
  nativeVersion: z.string().optional(),
  createdAtMs: z.number().finite(),
});

const syncedTranscriptSchema = z.object({
  dev: z.string(),
  ino: z.string(),
  size: z.number().int().nonnegative(),
  mtimeNs: z.string(),
});

const persistedIndexSchema = z.object({
  version: z.literal(IMAGE_INDEX_VERSION),
  profileKey: z.string().min(1),
  nativeId: z.string().min(1),
  syncedTranscript: syncedTranscriptSchema.optional(),
  assets: z.record(z.string(), assetRecordSchema),
  legacyV1Keys: z.record(z.string(), z.string()),
});

export type PersistedImageAssetRecord = z.infer<typeof assetRecordSchema>;
export type PersistedImageAssetIndex = z.infer<typeof persistedIndexSchema>;

export interface CachedAssetIndex {
  diskRevision: string;
  index: PersistedImageAssetIndex;
  byPath: Map<string, string>;
}

export interface AllowedImageRoots {
  brainRoot?: string;
  sidecarRoots: string[];
  allRoots: string[];
}

export const imageIndexCache = new LRUCache<string, CachedAssetIndex>({
  max: IMAGE_INDEX_CACHE_MAX,
  ttl: IMAGE_INDEX_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

export function imageCacheKeyOf(profile: string, nativeId: string): string {
  return `${resolve(profile)}\0${nativeId}`;
}

export function imageAssetIndexDiskPath(profile: string, nativeId: string): string {
  return join(
    resolve(profile),
    '.pier-cache',
    'image-assets',
    `${safeCacheFileKey(nativeId)}.json`,
  );
}

export function assetErrorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

export function throwImageUnavailable(): never {
  throw new PierError('image_unavailable', '该原生会话的图片已不可用。', 404);
}

export function throwImageTooLarge(): never {
  throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
}

export function isSafeRelativeWithinRoot(rel: string): boolean {
  return (
    Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
  );
}

export async function resolveAllowedRootPaths(
  profile: string,
  nativeId: string,
  extraAllowedRoots: readonly string[],
): Promise<AllowedImageRoots> {
  const brainCandidate = join(resolve(profile), 'brain', nativeId);
  const [brainRoot, ...sidecarRaw] = await Promise.all([
    realpath(brainCandidate).catch(() => undefined),
    ...extraAllowedRoots.map((root) => realpath(root).catch(() => undefined)),
  ]);
  const sidecarRoots = sidecarRaw.filter((root): root is string => Boolean(root));
  const allRoots = [...(brainRoot ? [brainRoot] : []), ...sidecarRoots];
  return { brainRoot, sidecarRoots, allRoots };
}

export function locateWithinAllowedRoots(
  canonicalFile: string,
  roots: Pick<AllowedImageRoots, 'brainRoot' | 'sidecarRoots'>,
): { rootKind: ImageAssetRootKind; relativePath: string } | undefined {
  if (roots.brainRoot) {
    const rel = relative(roots.brainRoot, canonicalFile);
    if (isSafeRelativeWithinRoot(rel)) {
      return { rootKind: 'brain', relativePath: normalizeRelativeLocator(rel) };
    }
  }
  for (const sidecarRoot of roots.sidecarRoots) {
    const rel = relative(sidecarRoot, canonicalFile);
    if (isSafeRelativeWithinRoot(rel)) {
      return { rootKind: 'sidecar-upload', relativePath: normalizeRelativeLocator(rel) };
    }
  }
  return undefined;
}

/**
 * Single validated file reader enforcing root confinement, regular file + O_NOFOLLOW,
 * size <= 24 MiB, passive raster magic bytes, and optional SHA-256 verification.
 */
export async function readValidatedImageFile(input: {
  filePath: string;
  allowedRoots: readonly string[];
  expectedSha256?: string;
}): Promise<Buffer> {
  if (!input.allowedRoots.length) throwImageUnavailable();
  const bytes = await readRegularFile(
    input.filePath,
    MAX_IMAGE_BYTES,
    throwImageUnavailable,
    throwImageTooLarge,
    (canonical) =>
      input.allowedRoots.some((root) => {
        const rel = relative(root, canonical);
        return isSafeRelativeWithinRoot(rel);
      }),
  );
  if (!detectRasterMediaType(bytes)) {
    throw new PierError('image_format', '此原图不是受支持的栅格图像。', 415);
  }
  if (input.expectedSha256) {
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== input.expectedSha256) {
      throwImageUnavailable();
    }
  }
  return bytes;
}

export function resolveRecordCandidatePaths(
  record: PersistedImageAssetRecord,
  roots: Pick<AllowedImageRoots, 'brainRoot' | 'sidecarRoots'>,
): string[] {
  const safeRel = normalizeRelativeLocator(record.relativePath);
  if (!safeRel || safeRel.startsWith('../') || safeRel.includes('/../') || safeRel === '..') {
    return [];
  }
  const relPlatform = safeRel.split('/').join(sep);
  if (record.rootKind === 'brain') {
    return roots.brainRoot ? [join(roots.brainRoot, relPlatform)] : [];
  }
  return roots.sidecarRoots.map((root) => join(root, relPlatform));
}

export async function readAssetRecordBytes(
  record: PersistedImageAssetRecord,
  roots: AllowedImageRoots,
): Promise<Buffer> {
  const candidates = resolveRecordCandidatePaths(record, roots);
  for (const candidate of candidates) {
    try {
      return await readValidatedImageFile({
        filePath: candidate,
        allowedRoots: roots.allRoots,
        ...(record.sha256 && { expectedSha256: record.sha256 }),
      });
    } catch (error) {
      if (error instanceof PierError && error.code === 'image_unavailable') {
        continue;
      }
      throw error;
    }
  }
  throwImageUnavailable();
}

function rebuildPathLookup(index: PersistedImageAssetIndex): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const record of Object.values(index.assets)) {
    byPath.set(normalize(record.normalizedPath), record.assetId);
    if (record.canonicalPath) {
      byPath.set(normalize(record.canonicalPath), record.assetId);
    }
  }
  return byPath;
}

function emptyImageIndex(profile: string, nativeId: string): PersistedImageAssetIndex {
  return {
    version: IMAGE_INDEX_VERSION,
    profileKey: resolve(profile),
    nativeId,
    assets: {},
    legacyV1Keys: {},
  };
}

function trimIndexAssets(index: PersistedImageAssetIndex): void {
  const entries = Object.values(index.assets);
  if (entries.length <= MAX_ASSETS_PER_SESSION) return;
  entries.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const removeCount = entries.length - MAX_ASSETS_PER_SESSION;
  const removedIds = new Set<string>();
  for (let i = 0; i < removeCount; i++) {
    const item = entries[i];
    delete index.assets[item.assetId];
    removedIds.add(item.assetId);
  }
  for (const [legacyKey, targetId] of Object.entries(index.legacyV1Keys)) {
    if (removedIds.has(targetId)) delete index.legacyV1Keys[legacyKey];
  }
}

async function readDiskIndexRevision(diskPath: string): Promise<string> {
  try {
    const st = await stat(diskPath, { bigint: true });
    if (!st.isFile()) return 'absent';
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (error) {
    const code = assetErrorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      imageAssetDiagnostics.publish({ stage: 'index-stat', code });
    }
    return 'absent';
  }
}

export async function loadImageAssetIndex(
  profile: string,
  nativeId: string,
): Promise<CachedAssetIndex> {
  const key = imageCacheKeyOf(profile, nativeId);
  const diskPath = imageAssetIndexDiskPath(profile, nativeId);
  const diskRevision = await readDiskIndexRevision(diskPath);
  const cached = imageIndexCache.get(key);
  if (cached && cached.diskRevision === diskRevision) return cached;
  let index = emptyImageIndex(profile, nativeId);
  if (diskRevision !== 'absent') {
    try {
      const raw = await readFile(diskPath, 'utf8');
      const parsed = persistedIndexSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.nativeId === nativeId) {
        index = parsed.data;
      } else {
        imageAssetDiagnostics.publish({ stage: 'index-parse', code: 'invalid_schema' });
      }
    } catch (error) {
      const code = assetErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        imageAssetDiagnostics.publish({ stage: 'index-load', code });
      }
    }
  }
  const entry: CachedAssetIndex = {
    diskRevision,
    index,
    byPath: rebuildPathLookup(index),
  };
  imageIndexCache.set(key, entry);
  return entry;
}

export async function saveImageAssetIndex(
  profile: string,
  nativeId: string,
  index: PersistedImageAssetIndex,
): Promise<CachedAssetIndex> {
  trimIndexAssets(index);
  const diskPath = imageAssetIndexDiskPath(profile, nativeId);
  const tmpPath = `${diskPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await mkdir(dirname(diskPath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmpPath, JSON.stringify(index), { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, diskPath);
  } catch (error) {
    await unlink(tmpPath).catch((cleanupError: unknown) => {
      if (assetErrorCode(cleanupError) !== 'ENOENT') {
        imageAssetDiagnostics.publish({
          stage: 'index-save-cleanup',
          code: assetErrorCode(cleanupError),
        });
      }
    });
    throw error;
  }
  const diskRevision = await readDiskIndexRevision(diskPath);
  const entry: CachedAssetIndex = {
    diskRevision,
    index,
    byPath: rebuildPathLookup(index),
  };
  imageIndexCache.set(imageCacheKeyOf(profile, nativeId), entry);
  return entry;
}

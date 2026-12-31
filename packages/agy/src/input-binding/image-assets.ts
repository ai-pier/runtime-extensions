import { createHash } from 'node:crypto';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { basename, extname, join, normalize, resolve } from 'node:path';
import type { StoredImage, TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import type { SavedUpload } from '../app-input.ts';
import { parseTranscriptRecord } from '../transcript-stream.ts';
import { extractUserInput, pierAttachmentHeader } from './user-input-format.ts';
import {
  assetErrorCode,
  imageAssetDiagnostics,
  imageAssetIndexDiskPath,
  imageCacheKeyOf,
  imageIndexCache,
  loadImageAssetIndex,
  locateWithinAllowedRoots,
  MAX_IMAGE_BYTES,
  readAssetRecordBytes,
  readValidatedImageFile,
  resolveAllowedRootPaths,
  saveImageAssetIndex,
  throwImageTooLarge,
  throwImageUnavailable,
  type AllowedImageRoots,
  type CachedAssetIndex,
  type PersistedImageAssetIndex,
  type PersistedImageAssetRecord,
} from './image-asset-store.ts';
import {
  computeLegacyV1ImageKey,
  computeStableNativeImageKey,
  computeUploadedAssetId,
  isValidImageKey,
} from './image-keys.ts';

export {
  MAX_IMAGE_BYTES,
  imageAssetIndexDiskPath,
  readValidatedImageFile,
  type PersistedImageAssetIndex,
  type PersistedImageAssetRecord,
};

const SCAN_CHUNK_BYTES = 256 * 1024;
const MAX_SCAN_LINE_BYTES = 2 * 1024 * 1024;

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const stats = {
  directIndexHits: 0,
  coldHistoryScans: 0,
  legacyV1Hits: 0,
  commits: 0,
};

export function getImageAssetStats(): {
  entries: number;
  directIndexHits: number;
  coldHistoryScans: number;
  legacyV1Hits: number;
  commits: number;
} {
  return {
    entries: imageIndexCache.size,
    ...stats,
  };
}

export function clearImageAssetIndexCache(): void {
  imageIndexCache.clear();
  stats.directIndexHits = 0;
  stats.coldHistoryScans = 0;
  stats.legacyV1Hits = 0;
  stats.commits = 0;
}

export async function ensureImageAssetIndexLoaded(
  profile: string,
  nativeId: string,
): Promise<void> {
  await loadImageAssetIndex(profile, nativeId);
}

/**
 * Synchronous lookup used inside `transcript.ts` & `app-overlay.ts` after the
 * session's asset index has been hydrated into the bounded LRU.
 */
export function resolveRegisteredAssetIdSync(
  profile: string,
  nativeId: string,
  imgPath: string,
): string | undefined {
  const cached = imageIndexCache.peek(imageCacheKeyOf(profile, nativeId));
  if (!cached) return undefined;
  return cached.byPath.get(normalize(imgPath));
}

export interface CommitUploadedAssetsInput {
  profile: string;
  nativeId: string;
  uploads: readonly SavedUpload[];
  extraAllowedRoots?: readonly string[];
  now?: () => number;
}

/**
 * Commit newly saved upload files into the controlled asset index and confirm
 * each asset is readable under allowed roots BEFORE any native side-effect or
 * provisional UI reference is published.
 */
export async function commitUploadedImageAssets(
  input: CommitUploadedAssetsInput,
): Promise<SavedUpload[]> {
  const { profile, nativeId, uploads, extraAllowedRoots = [] } = input;
  if (!uploads.length) return [];
  const roots = await resolveAllowedRootPaths(profile, nativeId, extraAllowedRoots);
  if (!roots.allRoots.length) throwImageUnavailable();

  const profileCanonical = await realpath(resolve(profile)).catch(() => resolve(profile));
  const current = await loadImageAssetIndex(profile, nativeId);
  const nextIndex: PersistedImageAssetIndex = {
    ...current.index,
    profileKey: profileCanonical,
    assets: { ...current.index.assets },
    legacyV1Keys: { ...current.index.legacyV1Keys },
  };
  const nowMs = (input.now ?? Date.now)();
  const committed: SavedUpload[] = [];

  for (let idx = 0; idx < uploads.length; idx++) {
    const upload = uploads[idx];
    const ordinal = upload.ordinal ?? idx;
    const uploadId = upload.uploadId || basename(upload.path || upload.name);
    const canonicalFile = await realpath(upload.path).catch(() => throwImageUnavailable());
    const located = locateWithinAllowedRoots(canonicalFile, roots);
    if (!located) throwImageUnavailable();

    const bytes = await readValidatedImageFile({
      filePath: canonicalFile,
      allowedRoots: roots.allRoots,
      ...(upload.sha256 && { expectedSha256: upload.sha256 }),
    });
    const sha256 = upload.sha256 ?? createHash('sha256').update(bytes).digest('hex');
    const assetId = computeUploadedAssetId({
      profileKey: profileCanonical,
      nativeId,
      rootKind: located.rootKind,
      relativePath: located.relativePath,
      uploadId,
      ordinal,
      sha256,
    });
    nextIndex.assets[assetId] = {
      assetId,
      rootKind: located.rootKind,
      relativePath: located.relativePath,
      normalizedPath: normalize(upload.path),
      canonicalPath: canonicalFile,
      name: upload.name,
      mediaType: upload.mediaType,
      size: bytes.length,
      sha256,
      uploadId,
      ordinal,
      origin: 'upload',
      createdAtMs: nowMs,
    };
    committed.push({
      ...upload,
      assetId,
      uploadId,
      ordinal,
      size: bytes.length,
      sha256,
    });
  }

  const saved = await saveImageAssetIndex(profile, nativeId, nextIndex);
  for (const item of committed) {
    if (!item.assetId || !saved.index.assets[item.assetId]) {
      throwImageUnavailable();
    }
  }
  stats.commits += committed.length;
  return committed;
}

/**
 * Remove staged upload asset records ONLY after an explicit pre-delivery or
 * confirmed native rejection. Never call on `delivery_unknown`.
 */
export async function rollbackUploadedImageAssets(
  profile: string,
  nativeId: string,
  uploads: readonly SavedUpload[],
): Promise<void> {
  const assetIds = uploads.map((item) => item.assetId).filter((id): id is string => Boolean(id));
  if (!assetIds.length) return;
  const current = await loadImageAssetIndex(profile, nativeId);
  const nextAssets = { ...current.index.assets };
  let mutated = false;
  for (const assetId of assetIds) {
    if (nextAssets[assetId]) {
      delete nextAssets[assetId];
      mutated = true;
    }
  }
  if (!mutated) return;
  await saveImageAssetIndex(profile, nativeId, { ...current.index, assets: nextAssets });
}

const B_USER_INPUT = Buffer.from('USER_INPUT');
const B_USER_EXPLICIT = Buffer.from('USER_EXPLICIT');
const B_ADDITIONAL_META = Buffer.from('ADDITIONAL_METADATA');
const B_PIER_HEADER = Buffer.from(pierAttachmentHeader);

function lineMayContainUserImage(lineBuf: Buffer): boolean {
  if (lineBuf.indexOf(B_USER_INPUT) === -1 && lineBuf.indexOf(B_USER_EXPLICIT) === -1) {
    return false;
  }
  return lineBuf.indexOf(B_ADDITIONAL_META) !== -1 || lineBuf.indexOf(B_PIER_HEADER) !== -1;
}

function isBlankBuffer(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) return false;
  }
  return true;
}

/**
 * Lightweight streaming image-only scanner for cold native history images.
 * Skips all PLANNER_RESPONSE and GENERIC tool lines so indexing a 20 MiB
 * transcript never materializes a full `TranscriptSnapshot`.
 */
async function syncNativeHistoryImageIndex(
  profile: string,
  nativeId: string,
  current: CachedAssetIndex,
  roots: AllowedImageRoots,
): Promise<CachedAssetIndex> {
  const transcriptPath = join(
    resolve(profile),
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let handle: FileHandle;
  try {
    handle = await open(transcriptPath, 'r');
  } catch (error) {
    const code = assetErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return current;
    throw error;
  }

  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return current;
    const synced = current.index.syncedTranscript;
    if (
      synced &&
      synced.dev === info.dev.toString() &&
      synced.ino === info.ino.toString() &&
      synced.size === Number(info.size) &&
      synced.mtimeNs === info.mtimeNs.toString()
    ) {
      return current;
    }

    stats.coldHistoryScans += 1;
    const nextAssets: Record<string, PersistedImageAssetRecord> = { ...current.index.assets };
    const nextLegacyV1: Record<string, string> = { ...current.index.legacyV1Keys };
    const byPath = new Map(current.byPath);
    const totalBytes = Number(info.size);
    const buf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, totalBytes));
    let pos = 0;
    let carry: Buffer[] = [];
    let carryBytes = 0;
    let rowIndex = 0;
    const foundImages: Array<{ turnId: string; imgPath: string }> = [];

    const processLine = (rawLine: Buffer) => {
      if (isBlankBuffer(rawLine)) return;
      const idx = rowIndex;
      rowIndex += 1;
      if (!lineMayContainUserImage(rawLine)) return;
      const parsed = parseTranscriptRecord(rawLine.toString('utf8'));
      if (!parsed || typeof parsed.content !== 'string') return;
      const stepIndex = typeof parsed.step_index === 'number' ? parsed.step_index : idx;
      const turnId = `turn-${stepIndex}`;
      const { uploadedImages } = extractUserInput(parsed.content);
      for (const imgPath of uploadedImages) {
        foundImages.push({ turnId, imgPath });
      }
    };

    while (pos < totalBytes) {
      const toRead = Math.min(buf.length, totalBytes - pos);
      const { bytesRead } = await handle.read(buf, 0, toRead, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const slice = buf.subarray(0, bytesRead);
      let cursor = 0;
      while (cursor < slice.length) {
        const nl = slice.indexOf(0x0a, cursor);
        if (nl === -1) break;
        const seg = slice.subarray(cursor, nl);
        if (carry.length > 0) {
          if (carryBytes + seg.length <= MAX_SCAN_LINE_BYTES) {
            processLine(Buffer.concat([...carry, seg], carryBytes + seg.length));
          }
          carry = [];
          carryBytes = 0;
        } else if (seg.length > 0 && seg.length <= MAX_SCAN_LINE_BYTES) {
          processLine(seg);
        }
        cursor = nl + 1;
      }
      if (cursor < slice.length) {
        const rem = slice.subarray(cursor);
        if (carryBytes + rem.length <= MAX_SCAN_LINE_BYTES) {
          carry.push(Buffer.from(rem));
          carryBytes += rem.length;
        } else {
          carry = [];
          carryBytes = MAX_SCAN_LINE_BYTES + 1;
        }
      }
    }
    if (carry.length > 0 && carryBytes <= MAX_SCAN_LINE_BYTES) {
      processLine(Buffer.concat(carry, carryBytes));
    }

    const nowMs = Date.now();
    for (const { turnId, imgPath } of foundImages) {
      const normalized = normalize(imgPath);
      let targetAssetId = byPath.get(normalized);
      if (!targetAssetId) {
        const canonicalFile = await realpath(normalized).catch(() => undefined);
        if (!canonicalFile) continue;
        const located = locateWithinAllowedRoots(canonicalFile, roots);
        if (!located) continue;
        const st = await stat(canonicalFile).catch(() => undefined);
        if (!st?.isFile() || st.size === 0) continue;
        targetAssetId =
          byPath.get(canonicalFile) ?? computeStableNativeImageKey(nativeId, normalized);
        if (!nextAssets[targetAssetId]) {
          const name = basename(normalized) || '图片';
          const mediaType = IMAGE_MEDIA_TYPES[extname(normalized).toLowerCase()] ?? 'image/png';
          nextAssets[targetAssetId] = {
            assetId: targetAssetId,
            rootKind: located.rootKind,
            relativePath: located.relativePath,
            normalizedPath: normalized,
            canonicalPath: canonicalFile,
            name,
            mediaType,
            size: st.size,
            origin: 'native-history',
            nativeVersion: turnId,
            createdAtMs: nowMs,
          };
        }
        byPath.set(normalized, targetAssetId);
        byPath.set(canonicalFile, targetAssetId);
      }
      const legacyKey = computeLegacyV1ImageKey(nativeId, turnId, imgPath);
      if (legacyKey !== targetAssetId) {
        nextLegacyV1[legacyKey] = targetAssetId;
      }
    }

    return await saveImageAssetIndex(profile, nativeId, {
      ...current.index,
      syncedTranscript: {
        dev: info.dev.toString(),
        ino: info.ino.toString(),
        size: totalBytes,
        mtimeNs: info.mtimeNs.toString(),
      },
      assets: nextAssets,
      legacyV1Keys: nextLegacyV1,
    });
  } finally {
    await handle.close();
  }
}

/**
 * Single versioned legacy v1 compatibility resolver for indexed assets.
 * Exit criteria: remove once `getImageAssetStats().legacyV1Hits` stays at 0
 * after the rollout window closes.
 */
function resolveLegacyV1AssetRecord(
  index: PersistedImageAssetIndex,
  key: string,
): PersistedImageAssetRecord | undefined {
  const targetAssetId = index.legacyV1Keys[key];
  if (!targetAssetId) return undefined;
  const record = index.assets[targetAssetId];
  if (!record) return undefined;
  stats.legacyV1Hits += 1;
  imageAssetDiagnostics.publish({ stage: 'legacy-key-hit', version: 'v1' });
  return record;
}

/**
 * Single versioned legacy v1 compatibility resolver when reading against an
 * in-memory `TranscriptSnapshot` (e.g. `readStoredImage`).
 */
export function resolveLegacyV1ImageFromSnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  key: string,
): StoredImage | undefined {
  for (const message of snapshot.messages) {
    if (message.presentation?.kind !== 'attachment' || !message.presentation.imageKey) continue;
    if (!message.turnId) continue;
    const stored = snapshot.images.get(message.presentation.imageKey);
    if (!stored?.path) continue;
    if (computeLegacyV1ImageKey(nativeId, message.turnId, stored.path) === key) {
      stats.legacyV1Hits += 1;
      imageAssetDiagnostics.publish({ stage: 'legacy-key-hit', version: 'v1' });
      return stored;
    }
  }
  return undefined;
}

export interface ReadSessionImageByKeyInput {
  profile: string;
  nativeId: string;
  key: string;
  extraAllowedRoots?: readonly string[];
  peekLiveImage?: (key: string) => StoredImage | undefined;
}

/**
 * Direct O(1) controlled-index image read for `agy-app` without rebuilding the
 * full transcript snapshot. Hydrates cold native history images via streaming
 * user-input scan only when the transcript changed since last index sync.
 */
export async function readSessionImageByKey(
  input: ReadSessionImageByKeyInput,
): Promise<Uint8Array> {
  const { profile, nativeId, key, extraAllowedRoots = [], peekLiveImage } = input;
  if (!isValidImageKey(key)) throwImageUnavailable();

  const roots = await resolveAllowedRootPaths(profile, nativeId, extraAllowedRoots);
  let loaded = await loadImageAssetIndex(profile, nativeId);

  const direct = loaded.index.assets[key];
  if (direct) {
    stats.directIndexHits += 1;
    return readAssetRecordBytes(direct, roots);
  }

  const live = peekLiveImage?.(key);
  if (live) {
    if (live.base64) {
      const decoded = Buffer.from(live.base64, 'base64');
      if (!decoded.length) throwImageUnavailable();
      if (decoded.length > MAX_IMAGE_BYTES) throwImageTooLarge();
      return decoded;
    }
    if (live.path) {
      return readValidatedImageFile({ filePath: live.path, allowedRoots: roots.allRoots });
    }
  }

  const legacyHitBeforeSync = resolveLegacyV1AssetRecord(loaded.index, key);
  if (legacyHitBeforeSync) {
    return readAssetRecordBytes(legacyHitBeforeSync, roots);
  }

  loaded = await syncNativeHistoryImageIndex(profile, nativeId, loaded, roots);

  const afterSync = loaded.index.assets[key];
  if (afterSync) {
    stats.directIndexHits += 1;
    return readAssetRecordBytes(afterSync, roots);
  }

  const legacyHitAfterSync = resolveLegacyV1AssetRecord(loaded.index, key);
  if (legacyHitAfterSync) {
    return readAssetRecordBytes(legacyHitAfterSync, roots);
  }

  throwImageUnavailable();
}

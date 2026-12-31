import { createHash } from 'node:crypto';
import { normalize } from 'node:path';

/** Strict 64-lowercase-hex image asset key contract enforced across routes and adapters. */
export const IMAGE_KEY_PATTERN = /^[a-f0-9]{64}$/;

export type ImageAssetRootKind = 'brain' | 'sidecar-upload';

export interface UploadedAssetIdInput {
  /** Canonical profile scope binding this asset to one local runtime profile. */
  profileKey: string;
  nativeId: string;
  rootKind: ImageAssetRootKind;
  /** Root-relative path (POSIX-normalized) under `brain/<nativeId>` or sidecar uploads. */
  relativePath: string;
  uploadId: string;
  ordinal: number;
  /** SHA-256 hex digest of the persisted raster bytes. */
  sha256: string;
}

/** Synchronous resolver used during transcript projection to reuse committed stable assetIds. */
export type ImageKeyResolver = (imgPath: string) => string | undefined;

export function isValidImageKey(key: string): boolean {
  return IMAGE_KEY_PATTERN.test(key);
}

export function normalizeRelativeLocator(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Passive magic-byte inspection matching the daemon raster decoder allowlist
 * so non-image payloads are rejected before serving or indexing.
 */
export function detectRasterMediaType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 3) return undefined;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const gifHeader = Buffer.from(bytes.subarray(0, 6)).toString('ascii');
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12) {
    const riff = Buffer.from(bytes.subarray(0, 4)).toString('ascii');
    const webp = Buffer.from(bytes.subarray(8, 12)).toString('ascii');
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
    const ftyp = Buffer.from(bytes.subarray(4, 8)).toString('ascii');
    if (ftyp === 'ftyp' && (webp === 'avif' || webp === 'avis')) return 'image/avif';
  }
  return undefined;
}

/**
 * Compute a stable, turnId-free 64-hex `assetId` for an uploaded image.
 * Binds profile scope, native session, controlled relative locator, uploadId,
 * attachment ordinal, and content SHA-256 — never volatile pending/native turnIds.
 */
export function computeUploadedAssetId(input: UploadedAssetIdInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'agy-asset-v2',
        input.profileKey,
        input.nativeId,
        input.rootKind,
        normalizeRelativeLocator(input.relativePath),
        input.uploadId,
        input.ordinal,
        input.sha256,
      ]),
    )
    .digest('hex');
}

/**
 * Deterministic turnId-free 64-hex key for native-uploaded history images (and
 * pure in-memory projections without a pre-committed upload index).
 */
export function computeStableNativeImageKey(nativeId: string, imgPath: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['agy-input-v2', nativeId, 'input', normalize(imgPath)]))
    .digest('hex');
}

/**
 * Legacy v1 key derivation (included volatile `turnId`).
 * Strictly confined to the single versioned v1 read compatibility boundary.
 */
export function computeLegacyV1ImageKey(nativeId: string, turnId: string, imgPath: string): string {
  return createHash('sha256')
    .update(JSON.stringify([nativeId, turnId, 'input', imgPath]))
    .digest('hex');
}

/**
 * Stable 64-hex key for Agy CLI in-memory live base64 images before disk flush.
 * Binds session, request/turn scope, ordinal, and content fingerprint.
 */
export function computeCliLiveImageKey(
  nativeId: string,
  requestScope: string,
  ordinal: number,
  base64Data: string,
): string {
  const contentDigest = createHash('sha256').update(base64Data).digest('hex');
  return createHash('sha256')
    .update(JSON.stringify(['agy-cli-live-v2', nativeId, requestScope, ordinal, contentDigest]))
    .digest('hex');
}

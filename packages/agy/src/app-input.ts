import { randomUUID } from 'node:crypto';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PierError, type ReplyImage } from '@ai-pier/core';

const maxUploadImageBytes = 24 * 1024 * 1024;

const uploadExtensions: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export interface SavedUpload {
  path: string;
  name: string;
  mediaType: string;
}

export async function canonicalPath(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch {
    return resolve(dir);
  }
}

export async function saveUploadedImages(
  targetDir: string,
  images: readonly ReplyImage[],
): Promise<SavedUpload[]> {
  if (!images.length) return [];
  const decoded: Array<{ bytes: Buffer; mediaType: string; ext: string }> = [];
  for (const image of images) {
    const ext = uploadExtensions[image.mediaType];
    if (!ext) {
      throw new PierError('invalid_request', '不支持的图片格式。', 400);
    }
    const raw = typeof image.data === 'string' ? image.data.trim() : '';
    if (!raw || raw.length > Math.ceil(maxUploadImageBytes / 3) * 4 + 4) {
      throw new PierError('image_too_large', '上传的图片超过大小限制。', 413);
    }
    const bytes = Buffer.from(raw, 'base64');
    if (!bytes.length) {
      throw new PierError('invalid_request', '图片内容为空或格式无效。', 400);
    }
    if (bytes.length > maxUploadImageBytes) {
      throw new PierError('image_too_large', '上传的图片超过大小限制。', 413);
    }
    decoded.push({ bytes, mediaType: image.mediaType, ext });
  }

  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const saved: SavedUpload[] = [];
  try {
    const stamp = Date.now();
    for (let index = 0; index < decoded.length; index++) {
      const item = decoded[index];
      const name = `pier-${stamp}-${index}-${randomUUID().slice(0, 8)}${item.ext}`;
      const path = join(targetDir, name);
      await writeFile(path, item.bytes, { mode: 0o600 });
      saved.push({ path, name, mediaType: item.mediaType });
    }
    return saved;
  } catch (error) {
    await cleanupSavedUploads(saved);
    throw error;
  }
}

export async function cleanupSavedUploads(saved: readonly SavedUpload[]) {
  if (!saved.length) return;
  await Promise.allSettled(saved.map((item) => unlink(item.path)));
}

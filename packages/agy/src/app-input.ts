import { randomUUID } from 'node:crypto';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
  const resolved = resolve(dir);
  try {
    return await realpath(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      trailing.unshift(basename(current));
      current = parent;
      try {
        return join(await realpath(current), ...trailing);
      } catch {
        // Walk up until an existing ancestor can be canonicalized.
      }
    }
  }
}

export function isWithinDirectory(baseDir: string, targetDir: string): boolean {
  if (targetDir === baseDir) return true;
  const rel = relative(baseDir, targetDir);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function assertDirectoryWithinProject(cwd: string, projectCwd: string): Promise<void> {
  const [requestedDir, projectDir] = await Promise.all([
    canonicalPath(cwd),
    canonicalPath(projectCwd),
  ]);
  if (!isWithinDirectory(projectDir, requestedDir)) {
    throw new PierError(
      'invalid_directory',
      `Antigravity App Sidecar 当前绑定项目目录为 ${projectDir}，请在该目录或其子目录下新建会话。`,
      409,
      undefined,
      { boundCwd: projectDir },
    );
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

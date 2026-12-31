import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readlink, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { PierError, type ReplyImage } from '@ai-pier/core';
import { detectRasterMediaType } from './input-binding/image-keys.ts';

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
  uploadId?: string;
  ordinal?: number;
  size?: number;
  sha256?: string;
  assetId?: string;
}

const maxSymlinkDepth = 40;

function splitPathSegments(input: string): { root: string; segments: string[] } {
  const root = isAbsolute(input) ? parse(input).root : '';
  const body = root ? input.slice(root.length) : input;
  const segments = body.split(/[\\/]+/).filter(Boolean);
  return { root, segments };
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

export async function canonicalPath(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }

  const initial = splitPathSegments(dir);
  let current = initial.root || (await realpath(process.cwd()));
  const queue = [...initial.segments];
  let symlinkDepth = 0;

  while (queue.length > 0) {
    const segment = queue.shift()!;
    if (segment === '.') continue;
    if (segment === '..') {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, segment);
    try {
      const stats = await lstat(candidate);
      if (stats.isSymbolicLink()) {
        if (++symlinkDepth > maxSymlinkDepth) {
          throw Object.assign(new Error(`Too many levels of symbolic links: ${candidate}`), {
            code: 'ELOOP',
          });
        }
        const target = await readlink(candidate);
        const parsedTarget = splitPathSegments(target);
        if (parsedTarget.root) {
          current = parsedTarget.root;
        }
        queue.unshift(...parsedTarget.segments);
        continue;
      }
      current = candidate;
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error;
      current = candidate;
    }
  }

  return current;
}

export interface PathBoundaryOps {
  relative(from: string, to: string): string;
  isAbsolute(path: string): boolean;
  sep: string;
}

export function isWithinDirectory(
  baseDir: string,
  targetDir: string,
  pathOps: PathBoundaryOps = { relative, isAbsolute, sep },
): boolean {
  if (targetDir === baseDir) return true;
  const rel = pathOps.relative(baseDir, targetDir);
  return (
    rel === '' || (rel !== '..' && !rel.startsWith(`..${pathOps.sep}`) && !pathOps.isAbsolute(rel))
  );
}

export async function assertDirectoryWithinProject(
  cwd: string,
  projectCwd: string,
): Promise<string> {
  const projectDir = await canonicalPath(projectCwd);
  let requestedDir: string;
  try {
    requestedDir = await canonicalPath(cwd);
  } catch {
    throw new PierError(
      'invalid_directory',
      `Antigravity App Sidecar 当前绑定项目目录为 ${projectDir}，目标目录无法访问或包含无效符号链接。`,
      409,
      undefined,
      { boundCwd: projectDir },
    );
  }
  if (!isWithinDirectory(projectDir, requestedDir)) {
    throw new PierError(
      'invalid_directory',
      `Antigravity App Sidecar 当前绑定项目目录为 ${projectDir}，请在该目录或其子目录下新建会话。`,
      409,
      undefined,
      { boundCwd: projectDir },
    );
  }
  return requestedDir;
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
    if (!detectRasterMediaType(bytes)) {
      throw new PierError('invalid_request', '图片内容为空或格式无效。', 400);
    }
    decoded.push({ bytes, mediaType: image.mediaType, ext });
  }

  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const saved: SavedUpload[] = [];
  try {
    const stamp = Date.now();
    for (let index = 0; index < decoded.length; index++) {
      const item = decoded[index];
      const uploadId = randomUUID();
      const sha256 = createHash('sha256').update(item.bytes).digest('hex');
      const name = `pier-${stamp}-${index}-${uploadId.slice(0, 8)}${item.ext}`;
      const path = join(targetDir, name);
      const tmpPath = join(targetDir, `.${name}.${process.pid}.tmp`);
      try {
        await writeFile(tmpPath, item.bytes, { mode: 0o600 });
        await rename(tmpPath, path);
      } catch (writeError) {
        await unlink(tmpPath).catch((cleanupError: unknown) => {
          if (errnoCode(cleanupError) !== 'ENOENT') throw cleanupError;
        });
        throw writeError;
      }
      saved.push({
        path,
        name,
        mediaType: item.mediaType,
        uploadId,
        ordinal: index,
        size: item.bytes.length,
        sha256,
      });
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

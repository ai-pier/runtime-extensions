import { createHash } from 'node:crypto';
import { basename, isAbsolute, normalize } from 'node:path';
import { readRegularFile } from './local-file.ts';
import { fileURLToPath } from 'node:url';
import { PierError } from '@ai-pier/core';
import type { FullThread } from './protocol.ts';

type Item = FullThread['turns'][number]['items'][number];
type Source = 'viewed' | 'generated' | 'input';
type Asset = { file: string } | { base64: string };
interface ImageFact {
  key: string;
  name: string;
  source: Source;
  asset: Asset;
  index: number;
}
const maxBytes = 24 * 1024 * 1024;
function unavailable(): never {
  throw new PierError('image_unavailable', '该原生会话的图片已不可用。', 404);
}
function tooLarge(): never {
  throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
}
function pathOf(value: unknown) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return undefined;
  let path = value;
  if (value.startsWith('file:')) {
    try {
      path = fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  return isAbsolute(path) ? normalize(path) : undefined;
}
function inline(url: unknown): Asset | undefined {
  if (typeof url !== 'string') return undefined;
  const prefix = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i.exec(url);
  return prefix ? { base64: url.slice(prefix[0].length) } : undefined;
}
/** Only native typed image fields can grant a capability; tool arguments and chat text never grant file access. */
export function imagesOf(item: Item, turnId: string, threadId: string): ImageFact[] {
  const facts: ImageFact[] = [];
  // Codex legacy mode synthesizes item-N IDs that shift between thread/read (global),
  // thread/turns/list in-progress turns (per-turn), and unloaded rollouts (including reasoning).
  const syntheticItemId = /^item-\d+$/.test(item.id);
  function add(asset: Asset | undefined, name: string, source: Source, index = 0) {
    if (!asset) return;
    const locator =
      'file' in asset
        ? ['path', asset.file]
        : syntheticItemId
          ? ['inline', index, createHash('sha256').update(asset.base64).digest('hex')]
          : ['item', item.id, index];
    const key = createHash('sha256')
      .update(JSON.stringify([threadId, turnId, source, ...locator]))
      .digest('hex');
    facts.push({ key, name, source, asset, index });
  }
  const file = pathOf(item.type === 'imageView' ? item.path : item.savedPath);
  if (item.type === 'imageView' && file) add({ file }, basename(file), 'viewed');
  if (item.type === 'imageGeneration' && !item.failure && item.status === 'completed') {
    const native =
      typeof item.result === 'string' && item.result.length > 0
        ? (inline(item.result) ?? { base64: item.result })
        : undefined;
    add(native ?? (file ? { file } : undefined), file ? basename(file) : '生成图片', 'generated');
  }
  if (item.type === 'userMessage' && Array.isArray(item.content)) {
    item.content.forEach((c, index) => {
      if (c?.type === 'image') add(inline(c.url), '图片', 'input', index);
      if (c?.type === 'localImage') {
        const path = pathOf(c.path);
        if (path) add({ file: path }, basename(path), 'input', index);
      }
    });
  }
  const output =
    item.type === 'dynamicToolCall'
      ? item.contentItems
      : item.type === 'functionCallOutput'
        ? item.output
        : item.type === 'mcpToolCall' &&
            item.result &&
            typeof item.result === 'object' &&
            'content' in item.result
          ? item.result.content
          : undefined;
  if (Array.isArray(output)) {
    for (const [index, part] of output.entries()) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'inputImage' || part.type === 'input_image') {
        add(inline(part.imageUrl ?? part.image_url), '工具图片', 'viewed', index);
      } else if (
        part.type === 'image' &&
        typeof part.mimeType === 'string' &&
        ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'].includes(
          part.mimeType,
        ) &&
        typeof part.data === 'string'
      ) {
        add({ base64: part.data }, '工具图片', 'viewed', index);
      }
    }
  }
  return facts;
}
async function load(asset: Asset): Promise<Uint8Array> {
  if ('base64' in asset) {
    if (asset.base64.length > Math.ceil(maxBytes / 3) * 4) tooLarge();
    if (!asset.base64.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(asset.base64)) unavailable();
    const bytes = Buffer.from(asset.base64, 'base64');
    if (bytes.length > maxBytes) tooLarge();
    return bytes;
  }
  return readRegularFile(asset.file, maxBytes, unavailable, tooLarge);
}
export async function readNativeImage(t: FullThread, key: string) {
  for (const turn of t.turns)
    for (const item of turn.items) {
      const match = imagesOf(item, turn.id, t.id).find((f) => f.key === key);
      if (match) return load(match.asset);
    }
  return unavailable();
}

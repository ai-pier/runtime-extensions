import { createHash } from 'node:crypto';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { PierError } from '@ai-pier/core';
import { object, type Block } from './tool-step.ts';

export function claudeImages(block: Block, session: string, uuid: string, ordinal: number) {
  const result: { key: string; ordinal: number; data: string; mime: string; name: string }[] = [];
  const tool = block.type === 'tool_result' || String(block.type).endsWith('_tool_result');
  const parts = tool && Array.isArray(block.content) ? block.content.map(object) : [block];
  for (const [index, part] of parts.entries()) {
    const src = object(part.source);
    if (
      part.type !== 'image' ||
      src.type !== 'base64' ||
      typeof src.data !== 'string' ||
      typeof src.media_type !== 'string' ||
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(src.media_type)
    )
      continue;
    const key = createHash('sha256')
      .update(JSON.stringify([session, uuid, ordinal, index]))
      .digest('hex');
    const name =
      typeof part.title === 'string'
        ? part.title
        : typeof part.filename === 'string'
          ? part.filename
          : '图片';
    result.push({ key, ordinal: index, data: src.data, mime: src.media_type, name });
  }
  return result;
}
export function imageFromRows(rows: SessionMessage[], id: string, key: string): Uint8Array {
  for (const row of rows) {
    if (row.session_id !== id)
      throw new PierError('source_identity_mismatch', 'Claude 历史不属于这段会话', 502);
  }
  for (const row of rows) {
    const blocks = object(row.message).content;
    if (!Array.isArray(blocks)) continue;
    for (const [i, b] of blocks.entries()) {
      const fact = claudeImages(object(b), id, row.uuid, i).find((f) => f.key === key);
      if (!fact) continue;
      if (fact.data.length > Math.ceil((24 * 1024 * 1024) / 3) * 4)
        throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
      if (!fact.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(fact.data))
        throw new PierError('image_unavailable', '此原生图片数据不可用。', 404);
      return Buffer.from(fact.data, 'base64');
    }
  }
  throw new PierError('image_unavailable', '这段 Claude 会话中没有该图片。', 404);
}

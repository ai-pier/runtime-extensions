import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { readRegularFile } from './local-file.ts';
import type { FullThread } from './protocol.ts';

interface Ref {
  key: string;
  path: string;
  mode: 'regular' | 'wide';
  title: string;
}
type Part = { text: string } | { ref: Ref } | { unavailable: true };
const marker = /\uE200visualize\uE202([^\uE201]*)(\uE201|$)/gu;
const schema = z.object({
  path: z.string().max(4096).refine(isAbsolute),
  mode: z.enum(['', 'wide']).optional(),
  title: z.string().max(256).optional(),
});
export function visualizationParts(
  text: string,
  threadId: string,
  turnId: string,
  itemId: string,
): Part[] {
  if (!text.includes('\uE200visualize\uE202')) return [{ text }];
  // Codex legacy mode synthesizes item-N IDs that shift between live and persisted projections.
  const syntheticItemId = /^item-\d+$/.test(itemId);
  const parts: Part[] = [];
  let last = 0,
    index = 0;
  for (const match of text.matchAll(marker)) {
    const before = text.slice(last, match.index);
    if (before.trim()) parts.push({ text: before.trim() });
    let ref: Ref | undefined;
    if (match[2] && match[1].length <= 8192) {
      let value: unknown;
      try {
        value = JSON.parse(match[1]);
      } catch {}
      const decoded = schema.safeParse(value);
      if (decoded.success) {
        const v = decoded.data;
        ref = {
          key: createHash('sha256')
            .update(
              JSON.stringify(
                syntheticItemId
                  ? [threadId, turnId, 'path', index, v.path]
                  : [threadId, turnId, itemId, index, v.path],
              ),
            )
            .digest('hex'),
          path: v.path,
          mode: v.mode === 'wide' ? 'wide' : 'regular',
          title: v.title?.trim() || '可视化',
        };
      }
    }
    parts.push(ref ? { ref } : { unavailable: true });
    last = match.index + match[0].length;
    index++;
  }
  const tail = text.slice(last);
  if (tail.trim()) parts.push({ text: tail.trim() });
  return parts;
}
function unavailable(): never {
  throw new PierError('visualization_unavailable', '这段会话的可视化已不可用。', 404);
}
function tooLarge(): never {
  throw new PierError('visualization_too_large', '该可视化超过 1 MiB。', 413);
}
function isHtmlFile(name: string): boolean {
  return !!name && ['.html', '.htm'].includes(extname(name).toLowerCase());
}

function isPermittedCodexHomeViz(homeRoot: string, t: FullThread, path: string): boolean {
  const rel = relative(join(homeRoot, 'visualizations'), path);
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return false;
  const [year, month, day, owner, name, ...more] = rel.split(sep);
  const scoped = owner === t.id || (!!t.parentThreadId && owner === t.sessionId);
  return (
    !more.length &&
    /^\d{4}$/.test(year) &&
    /^(0[1-9]|1[012])$/.test(month) &&
    /^(0[1-9]|[12]\d|3[01])$/.test(day) &&
    scoped &&
    isHtmlFile(name)
  );
}

const ALLOWED_WORKSPACE_VIZ_ROOTS = new Set(['visualizations', 'work']);

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !!rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
}

function isPermittedWorkspaceViz(
  cwdRoot: string,
  homeRoot: string | undefined,
  path: string,
): boolean {
  // Never permit filesystem root as a visualization boundary.
  if (cwdRoot === dirname(cwdRoot)) return false;
  // Paths under codexHome must satisfy strict thread-scoped isPermittedCodexHomeViz only.
  if (homeRoot !== undefined && isInsideRoot(homeRoot, path)) return false;
  if (!isInsideRoot(cwdRoot, path)) return false;
  const segments = relative(cwdRoot, path).split(sep);
  // Require a dedicated visualization/work output directory under cwd (never stray top-level HTML)
  // and block hidden dot-directories/files (.codex, .git, .ssh, .env, etc.).
  if (segments.length < 2 || !ALLOWED_WORKSPACE_VIZ_ROOTS.has(segments[0])) return false;
  if (segments.some((segment) => !segment || segment.startsWith('.'))) return false;
  return isHtmlFile(segments[segments.length - 1]);
}

export async function readVisualization(home: string, t: FullThread, key: string): Promise<string> {
  for (const turn of t.turns)
    for (const item of turn.items) {
      if (item.type !== 'agentMessage' || typeof item.text !== 'string') continue;
      const match = visualizationParts(item.text, t.id, turn.id, item.id).find(
        (p) => 'ref' in p && p.ref.key === key,
      );
      if (!match || !('ref' in match)) continue;
      const homeRoot = await realpath(home).catch(() => undefined);
      const cwdRoot = t.cwd ? await realpath(t.cwd).catch(() => undefined) : undefined;
      if (!homeRoot && !cwdRoot) return unavailable();
      const bytes = await readRegularFile(
        match.ref.path,
        1 << 20,
        unavailable,
        tooLarge,
        (path) =>
          (homeRoot !== undefined && isPermittedCodexHomeViz(homeRoot, t, path)) ||
          (cwdRoot !== undefined && isPermittedWorkspaceViz(cwdRoot, homeRoot, path)),
      );
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new PierError('visualization_encoding', '可视化文件无法按 UTF-8 读取。', 415);
      }
    }
  return unavailable();
}

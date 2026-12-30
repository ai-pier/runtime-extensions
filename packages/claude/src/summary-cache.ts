import { createHash } from 'node:crypto';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { replyImageLimits, type NativeSession } from '@ai-pier/core';
import { transcriptEntries } from './json-lines.ts';
import { classifyMessage } from './synthetic-messages.ts';

const NATIVE_START_INITIAL_CHUNK_BYTES = 64 * 1024;
const FALLBACK_TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_SIDECAR_BYTES = 64 * 1024;
const MAX_CUSTOM_TITLE_CODE_POINTS = 200;
export const SUMMARY_CACHE_MAX = 4096;
const CATALOG_CACHE_MAX = 16;

export interface CachedClaudeSummary {
  id: string;
  revision: string;
  customTitle?: string;
  customTitleRevision: string;
  archivedRevision: string;
  session: NativeSession;
}

export interface SnapshotTranscriptFile {
  path: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  revision: string;
}

export interface ProjectsSnapshot {
  digest: string;
  filesById: Map<string, SnapshotTranscriptFile[]>;
  customTitleByPath: Map<string, string>;
  archivedByPath: Map<string, string>;
}

interface CachedCatalog {
  digest: string;
  listed: readonly SDKSessionInfo[];
}

export const summaryCache = new LRUCache<string, CachedClaudeSummary>({ max: SUMMARY_CACHE_MAX });
export const catalogCache = new LRUCache<string, CachedCatalog>({ max: CATALOG_CACHE_MAX });
export const summaryStats = { hits: 0, misses: 0 };
export const catalogStats = { hits: 0, misses: 0 };

export function getClaudeSummaryCacheStats(): Readonly<{ hits: number; misses: number }> {
  return { ...summaryStats };
}

export function getClaudeCatalogCacheStats(): Readonly<{ hits: number; misses: number }> {
  return { ...catalogStats };
}

export function clearClaudeSummaryCache(): void {
  summaryCache.clear();
  catalogCache.clear();
  summaryStats.hits = 0;
  summaryStats.misses = 0;
  catalogStats.hits = 0;
  catalogStats.misses = 0;
}

export function isAbsentError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function sidecarFileRevision(sidecarPath: string): Promise<string> {
  try {
    const info = await stat(sidecarPath, { bigint: true });
    if (!info.isFile()) return '';
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (isAbsentError(error)) return '';
    throw error;
  }
}

export async function customTitleFileRevision(transcriptPath: string, id: string): Promise<string> {
  return sidecarFileRevision(join(dirname(transcriptPath), id, 'custom-title.json'));
}

export async function archivedFileRevision(transcriptPath: string, id: string): Promise<string> {
  return sidecarFileRevision(join(dirname(transcriptPath), id, 'archived.json'));
}

export function sdkProfileMatches(profile: string): boolean {
  const sdkRoot = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return resolve(profile) === resolve(sdkRoot);
}

export function catalogCacheKey(profile: string): string {
  return `${resolve(profile)}\0${process.env.CLAUDE_CONFIG_DIR ?? ''}\0${process.env.HOME ?? ''}`;
}

async function readDirSafe(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isAbsentError(error)) return [];
    throw error;
  }
}

async function statTranscriptFile(path: string): Promise<SnapshotTranscriptFile | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    if (info.isFile() && info.size > 0n) {
      const { dev, ino, size, mtimeNs, ctimeNs } = info;
      return {
        path,
        dev,
        ino,
        size,
        mtimeNs,
        ctimeNs,
        revision: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
      };
    }
  } catch (error) {
    if (!isAbsentError(error)) throw error;
  }
}

/**
 * Stat-only snapshot of `<profile>/projects` covering every `.jsonl` transcript
 * and every `<sessionId>/{custom-title,archived}.json` sidecar read by the SDK's
 * `listSessions()`. Returns both the reusable owner map and a SHA-256 digest so
 * idle catalog polls skip re-reading 128 KiB per transcript when nothing changed.
 */
export async function scanProjectsSnapshot(profile: string): Promise<ProjectsSnapshot> {
  const root = join(profile, 'projects');
  const projectDirs = (await readDirSafe(root))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();

  const filesById = new Map<string, SnapshotTranscriptFile[]>();
  const customTitleByPath = new Map<string, string>();
  const archivedByPath = new Map<string, string>();
  const digestRows: string[] = [];

  const batchSize = 16;
  for (let i = 0; i < projectDirs.length; i += batchSize) {
    const batch = await Promise.all(
      projectDirs.slice(i, i + batchSize).map(async (dirName) => {
        const dirPath = join(root, dirName);
        const entries = await readDirSafe(dirPath);
        const subdirs = new Set<string>();
        const jsonlFiles: { name: string; id: string; path: string }[] = [];
        for (const entry of entries) {
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            subdirs.add(entry.name);
          }
          if (entry.name.endsWith('.jsonl') && (entry.isFile() || entry.isSymbolicLink())) {
            jsonlFiles.push({
              name: entry.name,
              id: entry.name.slice(0, -6),
              path: join(dirPath, entry.name),
            });
          }
        }
        jsonlFiles.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const rows = await Promise.all(
          jsonlFiles.map(async (file) => {
            const st = await statTranscriptFile(file.path);
            if (!st) return undefined;
            const hasSubdir = subdirs.has(file.id);
            const [customTitleRev, archivedRev] = hasSubdir
              ? await Promise.all([
                  sidecarFileRevision(join(dirPath, file.id, 'custom-title.json')),
                  sidecarFileRevision(join(dirPath, file.id, 'archived.json')),
                ])
              : ['', ''];
            return { id: file.id, st, customTitleRev, archivedRev };
          }),
        );
        return { dirName, rows };
      }),
    );

    for (const { dirName, rows } of batch) {
      digestRows.push(`D:${dirName}`);
      for (const row of rows) {
        if (!row) continue;
        const bucket = filesById.get(row.id);
        if (bucket) bucket.push(row.st);
        else filesById.set(row.id, [row.st]);
        customTitleByPath.set(row.st.path, row.customTitleRev);
        archivedByPath.set(row.st.path, row.archivedRev);
        digestRows.push(
          `F:${dirName}/${row.id}:${row.st.revision}:${row.customTitleRev}:${row.archivedRev}`,
        );
      }
    }
  }

  const digest = createHash('sha256').update(digestRows.join('\n')).digest('hex');
  return { digest, filesById, customTitleByPath, archivedByPath };
}

export function sdkInfoMatchesFile(
  info: SDKSessionInfo,
  file: { size: bigint; mtimeNs: bigint },
): boolean {
  if (info.fileSize !== undefined && BigInt(info.fileSize) !== file.size) return false;
  const truncatedMs = Number(file.mtimeNs / 1_000_000n);
  const roundedMs = Number((file.mtimeNs + 500_000n) / 1_000_000n);
  return info.lastModified === truncatedMs || info.lastModified === roundedMs;
}

export function clipClaudePromptTitle(prompt: string): string {
  return Array.from(prompt.replace(/\s+/g, ' ').trim()).slice(0, 120).join('').trim();
}

export function extractClaudeUserPromptTitle(row: Record<string, unknown>): string | undefined {
  if (row.type !== 'user') return undefined;
  const prompt = classifyMessage({ ...row, type: 'user' }).title;
  if (!prompt) return undefined;
  const clipped = clipClaudePromptTitle(prompt);
  return clipped || undefined;
}

function sanitizeCustomTitle(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_CUSTOM_TITLE_CODE_POINTS).join('').trim();
}

function asJsonRecord(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function readRangeBytes(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

async function readSidecarObject(
  sidecarPath: string,
): Promise<Record<string, unknown> | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(sidecarPath, 'r');
  } catch (error) {
    if (isAbsentError(error)) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n || info.size > BigInt(MAX_SIDECAR_BYTES))
      return undefined;
    return asJsonRecord((await readRangeBytes(handle, 0, Number(info.size))).toString('utf8'));
  } finally {
    await handle.close();
  }
}

async function nativeStart(path: string, id: string) {
  // Inline images can put the first complete user record past the SDK's metadata window.
  const maxBytes = Math.ceil((replyImageLimits.totalBytes * 4) / 3) + 256 * 1024;
  let cwd: string | undefined;
  let title: string | undefined;
  for await (const { entry: row } of transcriptEntries(
    path,
    maxBytes,
    0,
    NATIVE_START_INITIAL_CHUNK_BYTES,
  )) {
    if (row.sessionId !== id || row.isSidechain === true) continue;
    if (!cwd && typeof row.cwd === 'string' && row.cwd) cwd = row.cwd;
    if (!title && row.type === 'user') {
      const prompt = extractClaudeUserPromptTitle(row);
      if (prompt) title = prompt;
    }
    if (cwd && title) break;
  }
  return { cwd, title };
}

/**
 * Fallback summary builder for transcripts that the SDK's `getSessionInfo()` skips
 * (for example, legitimate user prompts starting with custom XML prompt tags).
 * Rejects sidechains, archived sessions without newer user turns, and empty stubs
 * lacking any substantive title, prompt, media, or summary metadata.
 */
export async function fallbackSessionSummary(
  id: string,
  file: SnapshotTranscriptFile,
): Promise<{ session: NativeSession; customTitle?: string } | undefined> {
  const maxBytes = Math.ceil((replyImageLimits.totalBytes * 4) / 3) + 256 * 1024;
  let seenFirstObject = false;
  let firstLineIsSidechain = false;
  let cwd: string | undefined;
  let firstPrompt: string | undefined;
  let headCustomTitle: string | undefined;
  let headAiTitle: string | undefined;
  let hasLastPrompt = false;
  let hasSummary = false;
  let latestUserPromptMs = -Infinity;

  for await (const { entry: row } of transcriptEntries(
    file.path,
    maxBytes,
    0,
    NATIVE_START_INITIAL_CHUNK_BYTES,
  )) {
    if (!seenFirstObject) {
      seenFirstObject = true;
      if (row.isSidechain === true) {
        firstLineIsSidechain = true;
        break;
      }
    }
    if (typeof row.sessionId === 'string' && row.sessionId !== id) continue;
    if (row.isSidechain === true) continue;
    if (!cwd && typeof row.cwd === 'string' && row.cwd) cwd = row.cwd;
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      const cleaned = sanitizeCustomTitle(row.customTitle);
      if (cleaned) headCustomTitle = cleaned;
    } else if (row.type === 'ai-title' && typeof row.aiTitle === 'string') {
      const cleaned = sanitizeCustomTitle(row.aiTitle);
      if (cleaned) headAiTitle = cleaned;
    } else if (
      row.type === 'last-prompt' &&
      typeof row.lastPrompt === 'string' &&
      row.lastPrompt.trim()
    ) {
      hasLastPrompt = true;
    } else if (row.type === 'summary' && typeof row.summary === 'string' && row.summary.trim()) {
      hasSummary = true;
    }
    if (row.type === 'user') {
      const prompt = extractClaudeUserPromptTitle(row);
      if (prompt) {
        if (!firstPrompt) firstPrompt = prompt;
        if (typeof row.timestamp === 'string') {
          const ts = Date.parse(row.timestamp);
          if (!Number.isNaN(ts) && ts > latestUserPromptMs) latestUserPromptMs = ts;
        }
      }
    }
  }
  if (!seenFirstObject || firstLineIsSidechain) return undefined;

  let tailCustomTitle: string | undefined;
  let tailAiTitle: string | undefined;
  const fileSize = Number(file.size);
  let handle: FileHandle | undefined;
  try {
    handle = await open(file.path, 'r');
    const tailStart = Math.max(0, fileSize - FALLBACK_TAIL_CHUNK_BYTES);
    const tailRaw = await readRangeBytes(handle, tailStart, fileSize - tailStart);
    const tailLines = tailRaw.toString('utf8').split('\n');
    if (tailStart > 0) tailLines.shift();
    for (const rawLine of tailLines) {
      const row = asJsonRecord(rawLine);
      if (!row) continue;
      if (typeof row.sessionId === 'string' && row.sessionId !== id) continue;
      if (row.isSidechain === true) continue;
      if (!cwd && typeof row.cwd === 'string' && row.cwd) cwd = row.cwd;
      if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
        const cleaned = sanitizeCustomTitle(row.customTitle);
        if (cleaned) tailCustomTitle = cleaned;
      } else if (row.type === 'ai-title' && typeof row.aiTitle === 'string') {
        const cleaned = sanitizeCustomTitle(row.aiTitle);
        if (cleaned) tailAiTitle = cleaned;
      } else if (
        row.type === 'last-prompt' &&
        typeof row.lastPrompt === 'string' &&
        row.lastPrompt.trim()
      ) {
        hasLastPrompt = true;
      } else if (row.type === 'summary' && typeof row.summary === 'string' && row.summary.trim()) {
        hasSummary = true;
      }
      if (row.type === 'user' && typeof row.timestamp === 'string') {
        const prompt = extractClaudeUserPromptTitle(row);
        if (prompt) {
          if (!firstPrompt) firstPrompt = prompt;
          const ts = Date.parse(row.timestamp);
          if (!Number.isNaN(ts) && ts > latestUserPromptMs) latestUserPromptMs = ts;
        }
      }
    }
  } catch (error) {
    if (isAbsentError(error)) return undefined;
    throw error;
  } finally {
    await handle?.close();
  }

  const sidecarDir = join(dirname(file.path), id);
  const [customTitleSidecar, archivedSidecar] = await Promise.all([
    readSidecarObject(join(sidecarDir, 'custom-title.json')),
    readSidecarObject(join(sidecarDir, 'archived.json')),
  ]);

  if (archivedSidecar?.archived === true) {
    const archivedAtMs =
      typeof archivedSidecar.at === 'string' ? Date.parse(archivedSidecar.at) : NaN;
    if (Number.isNaN(archivedAtMs) || !(latestUserPromptMs > archivedAtMs)) return undefined;
  }

  const sidecarCustomTitle =
    typeof customTitleSidecar?.customTitle === 'string'
      ? sanitizeCustomTitle(customTitleSidecar.customTitle) || undefined
      : undefined;
  const customTitle =
    tailCustomTitle || sidecarCustomTitle || headCustomTitle || tailAiTitle || headAiTitle;
  const hasSubstantiveSummary = Boolean(customTitle || firstPrompt || hasLastPrompt || hasSummary);
  if (!hasSubstantiveSummary) return undefined;

  return {
    ...(customTitle && { customTitle }),
    session: {
      nativeId: id,
      title: customTitle || firstPrompt || '未命名会话',
      cwd: cwd || '',
      updatedAt: new Date(Number((file.mtimeNs + 500_000n) / 1_000_000n)).toISOString(),
    },
  };
}

export async function readSummarySidecarRevisions(
  path: string,
  sessionId: string,
): Promise<{ customTitleRevision: string; archivedRevision: string }> {
  const [customTitleRevision, archivedRevision] = await Promise.all([
    customTitleFileRevision(path, sessionId),
    archivedFileRevision(path, sessionId),
  ]);
  return { customTitleRevision, archivedRevision };
}

export function lookupCachedSummary(
  path: string,
  match: {
    id: string;
    revision: string;
    customTitleRevision: string;
    archivedRevision: string;
    updatedAt?: string;
    customTitle?: string;
  },
): NativeSession | undefined {
  const cached = summaryCache.get(path);
  const ok =
    cached !== undefined &&
    cached.id === match.id &&
    cached.revision === match.revision &&
    cached.customTitleRevision === match.customTitleRevision &&
    cached.archivedRevision === match.archivedRevision &&
    (match.updatedAt === undefined || cached.session.updatedAt === match.updatedAt) &&
    (match.updatedAt === undefined || (cached.customTitle ?? '') === (match.customTitle ?? ''));
  if (ok) {
    summaryStats.hits += 1;
    return cached.session;
  }
  summaryStats.misses += 1;
  return undefined;
}

export async function storeSummaryIfUnchanged(entry: {
  path: string;
  id: string;
  revision: string;
  currentRevision?: string;
  customTitle?: string;
  customTitleRevision: string;
  archivedRevision: string;
  session: NativeSession;
  skipIfSameRevision?: boolean;
}): Promise<void> {
  if (entry.currentRevision !== entry.revision) return;
  const after = await readSummarySidecarRevisions(entry.path, entry.id);
  if (
    after.customTitleRevision !== entry.customTitleRevision ||
    after.archivedRevision !== entry.archivedRevision
  ) {
    return;
  }
  if (entry.skipIfSameRevision) {
    const cur = summaryCache.get(entry.path);
    if (
      cur?.revision === entry.revision &&
      cur?.customTitleRevision === entry.customTitleRevision &&
      cur?.archivedRevision === entry.archivedRevision
    ) {
      return;
    }
  }
  summaryCache.set(entry.path, {
    id: entry.id,
    revision: entry.revision,
    customTitle: entry.customTitle,
    customTitleRevision: entry.customTitleRevision,
    archivedRevision: entry.archivedRevision,
    session: entry.session,
  });
}

export async function completeSummary(
  info: SDKSessionInfo,
  path: string,
): Promise<{ session: NativeSession; fromFile: boolean }> {
  // SDK firstPrompt has already lost flags such as origin and can even be a
  // rewritten command. Only a named session can bypass native prompt selection.
  const start =
    !info.cwd || !info.customTitle ? await nativeStart(path, info.sessionId) : undefined;
  return {
    session: {
      nativeId: info.sessionId,
      title: info.customTitle || start?.title || '未命名会话',
      cwd: start?.cwd || info.cwd || '',
      updatedAt: new Date(info.lastModified).toISOString(),
    },
    // Cache whenever every persisted field was proven from `path` itself (and any
    // sidecar revision is tracked by the caller alongside `info.customTitle`).
    fromFile: Boolean(start !== undefined && (start.cwd || !info.cwd)),
  };
}

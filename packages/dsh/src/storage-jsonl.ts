import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { nativeIdPattern, PierError } from '@ai-pier/core';

export const MAX_SESSIONS = 5_000;
export const MAX_EVENTS_PER_SESSION = 50_000;
export const MAX_READ_BYTES = 64 * 1024 * 1024;
export const MAX_COLD_ARCHIVE_BYTES = 256 * 1024 * 1024;

const JSONL_FILENAME_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/;

export interface DshSessionHeader {
  readonly version: number;
  readonly id: string;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly isSeeded?: boolean;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
}

export interface DshStoredEvent {
  readonly seq: number;
  readonly type: string;
  readonly time: number;
  readonly data: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
  readonly ignorable?: boolean;
}

export interface DshStoredSessionMeta {
  readonly id: string;
  readonly header: DshSessionHeader;
  readonly backend: 'sqlite' | 'jsonl';
  readonly eventCount: number;
  readonly lastEventTime?: number;
  readonly title?: string;
  readonly filePath?: string;
  readonly revision: string;
}

export interface DshStoredSessionData {
  readonly meta: DshStoredSessionMeta;
  readonly events: readonly DshStoredEvent[];
}

const headerSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().nonnegative().default(4),
    createdAt: z.number().int().nonnegative(),
    cwd: z.string().optional(),
    parentSession: z.string().optional(),
    isSeeded: z.boolean().optional(),
    origin: z.string().optional(),
    delegationDepth: z.number().int().nonnegative().optional(),
    agentPreset: z.string().optional(),
  })
  .loose();

const jsonlEventSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    type: z.string(),
    time: z.number().int(),
    data: z.unknown(),
    surfaceOp: z.unknown().optional(),
    sourceEventSeqs: z.array(z.number().int().nonnegative()).optional(),
    ignorable: z.boolean().optional(),
  })
  .loose();

export const coldArchiveRowSchema = z.object({
  segment_id: z.number().int(),
  archive: z.string().regex(/^[0-9a-f-]{36}$/i),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bytes: z.number().int().positive().max(MAX_COLD_ARCHIVE_BYTES),
});

export function verifyRegularFile(filePath: string) {
  const info = lstatSync(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new PierError(
      'database_unsafe',
      'DeepSeek Harness storage file must be a regular file, not a symbolic link.',
      422,
    );
  }
  return info;
}

export function isListableHeader(header: DshSessionHeader): boolean {
  return header.origin !== 'subagent' && nativeIdPattern.test(header.id);
}

export function parseHeaderJson(raw: string, expectedId?: string): DshSessionHeader | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const result = headerSchema.safeParse(parsed);
  if (!result.success) return undefined;
  if (expectedId && result.data.id !== expectedId) return undefined;
  if (!nativeIdPattern.test(result.data.id)) return undefined;
  return result.data;
}

export function extractTitleFromEvent(event: DshStoredEvent): string | undefined {
  if (event.type === 'session/title' && event.data && typeof event.data === 'object') {
    const title = (event.data as { title?: unknown }).title;
    if (typeof title === 'string' && title.trim()) return title.trim();
  }
  return undefined;
}

export function extractFirstUserText(event: DshStoredEvent): string | undefined {
  if (event.type !== 'user/message' || !event.data || typeof event.data !== 'object') return;
  const msg = event.data as { content?: unknown; source?: { kind?: unknown } };
  if (msg.source?.kind && msg.source.kind !== 'user') return;
  if (!Array.isArray(msg.content)) return;
  const parts: string[] = [];
  for (const block of msg.content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  const joined = parts.join('\n').trim();
  return joined ? joined.slice(0, 160) : undefined;
}

export function parseJsonlEvents(text: string): {
  header?: DshSessionHeader;
  events: DshStoredEvent[];
  lastEventTime?: number;
  title?: string;
} {
  const lines = text.split('\n');
  const completeCount = Math.max(0, lines.length - 1);
  let header: DshSessionHeader | undefined;
  const events: DshStoredEvent[] = [];
  let lastEventTime: number | undefined;
  let explicitTitle: string | undefined;
  let fallbackTitle: string | undefined;
  let totalBytes = 0;

  for (let i = 0; i < completeCount; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    totalBytes += Buffer.byteLength(line);
    if (totalBytes > MAX_READ_BYTES || events.length >= MAX_EVENTS_PER_SESSION) break;
    if (header === undefined) {
      header = parseHeaderJson(line);
      if (header) continue;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const parsed = jsonlEventSchema.safeParse(decoded);
    if (!parsed.success) continue;
    const ev: DshStoredEvent = {
      seq: parsed.data.seq,
      type: parsed.data.type,
      time: parsed.data.time,
      data: parsed.data.data,
      ...(parsed.data.surfaceOp !== undefined && { surfaceOp: parsed.data.surfaceOp }),
      ...(parsed.data.sourceEventSeqs && { sourceEventSeqs: parsed.data.sourceEventSeqs }),
      ...(parsed.data.ignorable && { ignorable: true }),
    };
    events.push(ev);
    lastEventTime = ev.time;
    const title = extractTitleFromEvent(ev);
    if (title) explicitTitle = title;
    if (!fallbackTitle) fallbackTitle = extractFirstUserText(ev);
  }
  return { header, events, lastEventTime, title: explicitTitle ?? fallbackTitle };
}

export function readColdArchive(
  coldArchiveDir: string,
  row: z.infer<typeof coldArchiveRowSchema>,
): DshStoredEvent[] | undefined {
  const archivePath = join(coldArchiveDir, `${row.archive}.jsonl.zst`);
  if (!existsSync(archivePath)) return undefined;
  try {
    const info = verifyRegularFile(archivePath);
    if (info.size > MAX_COLD_ARCHIVE_BYTES) return undefined;
    const compressed = readFileSync(archivePath);
    const digest = createHash('sha256').update(compressed).digest('hex');
    if (digest !== row.sha256.toLowerCase()) return undefined;
    const plaintext = zstdDecompressSync(compressed).toString('utf8');
    return parseJsonlEvents(plaintext).events;
  } catch (error) {
    process.emitWarning(`Failed to read DSH cold archive ${row.archive}: ${String(error)}`, {
      code: 'DSH_STORAGE',
    });
    return undefined;
  }
}

export interface DiscoveredJsonlFile {
  readonly filePath: string;
  readonly version: number;
  readonly compressed: boolean;
  readonly mtimeMs: number;
  readonly size: number;
}

export function readJsonlFile(filePath: string, compressed: boolean): string | undefined {
  try {
    const info = verifyRegularFile(filePath);
    if (info.size > MAX_READ_BYTES) return undefined;
    const raw = readFileSync(filePath);
    return compressed ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
  } catch (error) {
    process.emitWarning(`Skipping unreadable DSH JSONL file ${filePath}: ${String(error)}`, {
      code: 'DSH_STORAGE',
    });
    return undefined;
  }
}

export function scanJsonlFiles(sessionsRoot: string): DiscoveredJsonlFile[] {
  if (!existsSync(sessionsRoot)) return [];
  const discovered: DiscoveredJsonlFile[] = [];
  let projectEntries;
  try {
    projectEntries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT' || code === 'EACCES') return [];
    throw error;
  }
  for (const project of projectEntries) {
    if (!project.isDirectory() || project.isSymbolicLink() || project.name === '.segments')
      continue;
    const projectPath = join(sessionsRoot, project.name);
    let sessionDirs;
    try {
      sessionDirs = readdirSync(projectPath, { withFileTypes: true });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') continue;
      throw error;
    }
    for (const sessionEntry of sessionDirs) {
      if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue;
      const dirPath = join(projectPath, sessionEntry.name);
      let files;
      try {
        files = readdirSync(dirPath, { withFileTypes: true });
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') continue;
        throw error;
      }
      let best: DiscoveredJsonlFile | undefined;
      for (const file of files) {
        if (!file.isFile() || file.isSymbolicLink()) continue;
        const match = JSONL_FILENAME_RE.exec(file.name);
        if (!match) continue;
        const version = match[1] ? Number(match[1]) : 0;
        const compressed = Boolean(match[2]);
        const filePath = join(dirPath, file.name);
        let st;
        try {
          st = statSync(filePath);
        } catch (error) {
          const code =
            error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
          if (code === 'ENOENT' || code === 'EACCES') continue;
          throw error;
        }
        const candidate: DiscoveredJsonlFile = {
          filePath,
          version,
          compressed,
          mtimeMs: st.mtimeMs,
          size: st.size,
        };
        if (
          !best ||
          candidate.version > best.version ||
          (candidate.version === best.version && candidate.mtimeMs > best.mtimeMs)
        ) {
          best = candidate;
        }
      }
      if (best) discovered.push(best);
      if (discovered.length >= MAX_SESSIONS) return discovered;
    }
  }
  return discovered;
}

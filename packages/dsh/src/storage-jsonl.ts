import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { PierError, type Activity, type TurnSummary } from '@ai-pier/core';
import { isValidDshNativeId } from './config.ts';
import { decompressMultiFrameZstd } from './zstd-frames.ts';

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

export interface DshLastTurnFact {
  readonly activity: Activity;
  readonly timeMs?: number;
  readonly seq?: number;
  readonly turnNumber?: number;
  readonly endReason?: unknown;
}

export interface DshStoredSessionMeta {
  readonly id: string;
  readonly header: DshSessionHeader;
  readonly backend: 'sqlite' | 'jsonl';
  readonly eventCount: number;
  readonly lastEventTime?: number;
  readonly recencyAtMs?: number;
  readonly title?: string;
  readonly activity?: Activity;
  readonly lastTurn?: DshLastTurnFact;
  readonly maxPersistedTurnNumber?: number;
  readonly hasConversationActivity?: boolean;
  readonly filePath?: string;
  readonly revision: string;
}

export function turnStatusFromEndReason(reason: unknown): TurnSummary['status'] {
  const kind =
    reason && typeof reason === 'object' && !Array.isArray(reason)
      ? (reason as { kind?: unknown }).kind
      : undefined;
  switch (kind) {
    case 'completed':
    case 'max-tokens':
    case 'forked':
      return 'completed';
    case 'aborted':
    case 'interrupted':
      return 'interrupted';
    case 'blocked':
    case 'error':
      return 'failed';
    default:
      return 'completed';
  }
}

export function activityFromTurnStatus(status: TurnSummary['status'] | undefined): Activity {
  if (status === 'failed') return { state: 'failed' };
  if (status === 'interrupted') return { state: 'interrupted' };
  return { state: 'idle' };
}

export function activityFromLastTurnEvent(
  event: Pick<DshStoredEvent, 'type' | 'data'> | undefined,
): Activity {
  if (!event || event.type !== 'turn/end') return { state: 'idle' };
  const reason =
    event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? (event.data as { reason?: unknown }).reason
      : undefined;
  return activityFromTurnStatus(turnStatusFromEndReason(reason));
}

export function lastTurnFactFromEvent(
  event: Pick<DshStoredEvent, 'seq' | 'type' | 'time' | 'data'> | undefined,
): DshLastTurnFact {
  if (!event) return { activity: { state: 'idle' } };
  const rec =
    event.data && typeof event.data === 'object' && !Array.isArray(event.data)
      ? (event.data as { turn?: unknown; reason?: unknown })
      : undefined;
  const turnNumber =
    typeof rec?.turn === 'number' && Number.isInteger(rec.turn) && rec.turn > 0
      ? rec.turn
      : undefined;
  return {
    activity: activityFromLastTurnEvent(event),
    timeMs: event.time,
    seq: event.seq,
    ...(turnNumber !== undefined && { turnNumber }),
    ...(event.type === 'turn/end' && rec?.reason !== undefined && { endReason: rec.reason }),
  };
}

export function isConversationEventType(type: string): boolean {
  return (
    type === 'turn/start' ||
    type === 'turn/end' ||
    type === 'user/message' ||
    type === 'assistant/message'
  );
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

const seqRangeItemSchema = z.union([
  z.number().int().nonnegative(),
  z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
]);

const jsonlEventSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    type: z.string(),
    time: z.number().int(),
    data: z.unknown(),
    surfaceOp: z.unknown().optional(),
    sourceEventSeqs: z.array(seqRangeItemSchema).optional(),
    ignorable: z.boolean().optional(),
  })
  .loose();

export const coldArchiveRowSchema = z.object({
  segment_id: z.number().int(),
  archive: z.string().regex(/^[0-9a-f-]{36}$/i),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bytes: z.number().int().positive().max(MAX_COLD_ARCHIVE_BYTES),
});

export function expandSourceEventSeqs(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = z.array(seqRangeItemSchema).safeParse(raw);
  if (!parsed.success) return undefined;
  const out: number[] = [];
  for (const item of parsed.data) {
    if (typeof item === 'number') {
      out.push(item);
    } else {
      const [start, end] = item;
      if (end < start || end - start > MAX_EVENTS_PER_SESSION) return undefined;
      for (let seq = start; seq <= end; seq++) {
        out.push(seq);
        if (out.length > MAX_EVENTS_PER_SESSION) return out;
      }
    }
  }
  return out;
}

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
  return header.origin !== 'subagent' && isValidDshNativeId(header.id);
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
  if (!isValidDshNativeId(result.data.id)) return undefined;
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

export function isUserSourceEvent(event: DshStoredEvent): boolean {
  if (event.type !== 'user/message' || !event.data || typeof event.data !== 'object') return false;
  const source = (event.data as { source?: { kind?: unknown } }).source;
  const kind = typeof source?.kind === 'string' ? source.kind : 'user';
  return kind === 'user';
}

export function summarizeStoredEvents(events: readonly DshStoredEvent[]): {
  title?: string;
  lastEventTime?: number;
  recencyAtMs?: number;
  lastTurn: DshLastTurnFact;
  hasConversationActivity: boolean;
} {
  let explicit: string | undefined;
  let fallback: string | undefined;
  let lastEventTime: number | undefined;
  let recencyAtMs: number | undefined;
  let lastTurnEvent: DshStoredEvent | undefined;
  let hasConversationActivity = false;
  for (const ev of events) {
    if (lastEventTime === undefined || ev.time > lastEventTime) lastEventTime = ev.time;
    if (ev.type === 'turn/start') {
      recencyAtMs = ev.time;
    } else if (isUserSourceEvent(ev) && (recencyAtMs === undefined || ev.time > recencyAtMs)) {
      recencyAtMs = ev.time;
    }
    if (isConversationEventType(ev.type)) hasConversationActivity = true;
    if (
      (ev.type === 'turn/start' || ev.type === 'turn/end') &&
      (!lastTurnEvent || ev.seq >= lastTurnEvent.seq)
    ) {
      lastTurnEvent = ev;
    }
    const t = extractTitleFromEvent(ev);
    if (t) explicit = t;
    if (!fallback) fallback = extractFirstUserText(ev);
  }
  return {
    title: explicit ?? fallback,
    lastEventTime,
    recencyAtMs,
    lastTurn: lastTurnFactFromEvent(lastTurnEvent),
    hasConversationActivity,
  };
}

export function parseJsonlEvents(text: string): {
  header?: DshSessionHeader;
  events: DshStoredEvent[];
  lastEventTime?: number;
  recencyAtMs?: number;
  title?: string;
  activity: Activity;
  lastTurn: DshLastTurnFact;
  hasConversationActivity: boolean;
  truncated: boolean;
} {
  const lines = text.split('\n');
  const completeCount = Math.max(0, lines.length - 1);
  let header: DshSessionHeader | undefined;
  const events: DshStoredEvent[] = [];
  let lastEventTime: number | undefined;
  let recencyAtMs: number | undefined;
  let explicitTitle: string | undefined;
  let fallbackTitle: string | undefined;
  let lastTurnEvent: DshStoredEvent | undefined;
  let hasConversationActivity = false;
  let totalBytes = 0;
  let truncated = false;

  for (let i = 0; i < completeCount; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    totalBytes += Buffer.byteLength(line);
    if (totalBytes > MAX_READ_BYTES || events.length >= MAX_EVENTS_PER_SESSION) {
      truncated = true;
      break;
    }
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
    const expandedSeqs =
      parsed.data.sourceEventSeqs !== undefined
        ? expandSourceEventSeqs(parsed.data.sourceEventSeqs)
        : undefined;
    const ev: DshStoredEvent = {
      seq: parsed.data.seq,
      type: parsed.data.type,
      time: parsed.data.time,
      data: parsed.data.data,
      ...(parsed.data.surfaceOp !== undefined && { surfaceOp: parsed.data.surfaceOp }),
      ...(expandedSeqs !== undefined && { sourceEventSeqs: expandedSeqs }),
      ...(parsed.data.ignorable && { ignorable: true }),
    };
    events.push(ev);
    if (lastEventTime === undefined || ev.time > lastEventTime) lastEventTime = ev.time;
    if (ev.type === 'turn/start') {
      recencyAtMs = ev.time;
    } else if (isUserSourceEvent(ev) && (recencyAtMs === undefined || ev.time > recencyAtMs)) {
      recencyAtMs = ev.time;
    }
    if (isConversationEventType(ev.type)) hasConversationActivity = true;
    if (
      (ev.type === 'turn/start' || ev.type === 'turn/end') &&
      (!lastTurnEvent || ev.seq >= lastTurnEvent.seq)
    ) {
      lastTurnEvent = ev;
    }
    const title = extractTitleFromEvent(ev);
    if (title) explicitTitle = title;
    if (!fallbackTitle) fallbackTitle = extractFirstUserText(ev);
  }
  const lastTurn = lastTurnFactFromEvent(lastTurnEvent);
  return {
    header,
    events,
    lastEventTime,
    recencyAtMs,
    title: explicitTitle ?? fallbackTitle,
    activity: lastTurn.activity,
    lastTurn,
    hasConversationActivity,
    truncated,
  };
}

/**
 * Strictly validate and decode a cold SQLite segment archive matching upstream `cold.ts`:
 * 1) exact byte length === locator.bytes,
 * 2) SHA-256 === locator.sha256,
 * 3) decompressed JSONL ends with `\n` (non-truncated),
 * 4) archive header `id` matches `expectedSessionId`.
 * Any violation throws `PierError('storage_corrupt', ...)` instead of returning empty history.
 */
export function readVerifiedColdArchive(
  coldArchiveDir: string,
  row: z.infer<typeof coldArchiveRowSchema>,
  expectedSessionId: string,
): DshStoredEvent[] {
  const archivePath = join(coldArchiveDir, `${row.archive}.jsonl.zst`);
  if (!existsSync(archivePath)) {
    throw new PierError('storage_corrupt', `DeepSeek Harness 冷归档文件缺失：${row.archive}`, 503);
  }
  verifyRegularFile(archivePath);
  const fd = openSync(archivePath, 'r');
  const buf = Buffer.alloc(row.bytes + 1);
  let totalRead = 0;
  try {
    while (totalRead < buf.length) {
      const n = readSync(fd, buf, totalRead, buf.length - totalRead, totalRead);
      if (n === 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  if (totalRead !== row.bytes) {
    throw new PierError(
      'storage_corrupt',
      `DeepSeek Harness 冷归档长度不匹配（预期 ${row.bytes} 字节，实际 ${totalRead} 字节）。`,
      503,
    );
  }
  const compressed = buf.subarray(0, totalRead);
  const digest = createHash('sha256').update(compressed).digest('hex');
  if (digest !== row.sha256.toLowerCase()) {
    throw new PierError('storage_corrupt', 'DeepSeek Harness 冷归档 SHA-256 校验失败。', 503);
  }
  let text: string;
  try {
    text = zstdDecompressSync(compressed, { maxOutputLength: MAX_COLD_ARCHIVE_BYTES }).toString(
      'utf8',
    );
  } catch (error) {
    throw new PierError(
      'storage_corrupt',
      `DeepSeek Harness 冷归档解压失败：${error instanceof Error ? error.message : String(error)}`,
      503,
    );
  }
  if (text.length === 0 || !text.endsWith('\n')) {
    throw new PierError('storage_corrupt', 'DeepSeek Harness 冷归档缺少完整结尾换行。', 503);
  }
  const firstNewline = text.indexOf('\n');
  const header = parseHeaderJson(text.slice(0, firstNewline), expectedSessionId);
  if (!header) {
    throw new PierError(
      'storage_corrupt',
      `DeepSeek Harness 冷归档头部会话标识与目标会话 ${expectedSessionId} 不匹配。`,
      503,
    );
  }
  return parseJsonlEvents(text).events;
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
    return compressed ? decompressMultiFrameZstd(raw, MAX_READ_BYTES) : raw.toString('utf8');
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
    }
  }
  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return discovered;
}

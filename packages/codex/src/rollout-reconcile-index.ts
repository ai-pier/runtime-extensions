import type { BigIntStats } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { LRUCache } from 'lru-cache';
import type { Thread } from './protocol.ts';

const DIR_CACHE_MAX = 2048;
const FILE_CACHE_MAX = 4096;
const HEADER_READ_BYTES = 64 * 1024;
const STAT_BATCH_SIZE = 24;
/**
 * Guard against coarse kernel filesystem timestamps (e.g. Linux 4ms tick): a directory
 * modified within this window is always re-read so back-to-back file creates/deletes
 * in the same tick are never hidden by an identical directory mtimeNs/ctimeNs.
 */
const DIR_COARSE_CLOCK_GUARD_NS = 1_000_000_000n;
const ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ROTATED_SUFFIX_RE = /_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface DirCacheEntry {
  signature: string;
  subdirs: string[];
  jsonlFiles: string[];
}

interface FileCacheEntry {
  signature: string;
  thread: Thread | null;
}

function dirSignature(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
}

function fileSignature(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function isIgnorableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM';
}

function extractIdFromFilename(filePath: string): string | undefined {
  const stem = basename(filePath, '.jsonl').replace(ROTATED_SUFFIX_RE, '');
  const uuidMatch = ID_RE.exec(stem);
  if (uuidMatch) return uuidMatch[1];
  if (stem.startsWith('rollout-')) {
    const rest = stem.slice('rollout-'.length);
    if (/^[\w-]+$/.test(rest)) return rest;
  }
  return undefined;
}

function extractUserText(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.message === 'string' && payload.message.trim()) {
    return payload.message.trim();
  }
  if (payload.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
    const parts: string[] = [];
    for (const part of payload.content) {
      if (
        part &&
        typeof part === 'object' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        const text = (part as { text: string }).text.trim();
        if (text) parts.push(text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return undefined;
}

async function parseRolloutHeader(filePath: string, st: BigIntStats): Promise<Thread | null> {
  const size = Number(st.size);
  if (size <= 0) return null;
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (isIgnorableFsError(error)) return null;
    throw error;
  }
  try {
    const readLen = Math.min(HEADER_READ_BYTES, size);
    const buf = Buffer.allocUnsafe(readLen);
    let total = 0;
    while (total < readLen) {
      const { bytesRead } = await handle.read(buf, total, readLen - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const text = buf.subarray(0, total).toString('utf8');
    const lines = text.split('\n');
    // Drop a potentially truncated trailing line when we did not read the whole file.
    if (total < size && lines.length > 1) lines.pop();

    let id = extractIdFromFilename(filePath);
    let cwd = '';
    let preview = '';
    let originator: string | undefined;
    let source: Thread['source'] | undefined;
    let modelProvider: string | undefined;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let frame: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        frame = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload =
        frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
          ? (frame.payload as Record<string, unknown>)
          : undefined;
      if (!payload) continue;

      if (frame.type === 'session_meta') {
        if (typeof payload.id === 'string' && payload.id) id = payload.id;
        if (typeof payload.cwd === 'string') cwd = payload.cwd;
        if (typeof payload.originator === 'string') originator = payload.originator;
        if (
          typeof payload.source === 'string' ||
          (payload.source && typeof payload.source === 'object' && !Array.isArray(payload.source))
        ) {
          source = payload.source as Thread['source'];
        }
        if (typeof payload.model_provider === 'string') modelProvider = payload.model_provider;
        continue;
      }

      if (!preview && (frame.type === 'event_msg' || frame.type === 'response_item')) {
        if (frame.type === 'event_msg' && payload.type !== 'user_message') continue;
        const userText = extractUserText(payload);
        if (userText) {
          preview = userText.slice(0, 180);
          if (id && cwd) break;
        }
      }
    }

    if (!id) return null;
    // Mirror Codex interactive-source default (exclude background `codex exec` runs).
    if (source === 'exec') return null;

    return {
      id,
      path: filePath,
      cwd,
      updatedAt: Number(st.mtimeNs / 1_000_000_000n),
      preview,
      status: { type: 'notLoaded' },
      ...(originator !== undefined && { originator }),
      ...(source !== undefined && { source }),
      ...(modelProvider !== undefined && { modelProvider }),
    };
  } finally {
    await handle.close();
  }
}

export interface RolloutReconcileIndexStats {
  dirHits: number;
  dirMisses: number;
  fileHits: number;
  fileMisses: number;
}

/**
 * Incremental filesystem index for `$CODEX_HOME/sessions` (and `archived_sessions` lookup).
 * Uses directory `(dev, ino, mtimeNs, ctimeNs)` and file `(dev, ino, size, mtimeNs, ctimeNs)`
 * bounded LRU caches so unchanged directories skip `readdir` and unchanged rollout files skip
 * `open`/`read`/`JSON.parse`, while additions, deletions, and same-size/same-mtime replacements
 * invalidate immediately.
 */
export class RolloutReconcileIndex {
  private readonly home: string;
  private resolvedHome: string | undefined;
  private readonly dirCache = new LRUCache<string, DirCacheEntry>({ max: DIR_CACHE_MAX });
  private readonly fileCache = new LRUCache<string, FileCacheEntry>({ max: FILE_CACHE_MAX });
  private readonly idToPath = new LRUCache<string, string>({ max: FILE_CACHE_MAX });
  private stats: RolloutReconcileIndexStats = {
    dirHits: 0,
    dirMisses: 0,
    fileHits: 0,
    fileMisses: 0,
  };

  constructor(home: string) {
    this.home = home;
  }

  getStats(): RolloutReconcileIndexStats {
    return { ...this.stats };
  }

  private async getResolvedHome(): Promise<string> {
    if (this.resolvedHome) return this.resolvedHome;
    try {
      this.resolvedHome = await realpath(this.home);
    } catch {
      this.resolvedHome = this.home;
    }
    return this.resolvedHome;
  }

  private async readDirIncremental(dirPath: string): Promise<DirCacheEntry | undefined> {
    let st: BigIntStats;
    try {
      st = await stat(dirPath, { bigint: true });
      if (!st.isDirectory()) return undefined;
    } catch (error) {
      if (isIgnorableFsError(error)) {
        this.dirCache.delete(dirPath);
        return undefined;
      }
      throw error;
    }
    const sig = dirSignature(st);
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const latestDirChangeNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    const outsideCoarseClockWindow = nowNs - latestDirChangeNs > DIR_COARSE_CLOCK_GUARD_NS;
    const cached = this.dirCache.get(dirPath);
    if (cached && cached.signature === sig && outsideCoarseClockWindow) {
      this.stats.dirHits += 1;
      return cached;
    }
    this.stats.dirMisses += 1;
    let dirents;
    try {
      dirents = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      if (isIgnorableFsError(error)) {
        this.dirCache.delete(dirPath);
        return undefined;
      }
      throw error;
    }
    const subdirs: string[] = [];
    const jsonlFiles: string[] = [];
    for (const dirent of dirents) {
      const fullPath = join(dirPath, dirent.name);
      if (dirent.isDirectory()) {
        subdirs.push(fullPath);
      } else if (dirent.isFile() && dirent.name.endsWith('.jsonl')) {
        jsonlFiles.push(fullPath);
      }
    }
    const entry: DirCacheEntry = { signature: sig, subdirs, jsonlFiles };
    this.dirCache.set(dirPath, entry);
    return entry;
  }

  private async collectJsonlFiles(rootDir: string): Promise<string[]> {
    const files: string[] = [];
    const queue: string[] = [rootDir];
    while (queue.length > 0) {
      const batch = queue.splice(0, STAT_BATCH_SIZE);
      const results = await Promise.all(batch.map((dir) => this.readDirIncremental(dir)));
      for (const entry of results) {
        if (!entry) continue;
        for (const sub of entry.subdirs) queue.push(sub);
        for (const file of entry.jsonlFiles) files.push(file);
      }
    }
    return files;
  }

  private async readFileIncremental(filePath: string): Promise<Thread | null> {
    let st: BigIntStats;
    try {
      st = await stat(filePath, { bigint: true });
      if (!st.isFile()) {
        this.fileCache.delete(filePath);
        return null;
      }
    } catch (error) {
      if (isIgnorableFsError(error)) {
        this.fileCache.delete(filePath);
        return null;
      }
      throw error;
    }
    const sig = fileSignature(st);
    const cached = this.fileCache.get(filePath);
    if (cached && cached.signature === sig) {
      this.stats.fileHits += 1;
      return cached.thread;
    }
    this.stats.fileMisses += 1;
    const parsed = await parseRolloutHeader(filePath, st);
    this.fileCache.set(filePath, { signature: sig, thread: parsed });
    return parsed;
  }

  /**
   * Incrementally scan `$CODEX_HOME/sessions` and return rollout-backed `Thread` entries.
   */
  async scanSessions(): Promise<Thread[]> {
    const baseHome = await this.getResolvedHome();
    const files = await this.collectJsonlFiles(join(baseHome, 'sessions'));
    const threads: Thread[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < files.length; i += STAT_BATCH_SIZE) {
      const batch = files.slice(i, i + STAT_BATCH_SIZE);
      const parsed = await Promise.all(batch.map((file) => this.readFileIncremental(file)));
      for (let j = 0; j < parsed.length; j++) {
        const entry = parsed[j];
        if (!entry) continue;
        threads.push(entry);
        seenIds.add(entry.id);
        this.idToPath.set(entry.id, batch[j]);
      }
    }
    // Prune idToPath entries whose file disappeared from sessions/.
    const fileSet = new Set(files);
    for (const [id, path] of this.idToPath.entries()) {
      if (!seenIds.has(id) && path.startsWith(join(baseHome, 'sessions')) && !fileSet.has(path)) {
        this.idToPath.delete(id);
      }
    }
    return threads;
  }

  /**
   * Resolve a rollout path for a thread ID whose state-DB row omitted `path`.
   * Checks the in-memory index first, then falls back to an incremental directory refresh.
   */
  async findPathById(nativeId: string): Promise<string | undefined> {
    if (!/^[\w-]+$/.test(nativeId)) return undefined;
    const cached = this.idToPath.get(nativeId);
    if (cached) return cached;
    const baseHome = await this.getResolvedHome();
    const [sessionFiles, archivedFiles] = await Promise.all([
      this.collectJsonlFiles(join(baseHome, 'sessions')),
      this.collectJsonlFiles(join(baseHome, 'archived_sessions')),
    ]);
    for (const file of [...sessionFiles, ...archivedFiles]) {
      const fileId = extractIdFromFilename(file);
      if (fileId) this.idToPath.set(fileId, file);
    }
    return this.idToPath.get(nativeId);
  }
}

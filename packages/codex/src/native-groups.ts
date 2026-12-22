import { channel } from 'node:diagnostics_channel';
import { basename, resolve as resolvePath } from 'node:path';
import { Worker } from 'node:worker_threads';
import { normalizeNativeGroups, type SessionNativeGroup } from '@ai-pier/core';
import type { Thread } from './protocol.ts';

const diagnostics = channel('ai-pier.codex.observation');

const STATE_DB_FILENAME = 'state_5.sqlite';
const DEFAULT_CACHE_TTL_MS = 5_000;
const DEFAULT_BUSY_TIMEOUT_MS = 200;
const DEFAULT_WORKER_TIMEOUT_MS = 1_000;
const MAX_CACHE_ENTRIES = 512;
const MAX_QUERY_IDS_PER_BATCH = 500;
const QUERY_CHUNK_SIZE = 100;

interface ActiveProjectFlight {
  requestedIds: ReadonlySet<string>;
  promise: Promise<ProjectLookupWorkerResult>;
}

/** Per-home single-flight guard sharing one Worker result across concurrent callers/instances. */
const activeQueriesByHome = new Map<string, ActiveProjectFlight>();

interface ProjectLookupWorkerInput {
  home: string;
  dbFilename: string;
  ids: string[];
  busyTimeoutMs: number;
  chunkSize: number;
}

type ProjectLookupWorkerResult =
  | { ok: true; found: Array<[string, string]> }
  | { ok: false; code: string };

const PROJECT_LOOKUP_WORKER_SCRIPT = `
import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

const { home, dbFilename, ids, busyTimeoutMs, chunkSize } = workerData;

function reply(payload) {
  parentPort?.postMessage(payload);
}

let fd;
let db;
try {
  let realHome;
  try {
    realHome = realpathSync(home);
  } catch {
    reply({ ok: false, code: 'home_unavailable' });
    process.exit(0);
  }

  const dbPath = join(realHome, dbFilename);
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  try {
    fd = openSync(dbPath, constants.O_RDONLY | noFollow);
  } catch (err) {
    const errCode = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (errCode === 'ELOOP') {
      reply({ ok: false, code: 'symlink_rejected' });
    } else if (errCode === 'ENOENT') {
      reply({ ok: false, code: 'db_missing' });
    } else {
      reply({ ok: false, code: 'open_failed' });
    }
    process.exit(0);
  }

  const stBefore = fstatSync(fd);
  if (!stBefore.isFile()) {
    reply({ ok: false, code: 'not_regular_file' });
    process.exit(0);
  }

  const realTarget = realpathSync(dbPath);
  const rel = relative(realHome, realTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    reply({ ok: false, code: 'path_escape_rejected' });
    process.exit(0);
  }

  // Keep fd open across DatabaseSync open so the verified inode cannot be recycled mid-open.
  db = new DatabaseSync(realTarget, { readOnly: true, timeout: busyTimeoutMs });

  const stAfter = lstatSync(realTarget);
  if (!stAfter.isFile() || stAfter.dev !== stBefore.dev || stAfter.ino !== stBefore.ino) {
    reply({ ok: false, code: 'file_changed_toctou' });
    process.exit(0);
  }

  const found = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare('SELECT id, name FROM projects WHERE id IN (' + placeholders + ')')
      .all(...chunk);
    for (const row of rows) {
      if (typeof row?.id === 'string' && typeof row?.name === 'string') {
        const id = row.id.trim();
        const name = row.name.trim();
        if (id && name) found.push([id, name]);
      }
    }
  }
  reply({ ok: true, found });
} catch (err) {
  const message = err instanceof Error ? err.message : '';
  const code = /locked|busy/i.test(message) ? 'db_busy' : 'query_failed';
  reply({ ok: false, code });
} finally {
  if (db !== undefined) {
    try {
      db.close();
    } catch {}
  }
  if (fd !== undefined) {
    try {
      closeSync(fd);
    } catch {}
  }
}
`;

function fallbackProjectNameFromCwd(cwd: string): string | undefined {
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '.' || trimmed === '..') return undefined;
  const base = basename(trimmed).trim();
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) return undefined;
  return base;
}

function queryProjectsOffThread(
  input: ProjectLookupWorkerInput,
  workerTimeoutMs: number,
): Promise<ProjectLookupWorkerResult> {
  return new Promise((resolve) => {
    let settled = false;
    diagnostics.publish({ stage: 'native-groups-worker-spawn', idCount: input.ids.length });
    const worker = new Worker(PROJECT_LOOKUP_WORKER_SCRIPT, {
      eval: true,
      workerData: input,
    });
    const finish = (result: ProjectLookupWorkerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker
        .terminate()
        .catch(() => {
          diagnostics.publish({
            stage: 'native-groups-worker-terminate',
            code: 'terminate_failed',
          });
        })
        .finally(() => {
          resolve(result);
        });
    };
    const timer = setTimeout(() => {
      finish({ ok: false, code: 'timeout' });
    }, workerTimeoutMs);
    timer.unref();

    worker.once('message', (payload: ProjectLookupWorkerResult) => {
      finish(payload);
    });
    worker.once('error', () => {
      finish({ ok: false, code: 'worker_error' });
    });
    worker.once('exit', () => {
      finish({ ok: false, code: 'worker_exited' });
    });
  });
}

export function extractThreadNativeGroups(
  thread: Pick<Thread, 'section' | 'projectId' | 'cwd'>,
  resolveProjectName?: (projectId: string) => string | undefined,
): readonly SessionNativeGroup[] | undefined {
  const groups: SessionNativeGroup[] = [];

  const sectionId = thread.section?.id?.trim();
  const sectionName = thread.section?.name?.trim();
  if (sectionId && sectionName) {
    groups.push({
      id: `section:${sectionId}`,
      name: sectionName,
      kind: 'section',
    });
  }

  const projectId = thread.projectId?.trim();
  if (projectId) {
    const resolvedName =
      resolveProjectName?.(projectId)?.trim() || fallbackProjectNameFromCwd(thread.cwd);
    if (resolvedName) {
      groups.push({
        id: `project:${projectId}`,
        name: resolvedName,
        kind: 'project',
      });
    }
  }

  return normalizeNativeGroups(groups);
}

export interface CodexNativeGroupResolverOptions {
  ttlMs?: number;
  busyTimeoutMs?: number;
  workerTimeoutMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  name: string | undefined;
  expiresAt: number;
}

/**
 * Off-main-thread, single-flight, on-demand bounded resolver for Codex `thread.section`
 * and `thread.projectId` metadata backed by `${CODEX_HOME}/state_5.sqlite`.
 */
export class CodexNativeGroupResolver {
  private readonly home: string;
  private readonly homeKey: string;
  private readonly ttlMs: number;
  private readonly busyTimeoutMs: number;
  private readonly workerTimeoutMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(home: string, options: CodexNativeGroupResolverOptions = {}) {
    this.home = home;
    this.homeKey = resolvePath(home);
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CACHE_TTL_MS);
    this.busyTimeoutMs = Math.max(10, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
    this.workerTimeoutMs = Math.max(50, options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS);
    this.maxCacheEntries = Math.max(16, options.maxCacheEntries ?? MAX_CACHE_ENTRIES);
    this.now = options.now ?? (() => Date.now());
  }

  private getCached(projectId: string, current: number): { hit: boolean; name?: string } {
    const entry = this.cache.get(projectId);
    if (!entry) return { hit: false };
    if (current >= entry.expiresAt) {
      this.cache.delete(projectId);
      return { hit: false };
    }
    this.cache.delete(projectId);
    this.cache.set(projectId, entry);
    return { hit: true, name: entry.name };
  }

  private setCached(projectId: string, name: string | undefined, expiresAt: number): void {
    if (this.ttlMs <= 0) return;
    if (this.cache.has(projectId)) this.cache.delete(projectId);
    while (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(projectId, { name, expiresAt });
  }

  private collectMissing(projectIds: readonly string[], current: number): string[] {
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const rawId of projectIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!this.getCached(id, current).hit) {
        missing.push(id);
        if (missing.length >= MAX_QUERY_IDS_PER_BATCH) break;
      }
    }
    return missing;
  }

  private applyLookupResult(
    ids: Iterable<string>,
    result: ProjectLookupWorkerResult,
    publishDiagnostic: boolean,
  ): void {
    const expiresAt = this.now() + this.ttlMs;
    if (!result.ok) {
      if (publishDiagnostic) {
        diagnostics.publish({
          stage: 'native-groups-db',
          code: result.code,
        });
      }
      for (const id of ids) {
        this.setCached(id, undefined, expiresAt);
      }
      return;
    }

    const foundMap = new Map(result.found);
    for (const id of ids) {
      this.setCached(id, foundMap.get(id), expiresAt);
    }
  }

  private async ensureProjectsLoaded(projectIds: readonly string[]): Promise<void> {
    if (projectIds.length === 0) return;

    // Cross-instance single-flight coalescing per Codex home directory:
    // concurrent resolvers share the exact same Worker result instead of queuing a second Worker.
    while (true) {
      const missing = this.collectMissing(projectIds, this.now());
      if (missing.length === 0) return;

      const existingFlight = activeQueriesByHome.get(this.homeKey);
      if (existingFlight) {
        const sharedResult = await existingFlight.promise;
        this.applyLookupResult(existingFlight.requestedIds, sharedResult, false);
        continue;
      }

      const requestedIds = new Set(missing);
      const promise = queryProjectsOffThread(
        {
          home: this.home,
          dbFilename: STATE_DB_FILENAME,
          ids: missing,
          busyTimeoutMs: this.busyTimeoutMs,
          chunkSize: QUERY_CHUNK_SIZE,
        },
        this.workerTimeoutMs,
      );
      const flight: ActiveProjectFlight = { requestedIds, promise };
      activeQueriesByHome.set(this.homeKey, flight);
      try {
        const result = await promise;
        this.applyLookupResult(missing, result, true);
      } finally {
        if (activeQueriesByHome.get(this.homeKey) === flight) {
          activeQueriesByHome.delete(this.homeKey);
        }
      }
      return;
    }
  }

  async resolveBatch(
    threads: readonly Pick<Thread, 'id' | 'section' | 'projectId' | 'cwd'>[],
  ): Promise<Map<string, readonly SessionNativeGroup[] | undefined>> {
    const projectIds: string[] = [];
    for (const t of threads) {
      const pid = t.projectId?.trim();
      if (pid) projectIds.push(pid);
    }
    await this.ensureProjectsLoaded(projectIds);

    const current = this.now();
    const out = new Map<string, readonly SessionNativeGroup[] | undefined>();
    for (const t of threads) {
      if (!t.section && !t.projectId) {
        out.set(t.id, undefined);
        continue;
      }
      out.set(
        t.id,
        extractThreadNativeGroups(t, (pid) => this.getCached(pid, current).name),
      );
    }
    return out;
  }

  async resolve(
    thread: Pick<Thread, 'section' | 'projectId' | 'cwd'>,
  ): Promise<readonly SessionNativeGroup[] | undefined> {
    if (!thread.section && !thread.projectId) return undefined;
    const pid = thread.projectId?.trim();
    if (pid) await this.ensureProjectsLoaded([pid]);
    const current = this.now();
    return extractThreadNativeGroups(thread, (id) => this.getCached(id, current).name);
  }
}

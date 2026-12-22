import { lstatSync, realpathSync } from 'node:fs';
import { basename, join, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeNativeGroups, type SessionNativeGroup } from '@ai-pier/core';
import type { Thread } from './protocol.ts';

const STATE_DB_FILENAME = 'state_5.sqlite';
const DEFAULT_CACHE_TTL_MS = 5_000;
const DEFAULT_BUSY_TIMEOUT_MS = 200;

function fallbackProjectNameFromCwd(cwd: string): string | undefined {
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '.' || trimmed === '..') return undefined;
  const base = basename(trimmed).trim();
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) return undefined;
  return base;
}

function isRegularFileInside(rootDir: string, candidatePath: string): boolean {
  try {
    const stat = lstatSync(candidatePath);
    if (!stat.isFile()) return false;
    const realRoot = realpathSync(rootDir);
    const realTarget = realpathSync(candidatePath);
    const rel = relative(realRoot, realTarget);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function readProjectsFromStateDb(home: string, busyTimeoutMs: number): ReadonlyMap<string, string> {
  const dbPath = join(home, STATE_DB_FILENAME);
  if (!isRegularFileInside(home, dbPath)) return new Map();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeoutMs });
    const rows = db.prepare('SELECT id, name FROM projects').all() as Array<{
      id?: unknown;
      name?: unknown;
    }>;
    const result = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.name !== 'string') continue;
      const id = row.id.trim();
      const name = row.name.trim();
      if (id && name) result.set(id, name);
    }
    return result;
  } catch {
    // Missing table, older Codex state DB, permission error, or lock timeout:
    // degrade gracefully without throwing or blocking session listing.
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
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
  now?: () => number;
}

/**
 * Read-only, short-TTL cached resolver for Codex `thread.section` and `thread.projectId`
 * metadata backed by `${CODEX_HOME}/state_5.sqlite`.
 */
export class CodexNativeGroupResolver {
  private readonly home: string;
  private readonly ttlMs: number;
  private readonly busyTimeoutMs: number;
  private readonly now: () => number;
  private cache?: { expiresAt: number; projects: ReadonlyMap<string, string> };

  constructor(home: string, options: CodexNativeGroupResolverOptions = {}) {
    this.home = home;
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CACHE_TTL_MS);
    this.busyTimeoutMs = Math.max(10, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
  }

  private lookupProjectName(projectId: string): string | undefined {
    const current = this.now();
    if (!this.cache || current >= this.cache.expiresAt) {
      this.cache = {
        expiresAt: current + this.ttlMs,
        projects: readProjectsFromStateDb(this.home, this.busyTimeoutMs),
      };
    }
    return this.cache.projects.get(projectId);
  }

  resolve(
    thread: Pick<Thread, 'section' | 'projectId' | 'cwd'>,
  ): readonly SessionNativeGroup[] | undefined {
    if (!thread.section && !thread.projectId) return undefined;
    return extractThreadNativeGroups(thread, (projectId) => this.lookupProjectName(projectId));
  }
}

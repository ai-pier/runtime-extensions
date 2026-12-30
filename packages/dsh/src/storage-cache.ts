import { statSync } from 'node:fs';
import type { DshStoredSessionData, DshStoredSessionMeta } from './storage-jsonl.ts';
import type { SqliteFileIdentity } from './storage-sqlite-tail.ts';
import type { DshTranscriptSnapshot } from './transcript.ts';

export interface FileStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface CachedJsonlMetaEntry {
  readonly identity: FileStatIdentity;
  readonly sessionId?: string;
  readonly meta?: DshStoredSessionMeta;
}

export interface CachedSqliteListEntry {
  readonly identity: SqliteFileIdentity;
  readonly items: readonly DshStoredSessionMeta[];
  readonly sqliteOwnedIds: ReadonlySet<string>;
}

export interface CachedSessionEntry {
  readonly identityKey: string;
  readonly data: DshStoredSessionData;
  readonly truncated: boolean;
  transcript?: DshTranscriptSnapshot;
}

export interface DshStorageCacheStats {
  readonly jsonlMetaHits: number;
  readonly jsonlMetaMisses: number;
  readonly sqliteListHits: number;
  readonly sqliteListMisses: number;
  readonly sessionDataHits: number;
  readonly sessionDataMisses: number;
  readonly sessionDataSize: number;
  readonly jsonlMetaSize: number;
  readonly sqliteListSize: number;
}

const MAX_JSONL_META_ENTRIES = 512;
const MAX_SQLITE_LIST_ENTRIES = 16;
const MAX_SESSION_DATA_ENTRIES = 64;

class BoundedLru<K, V> {
  private readonly maxEntries: number;
  private readonly map = new Map<K, V>();

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.map.size;
  }

  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  delete(key: K): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

const jsonlMetaCache = new BoundedLru<string, CachedJsonlMetaEntry>(MAX_JSONL_META_ENTRIES);
const sqliteListCache = new BoundedLru<string, CachedSqliteListEntry>(MAX_SQLITE_LIST_ENTRIES);
const sessionDataCache = new BoundedLru<string, CachedSessionEntry>(MAX_SESSION_DATA_ENTRIES);

let jsonlMetaHits = 0;
let jsonlMetaMisses = 0;
let sqliteListHits = 0;
let sqliteListMisses = 0;
let sessionDataHits = 0;
let sessionDataMisses = 0;

export function readFileStatIdentity(filePath: string): FileStatIdentity | undefined {
  try {
    const st = statSync(filePath, { bigint: true });
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT' || code === 'EACCES') return undefined;
    throw error;
  }
}

export function isSameFileStatIdentity(a: FileStatIdentity, b: FileStatIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function isSameSqliteIdentity(a: SqliteFileIdentity, b: SqliteFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.walSig === b.walSig
  );
}

export function formatFileIdentityKey(id: FileStatIdentity): string {
  return `${id.dev}:${id.ino}:${id.size}:${id.mtimeNs}:${id.ctimeNs}`;
}

export function formatSqliteIdentityKey(id: SqliteFileIdentity): string {
  return `${id.dev}:${id.ino}:${id.size}:${id.mtimeNs}:${id.ctimeNs}:${id.walSig}`;
}

export function getCachedJsonlMeta(
  filePath: string,
  identity: FileStatIdentity | undefined,
): CachedJsonlMetaEntry | undefined {
  if (!identity) return undefined;
  const hit = jsonlMetaCache.get(filePath);
  if (hit && isSameFileStatIdentity(hit.identity, identity)) {
    jsonlMetaHits++;
    return hit;
  }
  jsonlMetaMisses++;
  return undefined;
}

export function setCachedJsonlMeta(
  filePath: string,
  identityBefore: FileStatIdentity | undefined,
  entry: Omit<CachedJsonlMetaEntry, 'identity'>,
): void {
  if (!identityBefore) return;
  const identityAfter = readFileStatIdentity(filePath);
  if (!identityAfter || !isSameFileStatIdentity(identityBefore, identityAfter)) {
    jsonlMetaCache.delete(filePath);
    return;
  }
  jsonlMetaCache.set(filePath, { identity: identityBefore, ...entry });
}

export function getCachedSqliteList(
  sqlitePath: string,
  identity: SqliteFileIdentity | undefined,
): CachedSqliteListEntry | undefined {
  if (!identity) return undefined;
  const hit = sqliteListCache.get(sqlitePath);
  if (hit && isSameSqliteIdentity(hit.identity, identity)) {
    sqliteListHits++;
    return hit;
  }
  sqliteListMisses++;
  return undefined;
}

export function setCachedSqliteList(
  sqlitePath: string,
  identityBefore: SqliteFileIdentity | undefined,
  identityAfter: SqliteFileIdentity | undefined,
  items: readonly DshStoredSessionMeta[],
  sqliteOwnedIds: ReadonlySet<string>,
): void {
  if (!identityBefore || !identityAfter || !isSameSqliteIdentity(identityBefore, identityAfter)) {
    sqliteListCache.delete(sqlitePath);
    return;
  }
  sqliteListCache.set(sqlitePath, {
    identity: identityBefore,
    items,
    sqliteOwnedIds,
  });
}

export function sessionCacheKey(
  backend: 'sqlite' | 'jsonl',
  storagePath: string,
  id: string,
): string {
  return `${backend}:${storagePath}\0${id}`;
}

export function getCachedSessionEntry(
  key: string,
  identityKey: string | undefined,
  bypassCache: boolean,
  requireUntruncated = false,
): CachedSessionEntry | undefined {
  if (!identityKey) return undefined;
  const hit = bypassCache ? sessionDataCache.peek(key) : sessionDataCache.get(key);
  if (hit && hit.identityKey === identityKey) {
    if (requireUntruncated && hit.truncated) {
      sessionDataMisses++;
      return undefined;
    }
    sessionDataHits++;
    return hit;
  }
  sessionDataMisses++;
  return undefined;
}

export function setCachedSessionEntry(
  key: string,
  identityBeforeKey: string | undefined,
  identityAfterKey: string | undefined,
  data: DshStoredSessionData,
  truncated: boolean,
  transcript?: DshTranscriptSnapshot,
): CachedSessionEntry | undefined {
  if (!identityBeforeKey || !identityAfterKey || identityBeforeKey !== identityAfterKey) {
    sessionDataCache.delete(key);
    return undefined;
  }
  const entry: CachedSessionEntry = {
    identityKey: identityBeforeKey,
    data,
    truncated,
    ...(transcript && { transcript }),
  };
  sessionDataCache.set(key, entry);
  return entry;
}

export function clearStorageCachesForTests(): void {
  jsonlMetaCache.clear();
  sqliteListCache.clear();
  sessionDataCache.clear();
  jsonlMetaHits = 0;
  jsonlMetaMisses = 0;
  sqliteListHits = 0;
  sqliteListMisses = 0;
  sessionDataHits = 0;
  sessionDataMisses = 0;
}

export function getStorageCacheStatsForTests(): DshStorageCacheStats {
  return {
    jsonlMetaHits,
    jsonlMetaMisses,
    sqliteListHits,
    sqliteListMisses,
    sessionDataHits,
    sessionDataMisses,
    sessionDataSize: sessionDataCache.size,
    jsonlMetaSize: jsonlMetaCache.size,
    sqliteListSize: sqliteListCache.size,
  };
}

import { LRUCache } from 'lru-cache';
import type { Activity, NativeSession } from '@ai-pier/core';
import {
  buildSnapshotFromAcpUpdates,
  normalizeTimestamp,
  type AcpRpc,
  type AcpSessionUpdate,
  type NegotiatedAcpCapabilities,
} from './core.ts';
import type { AcpLocatorRecord, AcpLocatorStore } from './locator.ts';
import { coldSummary, evictIdleSessions, summary, type ManagedSession } from './session.ts';

// Evictable idle sessions are evicted oldest-first past this bound; active and unrecoverable entries stay.
export const MANAGED_SESSION_LIMIT = 512;

export interface AcpManagedStore {
  readonly cache: LRUCache<string, ManagedSession>;
  readonly asReadonlyMap: ReadonlyMap<string, ManagedSession>;
  manage(record: AcpLocatorRecord, capabilities?: NegotiatedAcpCapabilities): ManagedSession;
  createFresh(record: AcpLocatorRecord, capabilities?: NegotiatedAcpCapabilities): ManagedSession;
  readPreferredMode(entry: ManagedSession): string | undefined;
  rememberPreferredMode(entry: ManagedSession, mode: string): void;
  forget(rawSessionId: string, publicNativeId: string): void;
  summarizeListed(
    record: AcpLocatorRecord,
    meta: { title?: string | null; updatedAt?: string | null },
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity };
  summarizeCold(record: AcpLocatorRecord): NativeSession & { activity: Activity };
  getProbed(
    rpc: AcpRpc,
    rawSessionId: string,
  ): (NativeSession & { activity: Activity }) | undefined;
  rememberProbed(
    rpc: AcpRpc,
    rawSessionId: string,
    item: NativeSession & { activity: Activity },
  ): void;
  clearProbedForRpc(rpc: AcpRpc): void;
  beginProbeReplay(rawSessionId: string, replay: AcpSessionUpdate[]): () => void;
  recordProbeUpdate(rawSessionId: string, update: AcpSessionUpdate): void;
  isAttached(entry: ManagedSession): boolean;
  clear(): void;
}

export function createManagedSessionStore(
  locators: AcpLocatorStore,
  source: string,
): AcpManagedStore {
  const cache = new LRUCache<string, ManagedSession>({ max: 100_000 });
  const probedByRpc = new WeakMap<AcpRpc, Map<string, NativeSession & { activity: Activity }>>();
  const probeReplays = new Map<string, AcpSessionUpdate[]>();

  function buildEntry(record: AcpLocatorRecord): ManagedSession {
    return {
      rawSessionId: record.rawSessionId,
      info: {
        nativeId: record.publicNativeId,
        cwd: record.cwd,
        title: record.title,
        updatedAt: record.updatedAt ?? normalizeTimestamp(null),
      },
      additionalDirectories: [...record.additionalDirectories],
      snapshot: buildSnapshotFromAcpUpdates(record.publicNativeId, []),
      historyComplete: false,
      config: {},
      ...(record.preferredMode && { preferredMode: record.preferredMode }),
    };
  }

  function manage(
    record: AcpLocatorRecord,
    capabilities?: NegotiatedAcpCapabilities,
  ): ManagedSession {
    const { rawSessionId, cwd, additionalDirectories } = record;
    let entry = cache.get(rawSessionId);
    if (!entry) {
      evictIdleSessions(cache, rawSessionId, MANAGED_SESSION_LIMIT - 1, capabilities);
      entry = buildEntry(record);
      cache.set(rawSessionId, entry);
    } else {
      entry.preferredMode = record.preferredMode;
      if (record.title && !entry.info.title) entry.info.title = record.title;
      if (record.updatedAt && record.updatedAt > entry.info.updatedAt) {
        entry.info.updatedAt = record.updatedAt;
      }
      if (cache.size > MANAGED_SESSION_LIMIT) {
        evictIdleSessions(cache, rawSessionId, MANAGED_SESSION_LIMIT, capabilities);
      }
    }
    entry.info.cwd = cwd;
    entry.additionalDirectories = [...additionalDirectories];
    return entry;
  }

  function createFresh(
    record: AcpLocatorRecord,
    capabilities?: NegotiatedAcpCapabilities,
  ): ManagedSession {
    cache.delete(record.rawSessionId);
    evictIdleSessions(cache, record.rawSessionId, MANAGED_SESSION_LIMIT - 1, capabilities);
    const entry = buildEntry(record);
    cache.set(record.rawSessionId, entry);
    return entry;
  }

  function readPreferredMode(entry: ManagedSession): string | undefined {
    const persisted = locators.findByPublicId(source, entry.info.nativeId)?.preferredMode;
    entry.preferredMode = persisted;
    return persisted;
  }

  function rememberPreferredMode(entry: ManagedSession, mode: string) {
    // Persistent locator DB is the single source of truth; write errors MUST propagate.
    locators.recordPreferredMode(source, entry.info.nativeId, mode);
    entry.preferredMode = mode;
  }

  function forget(rawSessionId: string, publicNativeId: string) {
    locators.remove(source, publicNativeId);
    cache.delete(rawSessionId);
  }

  function summarizeListed(
    record: AcpLocatorRecord,
    meta: { title?: string | null; updatedAt?: string | null },
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity } {
    const updated = record.updatedAt ?? normalizeTimestamp(meta.updatedAt);
    const existing = cache.peek(record.rawSessionId);
    if (!existing) {
      return coldSummary(
        record.publicNativeId,
        record.cwd,
        record.title || meta.title || '',
        updated,
      );
    }
    existing.info.cwd = record.cwd;
    existing.additionalDirectories = [...record.additionalDirectories];
    if (meta.title) existing.info.title = meta.title;
    if (updated > existing.info.updatedAt) {
      if (
        !existing.turn &&
        !existing.loading &&
        existing.rpc &&
        capabilities?.supportsLoadSession
      ) {
        // Native client appended new turns while idle: invalidate cached snapshot so next read/send reloads.
        existing.rpc = undefined;
        existing.historyComplete = false;
      }
      existing.info.updatedAt = updated;
    }
    return summary(existing);
  }

  function summarizeCold(record: AcpLocatorRecord): NativeSession & { activity: Activity } {
    const existing = cache.peek(record.rawSessionId);
    if (existing) {
      existing.info.cwd = record.cwd;
      existing.additionalDirectories = [...record.additionalDirectories];
      if (record.title && !existing.info.title) existing.info.title = record.title;
      if (record.updatedAt && record.updatedAt > existing.info.updatedAt) {
        existing.info.updatedAt = record.updatedAt;
      }
      return summary(existing);
    }
    return coldSummary(
      record.publicNativeId,
      record.cwd,
      record.title,
      record.updatedAt ?? normalizeTimestamp(null),
    );
  }

  return {
    cache,
    asReadonlyMap: cache as unknown as ReadonlyMap<string, ManagedSession>,
    manage,
    createFresh,
    readPreferredMode,
    rememberPreferredMode,
    forget,
    summarizeListed,
    summarizeCold,
    getProbed(rpc, rawSessionId) {
      return probedByRpc.get(rpc)?.get(rawSessionId);
    },
    rememberProbed(rpc, rawSessionId, item) {
      let byId = probedByRpc.get(rpc);
      if (!byId) {
        byId = new Map();
        probedByRpc.set(rpc, byId);
      }
      byId.set(rawSessionId, item);
    },
    clearProbedForRpc(rpc) {
      probedByRpc.delete(rpc);
    },
    beginProbeReplay(rawSessionId, replay) {
      probeReplays.set(rawSessionId, replay);
      return () => {
        if (probeReplays.get(rawSessionId) === replay) probeReplays.delete(rawSessionId);
      };
    },
    recordProbeUpdate(rawSessionId, update) {
      probeReplays.get(rawSessionId)?.push(update);
    },
    isAttached: (entry) => cache.peek(entry.rawSessionId) === entry,
    clear() {
      cache.clear();
      probeReplays.clear();
    },
  };
}

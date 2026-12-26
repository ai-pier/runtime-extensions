import { LRUCache } from 'lru-cache';
import type { Activity, NativeSession } from '@ai-pier/core';
import {
  buildSnapshotFromAcpUpdates,
  normalizeTimestamp,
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
  rememberPreferredMode(entry: ManagedSession, mode: string): void;
  forget(rawSessionId: string, publicNativeId: string): void;
  summarizeListed(
    record: AcpLocatorRecord,
    meta: { title?: string | null; updatedAt?: string | null },
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity };
  summarizeCold(record: AcpLocatorRecord): NativeSession & { activity: Activity };
  isAttached(entry: ManagedSession): boolean;
  clear(): void;
}

export function createManagedSessionStore(
  locators: AcpLocatorStore,
  source: string,
): AcpManagedStore {
  const cache = new LRUCache<string, ManagedSession>({ max: 100_000 });
  const preferredModes = new Map<string, string>();

  function manage(
    {
      publicNativeId: nativeId,
      rawSessionId,
      cwd,
      additionalDirectories,
      preferredMode,
    }: AcpLocatorRecord,
    capabilities?: NegotiatedAcpCapabilities,
  ): ManagedSession {
    let entry = cache.get(rawSessionId);
    const savedMode = preferredModes.get(rawSessionId) ?? preferredMode;
    if (!entry) {
      evictIdleSessions(cache, rawSessionId, MANAGED_SESSION_LIMIT - 1, capabilities);
      entry = {
        rawSessionId,
        info: { nativeId, cwd, title: '', updatedAt: normalizeTimestamp(null) },
        additionalDirectories: [...additionalDirectories],
        snapshot: buildSnapshotFromAcpUpdates(nativeId, []),
        historyComplete: false,
        config: {},
        ...(savedMode && { preferredMode: savedMode }),
      };
      cache.set(rawSessionId, entry);
    } else {
      if (savedMode && !entry.preferredMode) entry.preferredMode = savedMode;
      if (cache.size > MANAGED_SESSION_LIMIT) {
        evictIdleSessions(cache, rawSessionId, MANAGED_SESSION_LIMIT, capabilities);
      }
    }
    entry.info.cwd = cwd;
    entry.additionalDirectories = [...additionalDirectories];
    return entry;
  }

  function rememberPreferredMode(entry: ManagedSession, mode: string) {
    entry.preferredMode = mode;
    preferredModes.set(entry.rawSessionId, mode);
    try {
      locators.recordPreferredMode(source, entry.info.nativeId, mode);
    } catch {
      // Best-effort durable sync: in-memory preferredModes map still guards eviction within this process.
    }
  }

  function forget(rawSessionId: string, publicNativeId: string) {
    locators.remove(source, publicNativeId);
    cache.delete(rawSessionId);
    preferredModes.delete(rawSessionId);
  }

  function summarizeListed(
    record: AcpLocatorRecord,
    meta: { title?: string | null; updatedAt?: string | null },
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity } {
    const updated = normalizeTimestamp(meta.updatedAt);
    const existing = cache.peek(record.rawSessionId);
    if (!existing) {
      return coldSummary(record.publicNativeId, record.cwd, meta.title ?? '', updated);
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
      return summary(existing);
    }
    return coldSummary(record.publicNativeId, record.cwd, '', normalizeTimestamp(null));
  }

  return {
    cache,
    asReadonlyMap: cache as unknown as ReadonlyMap<string, ManagedSession>,
    manage,
    rememberPreferredMode,
    forget,
    summarizeListed,
    summarizeCold,
    isAttached: (entry) => cache.peek(entry.rawSessionId) === entry,
    clear() {
      cache.clear();
      preferredModes.clear();
    },
  };
}

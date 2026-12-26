import { LRUCache } from 'lru-cache';
import type { Activity, NativeSession } from '@ai-pier/core';
import {
  acpSessionInitResult,
  buildSnapshotFromAcpUpdates,
  decodeAcp,
  normalizeTimestamp,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
  type NegotiatedAcpCapabilities,
} from './core.ts';
import type { AcpLocatorRecord, AcpLocatorStore } from './locator.ts';
import { coldSummary, evictIdleSessions, summary, type ManagedSession } from './session.ts';

// Evictable idle sessions are evicted oldest-first past this bound; active and unrecoverable entries stay.
export const MANAGED_SESSION_LIMIT = 512;

export type AcpLoadConfigEvent =
  | { kind: 'config_option_update'; config: AcpSessionInitResult }
  | { kind: 'current_mode_update'; currentModeId: string };

export interface AcpSingleFlightLoadResult {
  result: AcpSessionInitResult;
  replay: AcpSessionUpdate[];
  title?: string;
  updatedAt?: string;
  configEvents: AcpLoadConfigEvent[];
}

interface ActiveLoadCapture {
  replay: AcpSessionUpdate[];
  title?: string;
  updatedAt?: string;
  configEvents: AcpLoadConfigEvent[];
  promise?: Promise<AcpSingleFlightLoadResult>;
}

const REPLAY_CONTENT_KINDS = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);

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
  summarizeCold(
    record: AcpLocatorRecord,
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity };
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
  runSingleFlightLoad(
    rpc: AcpRpc,
    rawSessionId: string,
    request: () => Promise<AcpSessionInitResult>,
  ): Promise<AcpSingleFlightLoadResult>;
  routeInFlightLoadUpdate(rpc: AcpRpc, rawSessionId: string, update: AcpSessionUpdate): boolean;
  isAttached(entry: ManagedSession): boolean;
  clear(): void;
}

export function createManagedSessionStore(
  locators: AcpLocatorStore,
  source: string,
): AcpManagedStore {
  const cache = new LRUCache<string, ManagedSession>({ max: 100_000 });
  const probedByRpc = new WeakMap<AcpRpc, Map<string, NativeSession & { activity: Activity }>>();
  const inFlightLoads = new WeakMap<AcpRpc, Map<string, ActiveLoadCapture>>();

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

  /**
   * Synchronize externally observed `updatedAt` (from list or shared SQLite locator) onto a
   * cached session. Whenever external `updatedAt` is strictly newer than the cached snapshot,
   * invalidate the cached snapshot so the next read/send reloads instead of masking stale history.
   */
  function syncExternalTimestamp(
    entry: ManagedSession,
    externalUpdatedAt: string | undefined,
    capabilities?: NegotiatedAcpCapabilities,
  ) {
    if (!externalUpdatedAt || externalUpdatedAt <= entry.info.updatedAt) return;
    if (entry.turn || entry.loading) return;
    if (entry.rpc && capabilities?.supportsLoadSession) {
      entry.rpc = undefined;
      entry.historyComplete = false;
    }
    entry.info.updatedAt = externalUpdatedAt;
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
      syncExternalTimestamp(entry, record.updatedAt, capabilities);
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
    syncExternalTimestamp(existing, updated, capabilities);
    return summary(existing);
  }

  function summarizeCold(
    record: AcpLocatorRecord,
    capabilities?: NegotiatedAcpCapabilities,
  ): NativeSession & { activity: Activity } {
    const existing = cache.peek(record.rawSessionId);
    if (existing) {
      existing.info.cwd = record.cwd;
      existing.additionalDirectories = [...record.additionalDirectories];
      if (record.title && !existing.info.title) existing.info.title = record.title;
      syncExternalTimestamp(existing, record.updatedAt, capabilities);
      return summary(existing);
    }
    return coldSummary(
      record.publicNativeId,
      record.cwd,
      record.title,
      record.updatedAt ?? normalizeTimestamp(null),
    );
  }

  function runSingleFlightLoad(
    rpc: AcpRpc,
    rawSessionId: string,
    request: () => Promise<AcpSessionInitResult>,
  ): Promise<AcpSingleFlightLoadResult> {
    let byId = inFlightLoads.get(rpc);
    if (!byId) {
      byId = new Map();
      inFlightLoads.set(rpc, byId);
    }
    const existing = byId.get(rawSessionId);
    if (existing?.promise) return existing.promise;

    const active: ActiveLoadCapture = { replay: [], configEvents: [] };
    byId.set(rawSessionId, active);
    const promise = (async (): Promise<AcpSingleFlightLoadResult> => {
      try {
        const result = await request();
        return {
          result,
          replay: active.replay,
          ...(active.title !== undefined && { title: active.title }),
          ...(active.updatedAt !== undefined && { updatedAt: active.updatedAt }),
          configEvents: active.configEvents,
        };
      } finally {
        if (byId.get(rawSessionId) === active) byId.delete(rawSessionId);
      }
    })();
    active.promise = promise;
    return promise;
  }

  function routeInFlightLoadUpdate(
    rpc: AcpRpc,
    rawSessionId: string,
    update: AcpSessionUpdate,
  ): boolean {
    const capture = inFlightLoads.get(rpc)?.get(rawSessionId);
    if (!capture) return false;
    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      if (typeof update.title === 'string') capture.title = update.title;
      if (typeof update.updatedAt === 'string') {
        capture.updatedAt = normalizeTimestamp(update.updatedAt);
      }
    } else if (kind === 'config_option_update') {
      capture.configEvents.push({
        kind: 'config_option_update',
        config: decodeAcp(acpSessionInitResult, update, kind),
      });
    } else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      capture.configEvents.push({
        kind: 'current_mode_update',
        currentModeId: update.currentModeId,
      });
    } else if (REPLAY_CONTENT_KINDS.has(kind)) {
      capture.replay.push(update);
    }
    return true;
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
      inFlightLoads.delete(rpc);
    },
    runSingleFlightLoad,
    routeInFlightLoadUpdate,
    isAttached: (entry) => cache.peek(entry.rawSessionId) === entry,
    clear() {
      cache.clear();
    },
  };
}

import { stat } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import { rolloutFile } from './activity.ts';
import {
  itemPlanFingerprint,
  readPaginatedPlanSnapshot,
  type PlanScanState,
} from './legacy-plan.ts';
import {
  inferCodexEffort,
  inferCodexModel,
  inferCodexPermissionMode,
  readPermissionModeSnapshot,
} from './legacy-permission.ts';
import { readLegacyHistorySnapshot, type LegacyScanState } from './legacy-reader.ts';
import { projectLegacyTurn, type TurnFacts } from './legacy-projection.ts';
import {
  estimateLegacyTurnsBytes,
  estimatePlanTurnsBytes,
  type LegacyCall as Call,
  type LegacyItem as Item,
} from './legacy-tools.ts';
import { isChatAgentItem } from './questions.ts';
import type { FullThread, Thread } from './protocol.ts';
import type { RolloutFingerprint } from './rollout-scan.ts';

export { inferCodexEffort, inferCodexModel, inferCodexPermissionMode };
export { isRolloutTool, rolloutToolSource } from './legacy-tools.ts';

interface RolloutLocation {
  file: string;
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
}

export const LEGACY_HISTORY_CACHE_MAX_ENTRIES = 24;
export const LEGACY_HISTORY_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const LEGACY_PLAN_CACHE_MAX_ENTRIES = 32;
export const LEGACY_PLAN_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const LEGACY_PERMISSION_CACHE_MAX_ENTRIES = 64;
export const LEGACY_CACHE_IDLE_TTL_MS = 10 * 60_000;

export interface LegacyHistoryOptions {
  maxLegacyBytes?: number;
  maxPlanBytes?: number;
  ttlMs?: number;
}

interface LegacyCacheEntry {
  nativeId: string;
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
  fingerprint?: RolloutFingerprint;
  state: LegacyScanState;
  turns: Map<string, TurnFacts>;
  estimatedBytes: number;
}

interface PlanCacheEntry {
  nativeId: string;
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
  fingerprint?: RolloutFingerprint;
  state?: PlanScanState;
  turns: Map<string, Call[]>;
  estimatedBytes: number;
}

interface PermissionCacheEntry {
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
  fingerprint?: RolloutFingerprint;
  permissionMode?: string;
  serviceTier?: string;
  serviceTierSeen?: boolean;
  model?: string;
  effort?: string;
  effortSeen?: boolean;
}

export interface RolloutTurnContext {
  permissionMode?: string;
  serviceTier?: string;
  serviceTierSeen?: boolean;
  model?: string;
  effort?: string;
  revision?: string;
}

interface InFlightRead<T> {
  key: string;
  promise: Promise<T>;
}

/** Legacy chat items use generated IDs and omit recorded function/custom calls.
 * The original message identities and tool results are in the native rollout.
 */
export class LegacyHistory {
  private readonly home: string;
  private readonly maxLegacyBytes: number;
  private readonly maxPlanBytes: number;
  private readonly cache: LRUCache<string, LegacyCacheEntry>;
  private readonly planCache: LRUCache<string, PlanCacheEntry>;
  private readonly permissionCache: LRUCache<string, PermissionCacheEntry>;
  private readonly legacyInFlight = new Map<string, InFlightRead<Map<string, TurnFacts>>>();
  private readonly planInFlight = new Map<string, InFlightRead<Map<string, Call[]>>>();
  private readonly permissionInFlight = new Map<string, InFlightRead<RolloutTurnContext>>();

  constructor(home: string, options: LegacyHistoryOptions = {}) {
    this.home = home;
    this.maxLegacyBytes = Math.max(1024, options.maxLegacyBytes ?? LEGACY_HISTORY_CACHE_MAX_BYTES);
    this.maxPlanBytes = Math.max(1024, options.maxPlanBytes ?? LEGACY_PLAN_CACHE_MAX_BYTES);
    const ttl = options.ttlMs ?? LEGACY_CACHE_IDLE_TTL_MS;
    this.cache = new LRUCache<string, LegacyCacheEntry>({
      max: LEGACY_HISTORY_CACHE_MAX_ENTRIES,
      maxSize: this.maxLegacyBytes,
      sizeCalculation: (entry) => Math.max(1024, entry.estimatedBytes),
      ttl,
      updateAgeOnGet: true,
    });
    this.planCache = new LRUCache<string, PlanCacheEntry>({
      max: LEGACY_PLAN_CACHE_MAX_ENTRIES,
      maxSize: this.maxPlanBytes,
      sizeCalculation: (entry) => Math.max(1024, entry.estimatedBytes),
      ttl,
      updateAgeOnGet: true,
    });
    this.permissionCache = new LRUCache<string, PermissionCacheEntry>({
      max: LEGACY_PERMISSION_CACHE_MAX_ENTRIES,
      ttl,
      updateAgeOnGet: true,
    });
  }

  private async runSerialized<T>(
    inFlight: Map<string, InFlightRead<T>>,
    file: string,
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    while (true) {
      const active = inFlight.get(file);
      if (!active) break;
      if (active.key === key) return active.promise;
      await active.promise.catch(() => undefined);
    }
    const entry: InFlightRead<T> = {
      key,
      promise: task(),
    };
    inFlight.set(file, entry);
    try {
      return await entry.promise;
    } finally {
      if (inFlight.get(file) === entry) inFlight.delete(file);
    }
  }

  private async resolveRollout(t: Thread): Promise<RolloutLocation | undefined> {
    if (!t.path) return undefined;
    let file: string | undefined;
    try {
      file = await rolloutFile(this.home, t);
    } catch (error) {
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return undefined;
      throw error;
    }
    if (!file) return undefined;
    let st;
    try {
      st = await stat(file, { bigint: true });
    } catch (error) {
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return undefined;
      throw error;
    }
    return {
      file,
      dev: st.dev,
      ino: st.ino,
      size: Number(st.size),
      revision: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('.'),
    };
  }

  cacheStats(): { legacy: number; plan: number; permission: number } {
    this.cache.purgeStale();
    this.planCache.purgeStale();
    this.permissionCache.purgeStale();
    return {
      legacy: this.cache.size,
      plan: this.planCache.size,
      permission: this.permissionCache.size,
    };
  }

  cacheMemoryStats(): { legacyBytes: number; planBytes: number } {
    this.cache.purgeStale();
    this.planCache.purgeStale();
    return {
      legacyBytes: this.cache.calculatedSize,
      planBytes: this.planCache.calculatedSize,
    };
  }

  async readTurnContext(t: Thread, bypassCache = false): Promise<RolloutTurnContext> {
    const located = await this.resolveRollout(t);
    if (!located) return {};
    const { file, dev, ino, size, revision } = located;
    const cached = bypassCache ? this.permissionCache.peek(file) : this.permissionCache.get(file);
    if (cached?.revision === revision) {
      return {
        permissionMode: cached.permissionMode,
        serviceTier: cached.serviceTier,
        serviceTierSeen: cached.serviceTierSeen,
        model: cached.model,
        effort: cached.effort,
        revision,
      };
    }
    if (bypassCache) {
      const snapshot = await readPermissionModeSnapshot(file, size);
      return {
        permissionMode: snapshot.permissionMode,
        serviceTier: snapshot.serviceTier,
        serviceTierSeen: snapshot.serviceTierSeen,
        model: snapshot.model,
        effort: snapshot.effort,
        revision,
      };
    }
    return this.runSerialized(this.permissionInFlight, file, revision, async () => {
      const latest = this.permissionCache.get(file);
      if (latest?.revision === revision) {
        return {
          permissionMode: latest.permissionMode,
          serviceTier: latest.serviceTier,
          serviceTierSeen: latest.serviceTierSeen,
          model: latest.model,
          effort: latest.effort,
          revision,
        };
      }
      const incremental =
        latest &&
        latest.dev === dev &&
        latest.ino === ino &&
        size > latest.size &&
        latest.fingerprint &&
        size >= latest.fingerprint.completeOffset
          ? {
              fingerprint: latest.fingerprint,
              permissionMode: latest.permissionMode,
              serviceTier: latest.serviceTier,
              serviceTierSeen: latest.serviceTierSeen,
              model: latest.model,
              effort: latest.effort,
              effortSeen: latest.effortSeen,
            }
          : undefined;
      const snapshot = await readPermissionModeSnapshot(file, size, incremental);
      this.permissionCache.set(file, {
        dev,
        ino,
        size,
        revision,
        fingerprint: snapshot.fingerprint,
        permissionMode: snapshot.permissionMode,
        serviceTier: snapshot.serviceTier,
        serviceTierSeen: snapshot.serviceTierSeen,
        model: snapshot.model,
        effort: snapshot.effort,
        effortSeen: snapshot.effortSeen,
      });
      return {
        permissionMode: snapshot.permissionMode,
        serviceTier: snapshot.serviceTier,
        serviceTierSeen: snapshot.serviceTierSeen,
        model: snapshot.model,
        effort: snapshot.effort,
        revision,
      };
    });
  }

  async readPermissionMode(t: Thread, bypassCache = false): Promise<string | undefined> {
    return (await this.readTurnContext(t, bypassCache)).permissionMode;
  }

  private async facts(t: Thread, bypassCache = false) {
    if (t.historyMode !== 'legacy') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, dev, ino, size, revision } = located;
    const cached = bypassCache ? this.cache.peek(file) : this.cache.get(file);
    if (cached?.revision === revision && cached.nativeId === t.id) return cached.turns;
    if (bypassCache) return (await readLegacyHistorySnapshot(file, t.id, size)).turns;
    return this.runSerialized(this.legacyInFlight, file, `${t.id}\0${revision}`, async () => {
      const latest = this.cache.get(file);
      if (latest?.revision === revision && latest.nativeId === t.id) return latest.turns;
      const incremental =
        latest &&
        latest.nativeId === t.id &&
        latest.dev === dev &&
        latest.ino === ino &&
        size > latest.size &&
        latest.fingerprint &&
        size >= latest.fingerprint.completeOffset
          ? { fingerprint: latest.fingerprint, state: latest.state }
          : undefined;
      try {
        const snapshot = await readLegacyHistorySnapshot(file, t.id, size, incremental);
        this.cache.purgeStale();
        const estimatedBytes = estimateLegacyTurnsBytes(snapshot.turns);
        if (estimatedBytes <= this.maxLegacyBytes) {
          this.cache.set(file, {
            nativeId: t.id,
            dev,
            ino,
            size,
            revision,
            fingerprint: snapshot.fingerprint,
            state: snapshot.state,
            turns: snapshot.turns,
            estimatedBytes,
          });
        } else {
          this.cache.delete(file);
        }
        return snapshot.turns;
      } catch (error) {
        this.cache.delete(file);
        throw error;
      }
    });
  }

  private async planFacts(t: Thread, bypassCache = false) {
    if (t.historyMode !== 'paginated') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, dev, ino, size, revision } = located;
    const cached = bypassCache ? this.planCache.peek(file) : this.planCache.get(file);
    if (cached?.revision === revision && cached.nativeId === t.id) return cached.turns;
    if (bypassCache) return (await readPaginatedPlanSnapshot(file, t.id, size)).result;
    return this.runSerialized(this.planInFlight, file, `${t.id}\0${revision}`, async () => {
      const latest = this.planCache.get(file);
      if (latest?.revision === revision && latest.nativeId === t.id) return latest.turns;
      const incremental =
        latest &&
        latest.nativeId === t.id &&
        latest.dev === dev &&
        latest.ino === ino &&
        size > latest.size &&
        latest.fingerprint &&
        latest.state &&
        size >= latest.fingerprint.completeOffset
          ? { fingerprint: latest.fingerprint, state: latest.state }
          : undefined;
      try {
        const snapshot = await readPaginatedPlanSnapshot(file, t.id, size, incremental);
        this.planCache.purgeStale();
        const estimatedBytes = estimatePlanTurnsBytes(snapshot.result);
        if (estimatedBytes <= this.maxPlanBytes) {
          this.planCache.set(file, {
            nativeId: t.id,
            dev,
            ino,
            size,
            revision,
            fingerprint: snapshot.fingerprint,
            state: snapshot.state,
            turns: snapshot.result,
            estimatedBytes,
          });
        } else {
          this.planCache.delete(file);
        }
        return snapshot.result;
      } catch (error) {
        this.planCache.delete(file);
        throw error;
      }
    });
  }

  private async projectPaginatedPlans(t: FullThread, bypassCache = false): Promise<FullThread> {
    const byTurn = await this.planFacts(t, bypassCache);
    if (!byTurn?.size) return t;
    let changed = false;
    const turns = t.turns.map((turn) => {
      const rolloutPlans = byTurn.get(turn.id);
      if (!rolloutPlans?.length) return turn;
      const existingIds = new Set(turn.items.map((i) => i.id));
      const existingFpToItemId = new Map<string, string>();
      for (const item of turn.items) {
        const fp = itemPlanFingerprint(item);
        if (fp && !existingFpToItemId.has(fp)) existingFpToItemId.set(fp, item.id);
      }
      const anchorOrderByItemId = new Map<string, number>();
      const missing: Array<Call & { order: number }> = [];
      for (let order = 0; order < rolloutPlans.length; order++) {
        const c = rolloutPlans[order];
        if (existingIds.has(c.item.id)) {
          anchorOrderByItemId.set(c.item.id, order);
          continue;
        }
        if (c.item.id.startsWith('plan-update-')) {
          const fp = itemPlanFingerprint(c.item);
          const matchedId = fp ? existingFpToItemId.get(fp) : undefined;
          if (matchedId) {
            if (!anchorOrderByItemId.has(matchedId)) anchorOrderByItemId.set(matchedId, order);
            continue;
          }
        }
        missing.push({ ...c, order });
      }
      if (!missing.length) return turn;
      changed = true;
      let chat = 0;
      let index = 0;
      const items: Item[] = [];
      const flushBeforeChat = () => {
        while (index < missing.length && missing[index].chatOffset <= chat) {
          items.push(missing[index++].item);
        }
      };
      for (const item of turn.items) {
        if (item.type === 'userMessage' || isChatAgentItem(item)) {
          flushBeforeChat();
          chat++;
        } else {
          const anchorOrder = anchorOrderByItemId.get(item.id);
          if (anchorOrder !== undefined) {
            while (
              index < missing.length &&
              missing[index].chatOffset <= chat &&
              missing[index].order < anchorOrder
            ) {
              items.push(missing[index++].item);
            }
          } else if (typeof item.startedAtMs === 'number') {
            while (index < missing.length && missing[index].chatOffset === chat) {
              const candidateAt = missing[index].item.startedAtMs;
              if (typeof candidateAt !== 'number' || candidateAt > item.startedAtMs) break;
              items.push(missing[index++].item);
            }
          }
        }
        items.push(item);
      }
      items.push(...missing.slice(index).map((c) => c.item));
      return { ...turn, items };
    });
    return changed ? { ...t, turns } : t;
  }

  async readItem(t: Thread, turnId: string, itemId: string) {
    return (await this.facts(t))?.get(turnId)?.calls.get(itemId)?.item;
  }

  async project(t: FullThread, bypassCache = false): Promise<FullThread> {
    if (!t.turns.length) return t;
    if (t.historyMode === 'paginated') return this.projectPaginatedPlans(t, bypassCache);
    const byTurn = await this.facts(t, bypassCache);
    if (!byTurn) return t;
    return {
      ...t,
      turns: t.turns.map((turn) => {
        const facts = byTurn.get(turn.id);
        if (!facts) return turn;
        return projectLegacyTurn(turn, facts);
      }),
    };
  }
}

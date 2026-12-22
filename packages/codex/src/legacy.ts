import { stat } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import { rolloutFile } from './activity.ts';
import {
  itemPlanFingerprint,
  readPaginatedPlanSnapshot,
  type PlanScanState,
} from './legacy-plan.ts';
import { inferCodexPermissionMode, readPermissionModeSnapshot } from './legacy-permission.ts';
import { readLegacyHistorySnapshot, type LegacyScanState } from './legacy-reader.ts';
import { projectLegacyTurn, type TurnFacts } from './legacy-projection.ts';
import type { LegacyCall as Call, LegacyItem as Item } from './legacy-tools.ts';
import { asyncQuestions } from './questions.ts';
import type { FullThread, Thread } from './protocol.ts';
import type { RolloutFingerprint } from './rollout-scan.ts';

export { inferCodexPermissionMode };
export { isRolloutTool, rolloutToolSource } from './legacy-tools.ts';

interface RolloutLocation {
  file: string;
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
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
}

interface PermissionCacheEntry {
  dev: bigint;
  ino: bigint;
  size: number;
  revision: string;
  fingerprint?: RolloutFingerprint;
  permissionMode?: string;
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
  private readonly cache = new LRUCache<string, LegacyCacheEntry>({ max: 24 });
  private readonly planCache = new LRUCache<string, PlanCacheEntry>({ max: 32 });
  private readonly permissionCache = new LRUCache<string, PermissionCacheEntry>({ max: 64 });
  private readonly legacyInFlight = new Map<string, InFlightRead<Map<string, TurnFacts>>>();
  private readonly planInFlight = new Map<string, InFlightRead<Map<string, Call[]>>>();
  private readonly permissionInFlight = new Map<string, InFlightRead<string | undefined>>();

  constructor(home: string) {
    this.home = home;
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

  async readPermissionMode(t: Thread): Promise<string | undefined> {
    const located = await this.resolveRollout(t);
    if (!located) return undefined;
    const { file, dev, ino, size, revision } = located;
    const cached = this.permissionCache.get(file);
    if (cached?.revision === revision) return cached.permissionMode;
    return this.runSerialized(this.permissionInFlight, file, revision, async () => {
      const latest = this.permissionCache.get(file);
      if (latest?.revision === revision) return latest.permissionMode;
      const incremental =
        latest &&
        latest.dev === dev &&
        latest.ino === ino &&
        size > latest.size &&
        latest.fingerprint &&
        size >= latest.fingerprint.completeOffset
          ? { fingerprint: latest.fingerprint, permissionMode: latest.permissionMode }
          : undefined;
      const snapshot = await readPermissionModeSnapshot(file, size, incremental);
      this.permissionCache.set(file, {
        dev,
        ino,
        size,
        revision,
        fingerprint: snapshot.fingerprint,
        permissionMode: snapshot.permissionMode,
      });
      return snapshot.permissionMode;
    });
  }

  private async facts(t: Thread) {
    if (t.historyMode !== 'legacy') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, dev, ino, size, revision } = located;
    const cached = this.cache.get(file);
    if (cached?.revision === revision && cached.nativeId === t.id) return cached.turns;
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
        this.cache.set(file, {
          nativeId: t.id,
          dev,
          ino,
          size,
          revision,
          fingerprint: snapshot.fingerprint,
          state: snapshot.state,
          turns: snapshot.turns,
        });
        return snapshot.turns;
      } catch (error) {
        this.cache.delete(file);
        throw error;
      }
    });
  }

  private async planFacts(t: Thread) {
    if (t.historyMode !== 'paginated') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, dev, ino, size, revision } = located;
    const cached = this.planCache.get(file);
    if (cached?.revision === revision && cached.nativeId === t.id) return cached.turns;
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
        this.planCache.set(file, {
          nativeId: t.id,
          dev,
          ino,
          size,
          revision,
          fingerprint: snapshot.fingerprint,
          state: snapshot.state,
          turns: snapshot.result,
        });
        return snapshot.result;
      } catch (error) {
        this.planCache.delete(file);
        throw error;
      }
    });
  }

  private async projectPaginatedPlans(t: FullThread): Promise<FullThread> {
    const byTurn = await this.planFacts(t);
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
        if (
          item.type === 'userMessage' ||
          (item.type === 'agentMessage' && !asyncQuestions(item))
        ) {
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

  async project(t: FullThread): Promise<FullThread> {
    if (!t.turns.length) return t;
    if (t.historyMode === 'paginated') return this.projectPaginatedPlans(t);
    const byTurn = await this.facts(t);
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

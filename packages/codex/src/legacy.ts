import { stat } from 'node:fs/promises';
import { rolloutFile } from './activity.ts';
import { itemPlanFingerprint, readPaginatedPlanHistory } from './legacy-plan.ts';
import { inferCodexPermissionMode, readPermissionModeFromFile } from './legacy-permission.ts';
import { readLegacyHistory } from './legacy-reader.ts';
import { projectLegacyTurn, type TurnFacts } from './legacy-projection.ts';
import type { LegacyCall as Call, LegacyItem as Item } from './legacy-tools.ts';
import { asyncQuestions } from './questions.ts';
import type { FullThread, Thread } from './protocol.ts';

export { inferCodexPermissionMode };
export { isRolloutTool } from './legacy-tools.ts';

/** Legacy chat items use generated IDs and omit recorded function/custom calls.
 * The original message identities and tool results are in the native rollout.
 */
export class LegacyHistory {
  private readonly home: string;
  private readonly cache = new Map<string, { revision: string; turns: Map<string, TurnFacts> }>();
  private readonly planCache = new Map<string, { revision: string; turns: Map<string, Call[]> }>();
  private readonly permissionCache = new Map<
    string,
    { revision: string; permissionMode?: string }
  >();

  constructor(home: string) {
    this.home = home;
  }

  private async resolveRollout(
    t: Thread,
  ): Promise<{ file: string; revision: string; size: number } | undefined> {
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
      revision: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('.'),
      size: Number(st.size),
    };
  }

  async readPermissionMode(t: Thread): Promise<string | undefined> {
    const located = await this.resolveRollout(t);
    if (!located) return undefined;
    const { file, revision, size } = located;
    const cached = this.permissionCache.get(file);
    if (cached?.revision === revision) return cached.permissionMode;
    const permissionMode = await readPermissionModeFromFile(file, size);
    if (this.permissionCache.size >= 64) {
      this.permissionCache.delete(this.permissionCache.keys().next().value!);
    }
    this.permissionCache.set(file, { revision, permissionMode });
    return permissionMode;
  }

  private async facts(t: Thread) {
    if (t.historyMode !== 'legacy') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, revision, size } = located;
    const previous = this.cache.get(file);
    let byTurn: Map<string, TurnFacts>;
    if (previous?.revision === revision) byTurn = previous.turns;
    else {
      byTurn = await readLegacyHistory(file, t.id, size);
      // Only retain a bounded working set of transcripts with expanded rich history.
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(file, { revision, turns: byTurn });
    }
    return byTurn;
  }

  private async planFacts(t: Thread) {
    if (t.historyMode !== 'paginated') return;
    const located = await this.resolveRollout(t);
    if (!located) return;
    const { file, revision, size } = located;
    const previous = this.planCache.get(file);
    if (previous?.revision === revision) return previous.turns;
    const byTurn = await readPaginatedPlanHistory(file, t.id, size);
    if (this.planCache.size >= 32) this.planCache.delete(this.planCache.keys().next().value!);
    this.planCache.set(file, { revision, turns: byTurn });
    return byTurn;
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

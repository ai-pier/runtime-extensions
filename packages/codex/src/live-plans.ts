import type { ChangesCallbacks, LivePlanUpdate } from './notifications.ts';
import { isUpdatePlanTool, planExplanation, planFingerprint, planSteps } from './plan.ts';
import type { FullThread } from './protocol.ts';
import type { ThreadIdleReaper } from './thread-idle-reaper.ts';

export interface LivePlanStore {
  callbacks: ChangesCallbacks;
  merge(t: FullThread): FullThread;
  clear(): void;
}

const livePlanKey = (threadId: string, turnId: string) => `${threadId}\0${turnId}`;

export function createLivePlanStore(threadIdleReaper: ThreadIdleReaper): LivePlanStore {
  const livePlans = new Map<string, LivePlanUpdate & { ended: boolean }>();

  const callbacks: ChangesCallbacks = {
    onPlanUpdated(update) {
      const key = livePlanKey(update.threadId, update.turnId);
      livePlans.delete(key);
      if (livePlans.size >= 128) livePlans.delete(livePlans.keys().next().value!);
      livePlans.set(key, { ...update, ended: false });
    },
    onTurnStarted(threadId, turnId) {
      threadIdleReaper.markActive(threadId);
      for (const [key, entry] of livePlans) {
        if (entry.threadId === threadId && entry.ended && entry.turnId !== turnId) {
          livePlans.delete(key);
        }
      }
    },
    onTurnEnded(threadId, turnId) {
      const entry = livePlans.get(livePlanKey(threadId, turnId));
      if (entry) entry.ended = true;
      threadIdleReaper.markIdle(threadId);
    },
    onThreadReset(threadId) {
      threadIdleReaper.forget(threadId);
      for (const [key, entry] of livePlans) {
        if (entry.threadId === threadId) livePlans.delete(key);
      }
    },
  };

  function merge(t: FullThread): FullThread {
    if (!livePlans.size || !t.turns.length) return t;
    let changed = false;
    const turns = t.turns.map((current) => {
      const key = livePlanKey(t.id, current.id);
      const live = livePlans.get(key);
      if (!live) return current;
      if (live.ended || current.status !== 'inProgress') {
        livePlans.delete(key);
        return current;
      }
      const liveFp = planFingerprint(live.steps, live.explanation);
      const existingPlans: Array<{ fp: string; atMs?: number }> = [];
      for (const entry of current.items) {
        if (
          entry.type !== 'dynamicToolCall' ||
          !isUpdatePlanTool(entry.tool) ||
          entry.success === false ||
          entry.status === 'failed' ||
          entry.status === 'error' ||
          entry.status === 'declined' ||
          entry.status === 'interrupted' ||
          entry.status === 'cancelled' ||
          entry.status === 'canceled'
        )
          continue;
        const steps = planSteps(entry.arguments);
        if (!steps?.length) continue;
        existingPlans.push({
          fp: planFingerprint(steps, planExplanation(entry.arguments)),
          atMs: typeof entry.startedAtMs === 'number' ? entry.startedAtMs : undefined,
        });
      }
      const lastExisting = existingPlans.at(-1);
      const rolloutSynced =
        lastExisting?.fp === liveFp ||
        (lastExisting?.atMs !== undefined && lastExisting.atMs > live.updatedAtMs);
      if (rolloutSynced) return current;
      changed = true;
      const liveItem: FullThread['turns'][number]['items'][number] = {
        id: 'live-plan',
        type: 'dynamicToolCall',
        tool: 'update_plan',
        status: 'inProgress',
        arguments: {
          ...(live.explanation && { explanation: live.explanation }),
          plan: live.steps.map((s) => ({ step: s.text, status: s.status })),
        },
        startedAtMs: live.updatedAtMs,
      };
      // Keep the live plan before any trailing closing answer so exchanges and mention digests never lose the reply.
      let insertAt = current.items.length;
      while (
        insertAt > 0 &&
        current.items[insertAt - 1].type === 'agentMessage' &&
        current.items[insertAt - 1].phase === 'final_answer'
      ) {
        insertAt--;
      }
      const items = [...current.items];
      items.splice(insertAt, 0, liveItem);
      return { ...current, items };
    });
    return changed ? { ...t, turns } : t;
  }

  return {
    callbacks,
    merge,
    clear() {
      livePlans.clear();
    },
  };
}

import { open, realpath, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { LRUCache } from 'lru-cache';
import { normalizeWaiting, type Activity, type ActivityWaitItem } from '@ai-pier/core';
import { mtimeNsToMs, summary, type FullThread, type Thread } from './protocol.ts';
import { CodexNativeGroupResolver } from './native-groups.ts';
import type { RolloutReconcileIndex } from './rollout-reconcile-index.ts';
import {
  isRolloutTransientRecoveryFrame,
  parseRolloutTransientEvent,
  withTransientNotice,
  type TransientActivityNotice,
  type TransientNoticeStore,
} from './transient-notices.ts';
import { heldCodexWriters } from './writer-locks.ts';
import {
  childThreadWaitItems,
  collabCallsFromItems,
  collabCallsFromRolloutRows,
  mergeThreadWaits,
  scanCollabWaits,
  type CollabCall,
} from './waits.ts';

const TAIL_BYTES = 96 * 1024;
// Turn-scoped activity becomes stale after twenty minutes.
const WORKING_FRESH_MS = 20 * 60_000;
interface TailFact {
  state: 'open' | 'idle' | 'failed' | 'interrupted';
  at?: string;
  turnId?: string;
  lastActivityAt?: string;
}
export interface CodexActivityObservation {
  activity: Activity;
  writerHeld: boolean;
  activeTurnId?: string;
  rolloutUpdatedAtSec?: number;
  rolloutUpdatedAtMs?: number;
}
const unknown: Activity = { state: 'unknown' };

export function nativeStatus(t: Thread): Activity | undefined {
  if (t.status.type === 'systemError') return { state: 'failed' };
  if (t.status.type !== 'active') return undefined;
  if (t.status.activeFlags?.includes('waitingOnApproval')) return { state: 'waiting-approval' };
  if (t.status.activeFlags?.includes('waitingOnUserInput')) return { state: 'waiting-input' };
  return { state: 'running' };
}

interface TailScan {
  fact?: TailFact;
  calls: CollabCall[];
  transientNotice?: TransientActivityNotice;
  rolloutUpdatedAtSec?: number;
  rolloutUpdatedAtMs?: number;
}

function tailScan(raw: string): TailScan {
  // Ignore a partial final record and tool completions attributed to an older turn.
  const rows = raw.slice(0, raw.lastIndexOf('\n') + 1).split('\n');
  let openFrames: unknown[] = [];
  let lifecycle: TailFact | undefined;
  let continuation: TailFact | undefined;
  let transientNotice: TransientActivityNotice | undefined;
  let transientAttempts = 0;
  for (const row of rows) {
    let frame;
    try {
      frame = JSON.parse(row);
    } catch {
      continue;
    }
    if (frame?.type === 'event_msg') {
      const event = frame.payload;
      const at = typeof frame.timestamp === 'string' ? frame.timestamp : undefined;
      const turnId = typeof event?.turn_id === 'string' ? event.turn_id : undefined;
      switch (event?.type) {
        case 'task_complete':
        case 'turn_complete':
        case 'turn_aborted':
          if (!lifecycle?.turnId || !turnId || lifecycle.turnId === turnId) {
            const state =
              event.type === 'turn_aborted' ? 'interrupted' : event.error ? 'failed' : 'idle';
            lifecycle = { state, at, turnId };
            openFrames = [];
            transientNotice = undefined;
            transientAttempts = 0;
          }
          continue;
        case 'task_started':
        case 'turn_started':
          lifecycle = { state: 'open', at, turnId };
          openFrames = [];
          transientNotice = undefined;
          transientAttempts = 0;
          continue;
        case 'item_completed':
          if (!lifecycle) continuation = { state: 'open', at, turnId };
          else if (lifecycle.state === 'open' && lifecycle.turnId === turnId)
            lifecycle.lastActivityAt = at;
          break;
      }
    }
    // Only retain collab frames from the current open turn; terminal turn
    // events clear earlier snapshots so historical subagents are never resurrected.
    if (!lifecycle || lifecycle.state === 'open') {
      openFrames.push(frame);
      const parsedTransient = parseRolloutTransientEvent(frame);
      if (parsedTransient) {
        if (
          !(
            parsedTransient.kind === 'warning' &&
            transientNotice &&
            transientNotice.kind !== 'warning'
          )
        ) {
          const attempt = parsedTransient.countAttempt
            ? Math.max(transientAttempts + 1, parsedTransient.reportedAttempt ?? 0)
            : parsedTransient.reportedAttempt;
          if (attempt !== undefined) transientAttempts = attempt;
          transientNotice = {
            kind: parsedTransient.kind,
            message: parsedTransient.message,
            ...(attempt !== undefined && { attempt }),
            ...(parsedTransient.at && { at: parsedTransient.at }),
          };
        }
      } else if (isRolloutTransientRecoveryFrame(frame)) {
        transientNotice = undefined;
        transientAttempts = 0;
      }
    }
  }
  return {
    fact: lifecycle ?? continuation,
    calls: collabCallsFromRolloutRows(openFrames),
    ...(transientNotice && (!lifecycle || lifecycle.state === 'open') && { transientNotice }),
  };
}

function turnCollabCalls(t: Thread, activeTurnId?: string): CollabCall[] {
  const turns = (t as FullThread).turns;
  if (!Array.isArray(turns)) return [];
  const openTurns = turns.filter(
    (turn) =>
      turn.status === 'inProgress' || (activeTurnId !== undefined && turn.id === activeTurnId),
  );
  return collabCallsFromItems(openTurns.flatMap((turn) => turn.items ?? []));
}

function liveCollabWaits(
  t: Thread,
  scan: TailScan | undefined,
  activeTurnId?: string,
): ActivityWaitItem[] {
  const turnCalls = turnCollabCalls(t, activeTurnId);
  // Prefer authoritative open-turn items from app-server when present so a
  // lagging rollout tail cannot resurrect a subagent that was already closed.
  return scanCollabWaits(turnCalls.length > 0 ? turnCalls : (scan?.calls ?? []));
}

function withWaits(activity: Activity, waits: readonly ActivityWaitItem[]): Activity {
  const normalized = normalizeWaiting(waits);
  return normalized ? { ...activity, waiting: normalized } : activity;
}

function observation(
  t: Thread,
  scan: TailScan | undefined,
  writerHeld: boolean,
  catalogWaits: readonly ActivityWaitItem[] = [],
  transientNotices?: TransientNoticeStore,
): CodexActivityObservation {
  const fact = scan?.fact;
  const turns = Array.isArray((t as FullThread).turns) ? (t as FullThread).turns : undefined;
  const applyTransient = (activity: Activity, activeTurnId?: string) =>
    transientNotices
      ? transientNotices.resolveForActivity(t.id, activity, {
          activeTurnId,
          turns,
          fallback: scan?.transientNotice,
        })
      : withTransientNotice(activity, scan?.transientNotice);
  const rollout = {
    ...(scan?.rolloutUpdatedAtSec !== undefined && {
      rolloutUpdatedAtSec: scan.rolloutUpdatedAtSec,
    }),
    ...(scan?.rolloutUpdatedAtMs !== undefined && {
      rolloutUpdatedAtMs: scan.rolloutUpdatedAtMs,
    }),
  };
  const native = nativeStatus(t);
  if (native) {
    const waits =
      native.state === 'failed'
        ? catalogWaits
        : mergeThreadWaits(liveCollabWaits(t, scan), catalogWaits);
    return { activity: applyTransient(withWaits(native, waits)), writerHeld, ...rollout };
  }
  // Terminal, idle, and unloaded threads never resurrect historical collab
  // snapshots from completed turns; only live catalog child threads remain waited.
  if (fact && fact.state !== 'open')
    return {
      activity: applyTransient(withWaits({ state: fact.state, since: fact.at }, catalogWaits)),
      writerHeld,
      ...rollout,
    };
  if (writerHeld && freshOpenTurn(t, fact)) {
    const waits = mergeThreadWaits(liveCollabWaits(t, scan, fact.turnId), catalogWaits);
    return {
      activity: applyTransient(withWaits({ state: 'running', since: fact.at }, waits), fact.turnId),
      writerHeld,
      activeTurnId: fact.turnId,
      ...rollout,
    };
  }
  return {
    activity: applyTransient(
      withWaits(t.status.type === 'idle' ? { state: 'idle' } : unknown, catalogWaits),
    ),
    writerHeld,
    ...rollout,
  };
}

function freshOpenTurn(t: Thread, fact: TailFact | undefined): fact is TailFact {
  if (t.status.type !== 'notLoaded' || fact?.state !== 'open') return false;
  const at = Date.parse(fact.lastActivityAt ?? fact.at ?? '');
  return Number.isFinite(at) && Date.now() - at <= WORKING_FRESH_MS;
}

const TAIL_CACHE_MAX = 1024;
const TAIL_CACHE_IDLE_TTL_MS = 15 * 60_000;

export async function rolloutFile(home: string, t: Thread, resolvedHome?: string) {
  if (!t.path || !/^[\w-]+$/.test(t.id)) return undefined;
  const path = await realpath(t.path);
  const homeRoot = resolvedHome ?? (await realpath(home));
  const parts = relative(homeRoot, path).split(sep);
  if (!['sessions', 'archived_sessions'].includes(parts[0])) return undefined;
  const name = basename(path, '.jsonl');
  if (basename(path) !== name + '.jsonl') return undefined;
  // A rotated Codex rollout can end in <thread id>_<rollout id>. Native metadata
  // supplies the path, so never choose between old and current rollouts by filename order.
  const suffix = /_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  return name.endsWith('-' + t.id) || name.replace(suffix, '').endsWith('-' + t.id)
    ? path
    : undefined;
}

export class ActivityReader {
  private readonly home: string;
  private resolvedHome: string | undefined;
  private readonly rolloutIndex: RolloutReconcileIndex | undefined;
  private readonly transientNotices: TransientNoticeStore | undefined;
  private readonly cache = new LRUCache<string, { revision: string; scan: TailScan }>({
    max: TAIL_CACHE_MAX,
    ttl: TAIL_CACHE_IDLE_TTL_MS,
    updateAgeOnGet: true,
  });
  private readonly nativeGroups: CodexNativeGroupResolver;
  private catalogWaitsByParent = new Map<string, ActivityWaitItem[]>();
  constructor(
    home: string,
    rolloutIndex?: RolloutReconcileIndex,
    transientNotices?: TransientNoticeStore,
  ) {
    this.home = home;
    this.rolloutIndex = rolloutIndex;
    this.transientNotices = transientNotices;
    this.nativeGroups = new CodexNativeGroupResolver(home);
  }

  applyTransientNotice(t: Thread, activity: Activity): Activity {
    return this.transientNotices
      ? this.transientNotices.resolveForActivity(t.id, activity)
      : activity;
  }

  private async getResolvedHome(): Promise<string> {
    if (!this.resolvedHome) {
      this.resolvedHome = await realpath(this.home);
    }
    return this.resolvedHome;
  }

  resolveNativeGroups(t: Thread) {
    return this.nativeGroups.resolve(t);
  }

  async hasWriter(nativeId: string) {
    return (await heldCodexWriters(this.home, [nativeId])).has(nativeId);
  }

  async observe(t: Thread | FullThread): Promise<CodexActivityObservation> {
    const [scan, writerHeld] = await Promise.all([
      this.readTail(t),
      t.status.type === 'notLoaded' ? this.hasWriter(t.id) : false,
    ]);
    return observation(
      t,
      scan,
      writerHeld,
      this.catalogWaitsByParent.get(t.id) ?? [],
      this.transientNotices,
    );
  }

  async session(t: Thread) {
    const scan = await this.readTail(t);
    const [writerHeld, nativeGroups] = await Promise.all([
      freshOpenTurn(t, scan?.fact) ? this.hasWriter(t.id) : false,
      this.nativeGroups.resolve(t),
    ]);
    return {
      ...summary(t, scan, nativeGroups),
      activity: observation(
        t,
        scan,
        writerHeld,
        this.catalogWaitsByParent.get(t.id) ?? [],
        this.transientNotices,
      ).activity,
    };
  }

  async sessions(threads: Thread[]) {
    const records: { thread: Thread; scan?: TailScan }[] = [];
    // Bounded descriptor usage even when a profile has thousands of native sessions.
    for (let i = 0; i < threads.length; i += 12) {
      records.push(
        ...(await Promise.all(
          threads.slice(i, i + 12).map(async (thread) => ({
            thread,
            scan: await this.readTail(thread),
          })),
        )),
      );
    }
    const scanById = new Map(records.map((record) => [record.thread.id, record.scan]));
    const childrenByParent = new Map<string, Thread[]>();
    for (const thread of threads) {
      if (!thread.parentThreadId) continue;
      const siblings = childrenByParent.get(thread.parentThreadId) ?? [];
      siblings.push(thread);
      childrenByParent.set(thread.parentThreadId, siblings);
    }
    const candidates = records.filter(({ thread, scan }) => freshOpenTurn(thread, scan?.fact));
    const [held, groupsById] = await Promise.all([
      heldCodexWriters(
        this.home,
        candidates.map(({ thread }) => thread.id),
      ),
      this.nativeGroups.resolveBatch(threads),
    ]);
    const nextCatalogWaits = new Map<string, ActivityWaitItem[]>();
    const results = records.map(({ thread, scan }) => {
      const children = childrenByParent.get(thread.id) ?? [];
      const catalogWaits = childThreadWaitItems(
        children.map((child) => {
          const childFact = scanById.get(child.id)?.fact;
          return {
            id: child.id,
            name: child.name,
            parentThreadId: child.parentThreadId,
            status: child.status,
            fresh: freshOpenTurn(child, childFact),
            ...(childFact?.at && { since: childFact.at }),
          };
        }),
      );
      if (catalogWaits.length > 0) nextCatalogWaits.set(thread.id, catalogWaits);
      return {
        ...summary(thread, scan, groupsById.get(thread.id)),
        activity: observation(
          thread,
          scan,
          held.has(thread.id),
          catalogWaits,
          this.transientNotices,
        ).activity,
      };
    });
    this.catalogWaitsByParent = nextCatalogWaits;
    return results;
  }

  private async readTail(t: Thread): Promise<TailScan | undefined> {
    try {
      const homeRoot = await this.getResolvedHome();
      let file = await rolloutFile(this.home, t, homeRoot);
      if (!file && !t.path && this.rolloutIndex) {
        const discovered = await this.rolloutIndex.findPathById(t.id);
        if (discovered) {
          file = await rolloutFile(this.home, { ...t, path: discovered }, homeRoot);
        }
      }
      if (!file) return;
      const st = await stat(file, { bigint: true });
      const revision = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('.');
      const cached = this.cache.get(file);
      if (cached?.revision === revision) return cached.scan;
      const handle = await open(file, 'r');
      try {
        const length = Math.min(TAIL_BYTES, Number(st.size));
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, Number(st.size) - length);
        const scan: TailScan = {
          ...tailScan(buf.subarray(0, bytesRead).toString('utf8')),
          rolloutUpdatedAtSec: Number(st.mtimeNs / 1_000_000_000n),
          rolloutUpdatedAtMs: mtimeNsToMs(st.mtimeNs),
        };
        this.cache.set(file, { revision, scan });
        return scan;
      } finally {
        await handle.close();
      }
    } catch (error) {
      // A rollout disappearing is normal for rotated histories and archived sessions.
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return;
      throw error;
    }
  }
}

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ActivityWaitItem } from '@ai-pier/core';
import { readNativeUndeliveredInbox } from './app-undelivered-inbox.ts';
import {
  childWaitItems,
  listActiveChildSummaries,
  listChildSummaryState,
  type ActiveChildSummary,
  type StoredSession,
} from './store.ts';
import { readTranscriptWaitSnapshot, type TranscriptWaitSnapshot } from './wait-reader.ts';
import { readTerminalTaskStepIds } from './wait-step-authority.ts';

export {
  clearWaitReaderCache,
  readTranscriptWaitItems,
  readTranscriptWaitSnapshot,
  type TranscriptWaitSnapshot,
} from './wait-reader.ts';
export { clearWaitStepAuthorityCache } from './wait-step-authority.ts';
export {
  createWaitScanner,
  scanTranscriptWaits,
  type ScanTranscriptOptions,
  type WaitScanResult,
  type WaitScanner,
  type WaitScannerOptions,
  type WaitTranscriptRow,
} from './wait-scanner.ts';

/**
 * DB authority projection consumed by {@link reconcileWaitItems}. The summary
 * DB is the single source of truth for live subagents when `dbAvailable`.
 */
export interface ChildWaitAuthority {
  dbAvailable: boolean;
  active: ReadonlyArray<{
    id: string;
    role?: string;
    title?: string;
    updatedAt?: string;
  }>;
  inactiveIds: ReadonlySet<string>;
}

/**
 * A transcript-only subagent id absent from the DB is tolerated only while it
 * could plausibly be a freshly spawned row not yet flushed. Older unknown ids
 * are ghosts and must stay hidden.
 */
export const SUBAGENT_DB_GRACE_MS = 2 * 60_000;

/** Merge DB-derived child waits with transcript waits, de-duplicating by id. */
export function mergeWaitItems(...groups: Array<readonly ActivityWaitItem[]>): ActivityWaitItem[] {
  const byKey = new Map<string, ActivityWaitItem>();
  const order: string[] = [];
  for (const group of groups) {
    for (const item of group) {
      const key = item.id ? `${item.kind}:${item.id}` : `${item.kind}:${item.label ?? ''}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...item });
        order.push(key);
        continue;
      }
      const merged: ActivityWaitItem = { ...existing };
      if (!merged.label && item.label) merged.label = item.label;
      if (!merged.since && item.since) merged.since = item.since;
      // Same native identity observed from two sources is one actor; keep the
      // larger declared multiplicity rather than adding observations.
      merged.count = Math.max(merged.count ?? 1, item.count ?? 1);
      byKey.set(key, merged);
    }
  }
  return order.map((key) => byKey.get(key)!);
}

function withinSubagentGrace(since: string | undefined, nowMs: number): boolean {
  if (!since) return false;
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed <= SUBAGENT_DB_GRACE_MS;
}

/**
 * Apply the summary DB as the authority for subagent liveness. When the DB is
 * available, inactive ids are hard-blocked and unknown ids survive only inside
 * the spawn grace window. Transcript Role labels supplement active DB rows
 * (they take precedence over a title-only fallback); tasks/timers are
 * transcript-only and pass through untouched.
 */
export function reconcileWaitItems(
  authority: ChildWaitAuthority | undefined,
  transcript: readonly ActivityWaitItem[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  const byKey = new Map<string, ActivityWaitItem>();
  const order: string[] = [];
  const activeKeys = new Set<string>();
  const titleFallbackKeys = new Set<string>();

  const put = (item: ActivityWaitItem): string => {
    const key = item.id ? `${item.kind}:${item.id}` : `${item.kind}:${item.label ?? ''}`;
    if (!byKey.has(key)) {
      byKey.set(key, { ...item });
      order.push(key);
    }
    return key;
  };

  if (authority) {
    for (const child of authority.active) {
      const key = put({
        kind: 'subagent',
        id: child.id,
        label: child.role || child.title || undefined,
        since: child.updatedAt,
      });
      activeKeys.add(child.id);
      if (!child.role && child.title) titleFallbackKeys.add(key);
    }
  }

  for (const item of transcript) {
    if (item.kind === 'subagent' && item.id && authority?.dbAvailable) {
      if (authority.inactiveIds.has(item.id)) continue;
      if (!activeKeys.has(item.id) && !withinSubagentGrace(item.since, nowMs)) continue;
    }

    const key = put(item);
    const existing = byKey.get(key);
    if (existing && existing !== item) {
      // A transcript Role is more specific than a DB title fallback.
      if (
        item.kind === 'subagent' &&
        item.label &&
        titleFallbackKeys.has(key) &&
        !authority?.active.some((child) => child.id === item.id && child.role)
      ) {
        existing.label = item.label;
        titleFallbackKeys.delete(key);
      } else if (!existing.label && item.label) {
        existing.label = item.label;
      }
      if (!existing.since && item.since) existing.since = item.since;
      existing.count = Math.max(existing.count ?? 1, item.count ?? 1);
    }
  }

  return order.map((key) => byKey.get(key)!);
}

export function groupChildrenByParent(
  children: readonly ActiveChildSummary[],
): Map<string, ActiveChildSummary[]> {
  const groups = new Map<string, ActiveChildSummary[]>();
  for (const child of children) {
    const group = groups.get(child.parentId);
    if (group) group.push(child);
    else groups.set(child.parentId, [child]);
  }
  return groups;
}

export interface WaitDeepScanContext {
  hasActiveWriter?: boolean;
  hasManagedActiveTurn?: boolean;
}

/**
 * Only sessions that the summary DB does not mark fully idle — or that are
 * currently RUNNING, have an active native writer lock, have a managed active
 * turn, or lack a DB row (RPC/managed sessions) — may hold transcript-only
 * background waits. Fully idle sessions with no active writer or turn trust
 * active DB children directly and never resurrect historical zombie tasks.
 */
export function shouldDeepScanWaits(
  session: Pick<StoredSession, 'notFullyIdle' | 'nativeStatus'>,
  context?: WaitDeepScanContext,
): boolean {
  return (
    session.notFullyIdle !== false ||
    session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
    Boolean(context?.hasActiveWriter) ||
    Boolean(context?.hasManagedActiveTurn)
  );
}

const TRANSCRIPT_NEWER_TOLERANCE_MS = 1000;

async function isTranscriptNewerThanSummary(
  profile: string,
  nativeId: string,
  updatedAt: string | undefined,
  onError?: (stage: 'wait-children' | 'wait-transcript', error: unknown) => void,
): Promise<boolean> {
  const updatedAtMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (!Number.isFinite(updatedAtMs)) return false;
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  try {
    const info = await stat(filePath);
    return info.isFile() && info.mtimeMs > updatedAtMs + TRANSCRIPT_NEWER_TOLERANCE_MS;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      onError?.('wait-transcript', error);
    }
    return false;
  }
}

/**
 * Drop transcript-derived background tasks (and timers backed by those tasks)
 * once authoritative native facts confirm they have already terminated.
 */
export function filterClosedTaskWaitItems(
  items: readonly ActivityWaitItem[],
  timerBackingTaskIds: ReadonlyMap<string, string> | undefined,
  closedTaskIds: ReadonlySet<string>,
  hasBulkStop = false,
): ActivityWaitItem[] {
  if (hasBulkStop) return [];
  if (closedTaskIds.size === 0 || items.length === 0) return [...items];
  return items.filter((item) => {
    if (item.kind === 'task' && item.id && closedTaskIds.has(item.id)) return false;
    if (item.kind === 'timer' && item.id && timerBackingTaskIds) {
      const backingTaskId = timerBackingTaskIds.get(item.id);
      if (backingTaskId && closedTaskIds.has(backingTaskId)) return false;
    }
    return true;
  });
}

async function reconcileTerminalTranscriptWaits(
  profile: string,
  nativeId: string,
  snapshot: TranscriptWaitSnapshot,
  onError?: (stage: 'wait-children' | 'wait-transcript', error: unknown) => void,
): Promise<ActivityWaitItem[]> {
  if (snapshot.items.length === 0) return [];
  const inbox = readNativeUndeliveredInbox(profile, nativeId, {
    onError: onError ? (_stage, error) => onError('wait-transcript', error) : undefined,
  });
  if (inbox.hasBulkStop) return [];

  const closedTaskIds = new Set<string>(inbox.terminalTaskIds);
  const candidateTaskIds: string[] = [];
  const seenCandidates = new Set<string>();
  for (const item of snapshot.items) {
    if (
      item.kind === 'task' &&
      item.id &&
      !closedTaskIds.has(item.id) &&
      !seenCandidates.has(item.id)
    ) {
      seenCandidates.add(item.id);
      candidateTaskIds.push(item.id);
    }
  }
  if (snapshot.timerBackingTaskIds) {
    for (const backingId of snapshot.timerBackingTaskIds.values()) {
      if (!closedTaskIds.has(backingId) && !seenCandidates.has(backingId)) {
        seenCandidates.add(backingId);
        candidateTaskIds.push(backingId);
      }
    }
  }

  if (candidateTaskIds.length > 0) {
    const dbTerminal = await readTerminalTaskStepIds(profile, nativeId, candidateTaskIds, {
      onError: onError ? (_stage, error) => onError('wait-transcript', error) : undefined,
    });
    for (const id of dbTerminal) closedTaskIds.add(id);
  }

  return filterClosedTaskWaitItems(
    snapshot.items,
    snapshot.timerBackingTaskIds,
    closedTaskIds,
    false,
  );
}

/**
 * Single source of truth for resolving a session's `waiting` list across
 * `list()`, `lookup()`, `read()`, and `readObserved()` in both `agy` CLI and
 * `agy-app`.
 */
export async function resolveSessionWaitItems(
  profile: string,
  session: Pick<StoredSession, 'nativeId' | 'notFullyIdle' | 'nativeStatus'> & {
    updatedAt?: string;
  },
  options?: {
    activeChildren?: readonly ActiveChildSummary[];
    hasActiveWriter?: boolean;
    hasManagedActiveTurn?: boolean;
    onError?: (stage: 'wait-children' | 'wait-transcript', error: unknown) => void;
  },
): Promise<ActivityWaitItem[]> {
  const needsDeepScan =
    shouldDeepScanWaits(session, {
      hasActiveWriter: options?.hasActiveWriter,
      hasManagedActiveTurn: options?.hasManagedActiveTurn,
    }) ||
    (await isTranscriptNewerThanSummary(
      profile,
      session.nativeId,
      session.updatedAt,
      options?.onError,
    ));
  if (!needsDeepScan) {
    if (options?.activeChildren !== undefined) {
      return childWaitItems(options.activeChildren);
    }
    const children = await listActiveChildSummaries(profile, session.nativeId).catch(
      (error: unknown) => {
        options?.onError?.('wait-children', error);
        return [] as ActiveChildSummary[];
      },
    );
    return childWaitItems(children);
  }
  const [authority, transcriptSnapshot] = await Promise.all([
    listChildSummaryState(profile, session.nativeId).catch((error: unknown) => {
      options?.onError?.('wait-children', error);
      return undefined;
    }),
    readTranscriptWaitSnapshot(profile, session.nativeId).catch((error: unknown) => {
      options?.onError?.('wait-transcript', error);
      return { items: [] } as TranscriptWaitSnapshot;
    }),
  ]);
  const transcript = await reconcileTerminalTranscriptWaits(
    profile,
    session.nativeId,
    transcriptSnapshot,
    options?.onError,
  );
  return reconcileWaitItems(authority, transcript);
}

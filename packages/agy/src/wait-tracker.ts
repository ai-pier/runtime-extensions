import type { ActivityWaitItem } from '@ai-pier/core';

export { clearWaitReaderCache, readTranscriptWaitItems } from './wait-reader.ts';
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

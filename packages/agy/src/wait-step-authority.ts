import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { LRUCache } from 'lru-cache';
import { nativeIdPattern, type Activity } from '@ai-pier/core';
import { readNativeUndeliveredInbox } from './app-undelivered-inbox.ts';

/**
 * Verified native `steps.status` enum values persisted in `<profile>/conversations/<id>.db`:
 * - `1`: pending / unstarted (non-terminal)
 * - `2`: running (active)
 * - `3`: done / completed (terminal)
 * - `4`: invalid (terminal)
 * - `5`: cleared / compacted (terminal)
 * - `6`: canceled / cancelled (terminal)
 * - `7`: error / failed (terminal)
 */
export const RUNNING_NATIVE_STEP_STATUS = 2;
export const PLANNER_RESPONSE_STEP_TYPE = 15;
export const TERMINAL_NATIVE_STEP_STATUSES: ReadonlySet<number> = new Set([3, 4, 5, 6, 7]);

export const WAIT_STEP_AUTHORITY_CACHE_MAX = 2048;
export const WAIT_STEP_AUTHORITY_CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHED_STEPS_PER_DB = 128;

export interface RunningPlannerStep {
  stepIndex: number;
  since?: string;
}

export interface WaitStepAuthorityOptions {
  onError?: (stage: 'wait-step-authority' | 'undelivered-inbox', error: unknown) => void;
}

interface ConversationStepCacheEntry {
  revision: string;
  stepStatuses: Map<number, number>;
  runningPlannerQueried: boolean;
  runningPlanner?: RunningPlannerStep;
}

const stepCache = new LRUCache<string, ConversationStepCacheEntry>({
  max: WAIT_STEP_AUTHORITY_CACHE_MAX,
  ttl: WAIT_STEP_AUTHORITY_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

interface FileStatInfo {
  revision: string;
  size: bigint;
}

function buildImmutableReadonlyUri(dbPath: string): string {
  const url = pathToFileURL(resolve(dbPath));
  url.searchParams.set('immutable', '1');
  return url.href;
}

async function fileStatInfo(path: string): Promise<FileStatInfo | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return info.isFile()
      ? { revision: `${info.ino}:${info.size}:${info.mtimeNs}`, size: info.size }
      : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function readTimestamp(bytes: Uint8Array): string | undefined {
  const reader = new BinaryReader(bytes);
  let seconds = 0;
  let nanos = 0;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.Varint) seconds = Number(reader.int64());
    else if (field === 2 && wireType === WireType.Varint) nanos = reader.int32();
    else reader.skip(wireType, field);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

/** Decode `google.protobuf.Timestamp` stored in field 1 of `steps.metadata`. */
export function decodeStepMetadataTime(bytes: Uint8Array): string | undefined {
  const reader = new BinaryReader(bytes);
  let at: string | undefined;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.LengthDelimited) at = readTimestamp(reader.bytes());
    else reader.skip(wireType, field);
  }
  return at;
}

/**
 * Extract the non-negative step index from `<nativeId>/task-<stepIndex>`.
 * Returns `undefined` when the task ID does not belong to `nativeId`.
 */
export function parseTaskStepIndex(nativeId: string, taskId: string): number | undefined {
  const prefix = `${nativeId}/task-`;
  if (!taskId.startsWith(prefix)) return undefined;
  const suffix = taskId.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return undefined;
  const value = Number(suffix);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function resolveConversationDbState(
  profile: string,
  nativeId: string,
  options?: WaitStepAuthorityOptions,
): Promise<{ dbPath: string; revision: string; immutable: boolean } | undefined> {
  if (!nativeIdPattern.test(nativeId)) return undefined;
  const dbPath = join(profile, 'conversations', `${nativeId}.db`);
  try {
    const [dbInfo, walInfo] = await Promise.all([
      fileStatInfo(dbPath),
      fileStatInfo(`${dbPath}-wal`),
    ]);
    if (!dbInfo) {
      stepCache.delete(dbPath);
      return undefined;
    }
    // Treat 0-byte `-wal` identically to absent so reads open with `immutable=1`
    // and never create or touch `-wal`/`-shm` sidecar files.
    const hasActiveWal = walInfo !== undefined && walInfo.size > 0n;
    const revision = `${dbInfo.revision}|${hasActiveWal ? walInfo.revision : '-'}`;
    return { dbPath, revision, immutable: !hasActiveWal };
  } catch (error) {
    options?.onError?.('wait-step-authority', error);
    return undefined;
  }
}

function getOrCreateCacheEntry(dbPath: string, revision: string): ConversationStepCacheEntry {
  const existing = stepCache.get(dbPath);
  if (existing && existing.revision === revision) return existing;
  const fresh: ConversationStepCacheEntry = {
    revision,
    stepStatuses: new Map(),
    runningPlannerQueried: false,
  };
  stepCache.set(dbPath, fresh);
  return fresh;
}

function queryStepStatuses(
  dbPath: string,
  immutable: boolean,
  indices: readonly number[],
): Map<number, number> {
  const target = immutable ? buildImmutableReadonlyUri(dbPath) : dbPath;
  const db = new DatabaseSync(target, { readOnly: true, timeout: 1000 });
  try {
    const placeholders = indices.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT idx, status FROM steps WHERE idx IN (${placeholders})`)
      .all(...indices) as Array<{ idx?: unknown; status?: unknown }>;
    const result = new Map<number, number>();
    for (const row of rows) {
      if (typeof row.idx === 'number' && typeof row.status === 'number') {
        result.set(row.idx, row.status);
      }
    }
    return result;
  } finally {
    db.close();
  }
}

function queryRunningPlannerStep(
  dbPath: string,
  immutable: boolean,
  onError?: WaitStepAuthorityOptions['onError'],
): RunningPlannerStep | undefined {
  const target = immutable ? buildImmutableReadonlyUri(dbPath) : dbPath;
  const db = new DatabaseSync(target, { readOnly: true, timeout: 1000 });
  try {
    const columns = db.prepare('PRAGMA table_info(steps)').all() as Array<{ name?: unknown }>;
    const hasMetadata = columns.some((col) => col.name === 'metadata');
    // Inspect only the latest step (O(log N) via PRIMARY KEY) so a stale historical
    // running row can never misreport model generation while newer tool steps execute.
    const sql = hasMetadata
      ? 'SELECT idx, step_type, status, metadata FROM steps ORDER BY idx DESC LIMIT 1'
      : 'SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 1';
    const row = db.prepare(sql).get() as
      | { idx?: unknown; step_type?: unknown; status?: unknown; metadata?: unknown }
      | undefined;
    if (
      !row ||
      typeof row.idx !== 'number' ||
      row.step_type !== PLANNER_RESPONSE_STEP_TYPE ||
      row.status !== RUNNING_NATIVE_STEP_STATUS
    ) {
      return undefined;
    }
    let since: string | undefined;
    if (row.metadata instanceof Uint8Array && row.metadata.length > 0) {
      try {
        since = decodeStepMetadataTime(row.metadata);
      } catch (error) {
        onError?.('wait-step-authority', error);
        since = undefined;
      }
    }
    return { stepIndex: row.idx, ...(since && { since }) };
  } finally {
    db.close();
  }
}

/**
 * Check `<profile>/conversations/<nativeId>.db` for the subset of open background
 * task IDs whose native `steps` row has already reached a terminal status
 * (`DONE`, `INVALID`, `CLEARED`, `CANCELED`, or `ERROR`).
 *
 * Returns an empty set with zero disk I/O when `taskIds` is empty, and never
 * classifies missing/unreadable rows as terminal.
 */
export async function readTerminalTaskStepIds(
  profile: string,
  nativeId: string,
  taskIds: readonly string[],
  options?: WaitStepAuthorityOptions,
): Promise<ReadonlySet<string>> {
  if (taskIds.length === 0) return new Set();
  const parsed: Array<{ taskId: string; stepIndex: number }> = [];
  for (const taskId of taskIds) {
    const stepIndex = parseTaskStepIndex(nativeId, taskId);
    if (stepIndex !== undefined) parsed.push({ taskId, stepIndex });
  }
  if (parsed.length === 0) return new Set();

  const dbState = await resolveConversationDbState(profile, nativeId, options);
  if (!dbState) return new Set();

  const entry = getOrCreateCacheEntry(dbState.dbPath, dbState.revision);
  const missing: number[] = [];
  const seenMissing = new Set<number>();
  for (const item of parsed) {
    if (!entry.stepStatuses.has(item.stepIndex) && !seenMissing.has(item.stepIndex)) {
      seenMissing.add(item.stepIndex);
      missing.push(item.stepIndex);
    }
  }

  if (missing.length > 0) {
    try {
      const queried = queryStepStatuses(dbState.dbPath, dbState.immutable, missing);
      for (const [idx, status] of queried) {
        if (entry.stepStatuses.size >= MAX_CACHED_STEPS_PER_DB) {
          const oldest = entry.stepStatuses.keys().next().value;
          if (oldest !== undefined) entry.stepStatuses.delete(oldest);
        }
        entry.stepStatuses.set(idx, status);
      }
    } catch (error) {
      options?.onError?.('wait-step-authority', error);
      return new Set();
    }
  }

  const terminal = new Set<string>();
  for (const item of parsed) {
    const status = entry.stepStatuses.get(item.stepIndex);
    if (status !== undefined && TERMINAL_NATIVE_STEP_STATUSES.has(status)) {
      terminal.add(item.taskId);
    }
  }
  return terminal;
}

/**
 * Inspect `<profile>/conversations/<nativeId>.db` for an actively running
 * `PLANNER_RESPONSE` step (`step_type = 15, status = 2`).
 */
export async function readRunningPlannerStep(
  profile: string,
  nativeId: string,
  options?: WaitStepAuthorityOptions,
): Promise<RunningPlannerStep | undefined> {
  const dbState = await resolveConversationDbState(profile, nativeId, options);
  if (!dbState) return undefined;
  const entry = getOrCreateCacheEntry(dbState.dbPath, dbState.revision);
  if (entry.runningPlannerQueried) return entry.runningPlanner;
  try {
    entry.runningPlanner = queryRunningPlannerStep(
      dbState.dbPath,
      dbState.immutable,
      options?.onError,
    );
    entry.runningPlannerQueried = true;
    return entry.runningPlanner;
  } catch (error) {
    options?.onError?.('wait-step-authority', error);
    return undefined;
  }
}

/**
 * Project a truthful runtime focus indicator from observed native model
 * generation state and unconsumed native user inbox queue depth.
 */
export function projectNativeRunningFocus(
  runningPlanner: RunningPlannerStep | undefined,
  undeliveredUserCount: number,
): Activity['focus'] | undefined {
  const queued = Math.max(0, Math.floor(undeliveredUserCount));
  if (runningPlanner) {
    const text = queued > 0 ? `模型生成中（${queued} 条消息排队待消费）` : '模型生成中';
    return { text, ...(runningPlanner.since && { since: runningPlanner.since }) };
  }
  if (queued > 0) {
    return { text: `运行中（${queued} 条消息排队待消费）` };
  }
  return undefined;
}

/**
 * Resolve runtime focus for an actively running session from native DB planner
 * state and the unconsumed user inbox. Never called for idle sessions.
 */
export async function resolveNativeRunningFocus(
  profile: string,
  nativeId: string,
  options?: WaitStepAuthorityOptions,
): Promise<Activity['focus'] | undefined> {
  const [runningPlanner, inbox] = await Promise.all([
    readRunningPlannerStep(profile, nativeId, options),
    Promise.resolve(
      readNativeUndeliveredInbox(profile, nativeId, {
        onError: options?.onError
          ? (_stage, error) => options.onError?.('undelivered-inbox', error)
          : undefined,
      }),
    ),
  ]);
  return projectNativeRunningFocus(runningPlanner, inbox.undeliveredUserCount);
}

export function clearWaitStepAuthorityCache(): void {
  stepCache.clear();
}

export function getWaitStepAuthorityCacheSize(): number {
  return stepCache.size;
}

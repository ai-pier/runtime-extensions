import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { NativeSession, SessionNativeGroup } from '@ai-pier/core';

export const threadSection = z
  .object({
    id: z.string(),
    name: z.string(),
    appearance: z.unknown().optional(),
  })
  .passthrough();

export const thread = z.object({
  id: z.string(),
  path: z.string().nullish(),
  cwd: z.string(),
  updatedAt: z.number(),
  recencyAt: z.number().nullish(),
  name: z.string().nullish(),
  preview: z.string(),
  historyMode: z.enum(['legacy', 'paginated']).optional(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }),
  ephemeral: z.boolean().optional(),
  canAcceptDirectInput: z.boolean().nullish(),
  parentThreadId: z.string().nullish(),
  sessionId: z.string().optional(),
  modelProvider: z.string().nullish(),
  originator: z.string().nullish(),
  source: z.union([z.string(), z.record(z.string(), z.unknown())]).nullish(),
  model: z.string().nullish(),
  reasoningEffort: z.string().nullish(),
  serviceTier: z.string().nullish(),
  section: threadSection.nullish(),
  projectId: z.string().nullish(),
});
export const nativeServiceTier = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
});
export const nativeModel = z.object({
  model: z.string(),
  displayName: z.string(),
  hidden: z.boolean().optional(),
  supportedReasoningEfforts: z.array(
    z.object({ reasoningEffort: z.string(), description: z.string() }),
  ),
  defaultReasoningEffort: z.string().nullish(),
  inputModalities: z.array(z.string()).optional(),
  serviceTiers: z.array(nativeServiceTier).optional(),
  defaultServiceTier: z.string().nullish(),
  additionalSpeedTiers: z.array(z.string()).optional(),
});
export const item = z.looseObject({ id: z.string(), type: z.string() });
export const turn = z.object({
  id: z.string(),
  status: z.string(),
  items: z.array(item),
  itemsView: z.enum(['notLoaded', 'summary', 'full']).optional(),
  startedAt: z.number().nullish(),
  completedAt: z.number().nullish(),
  durationMs: z.number().nonnegative().nullish(),
  error: z.unknown().optional(),
});
export const fullThread = thread.extend({ turns: z.array(turn) });
export type Thread = z.infer<typeof thread>;
export type FullThread = z.infer<typeof fullThread>;

export function decode<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0]?.path.join('.') || 'result';
    if (method === 'turn/start' || method === 'turn/steer' || method === 'thread/queue/add') {
      throw new PierError('delivery_unknown', 'Codex 回执缺少 ' + path + '，请核对原会话', 502);
    }
    throw new PierError('codex_protocol', `Invalid Codex ${method} response at ${path}.`, 502);
  }
  return result.data;
}

/** Convert stat `mtimeNs` (bigint nanoseconds) into integer epoch milliseconds (floor). */
export function mtimeNsToMs(mtimeNs: bigint): number {
  return Number(mtimeNs / 1_000_000n);
}

export type RolloutUpdatedAtInput =
  | number
  | { rolloutUpdatedAtSec?: number; rolloutUpdatedAtMs?: number };

export function normalizeThreadUpdatedAt(
  data: Pick<Thread, 'updatedAt'>,
  rolloutUpdatedAtSec?: number,
): number {
  return rolloutUpdatedAtSec !== undefined && Number.isFinite(rolloutUpdatedAtSec)
    ? Math.max(data.updatedAt, rolloutUpdatedAtSec)
    : data.updatedAt;
}

/**
 * Single source of truth for Codex session `updatedAt` normalization in epoch milliseconds.
 * Shared by `list()`, `lookup()`, full `read()`/`readObserved()`, and `proseOnly` reads so
 * sub-second rollout mtimes never diverge between paths.
 */
export function normalizeThreadUpdatedAtMs(
  data: Pick<Thread, 'updatedAt'>,
  rolloutUpdatedAt?: RolloutUpdatedAtInput,
): number {
  const threadMs = Math.trunc(data.updatedAt * 1000);
  if (typeof rolloutUpdatedAt === 'number') {
    return Number.isFinite(rolloutUpdatedAt)
      ? Math.max(threadMs, Math.trunc(rolloutUpdatedAt * 1000))
      : threadMs;
  }
  if (
    rolloutUpdatedAt?.rolloutUpdatedAtMs !== undefined &&
    Number.isFinite(rolloutUpdatedAt.rolloutUpdatedAtMs)
  ) {
    return Math.max(threadMs, Math.trunc(rolloutUpdatedAt.rolloutUpdatedAtMs));
  }
  if (
    rolloutUpdatedAt?.rolloutUpdatedAtSec !== undefined &&
    Number.isFinite(rolloutUpdatedAt.rolloutUpdatedAtSec)
  ) {
    return Math.max(threadMs, Math.trunc(rolloutUpdatedAt.rolloutUpdatedAtSec * 1000));
  }
  return threadMs;
}

export function normalizeThreadRecencyAt(data: Pick<Thread, 'recencyAt'>): number | undefined {
  return typeof data.recencyAt === 'number' && Number.isFinite(data.recencyAt) && data.recencyAt > 0
    ? data.recencyAt
    : undefined;
}

export function summary(
  data: Thread,
  rolloutUpdatedAt?: RolloutUpdatedAtInput,
  nativeGroups?: readonly SessionNativeGroup[],
): NativeSession {
  const recencyAtSec = normalizeThreadRecencyAt(data);
  return {
    nativeId: data.id,
    title: data.name || data.preview.slice(0, 180) || `Codex · ${data.id.slice(0, 8)}`,
    cwd: data.cwd,
    updatedAt: new Date(normalizeThreadUpdatedAtMs(data, rolloutUpdatedAt)).toISOString(),
    ...(recencyAtSec !== undefined && {
      recencyAt: new Date(recencyAtSec * 1000).toISOString(),
    }),
    ...(nativeGroups?.length && { nativeGroups }),
  };
}

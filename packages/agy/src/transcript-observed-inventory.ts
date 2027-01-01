import { channel } from 'node:diagnostics_channel';
import type { BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import type { TranscriptPage, TurnSummary } from '@ai-pier/core';
import { captureBoundarySamples } from './transcript-turn-index.ts';

const diagnostics = channel('ai-pier.agy.observed-inventory');

export const OBSERVED_INVENTORY_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const OBSERVED_INVENTORY_CACHE_TTL_MS = 15 * 60_000;

export interface ObservedInventoryTurn {
  id: string;
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
  revision: string;
  previousRevision: string;
}

export interface ObservedTurnInventory {
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  errorsRevision: string;
  headSample: Buffer;
  tailSample: Buffer;
  completeOffset: number;
  lastReplyModel?: string;
  firstStepIndex?: number;
  latestPlan?: TranscriptPage['latestPlan'];
  turns: ObservedInventoryTurn[];
}

function estimateInventoryBytes(inv: ObservedTurnInventory): number {
  return 512 + inv.turns.length * 180;
}

const observedInventoryCache = new LRUCache<string, ObservedTurnInventory>({
  max: 256,
  maxSize: OBSERVED_INVENTORY_CACHE_MAX_BYTES,
  sizeCalculation: (entry) => estimateInventoryBytes(entry),
  ttl: OBSERVED_INVENTORY_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

export function getObservedTurnInventoryCount(): number {
  return observedInventoryCache.size;
}

export function clearObservedTurnInventoryCache(): void {
  observedInventoryCache.clear();
}

export function getObservedTurnInventory(filePath: string): ObservedTurnInventory | undefined {
  return observedInventoryCache.get(filePath);
}

export function setObservedTurnInventory(filePath: string, inventory: ObservedTurnInventory): void {
  observedInventoryCache.set(filePath, inventory);
}

export function deleteObservedTurnInventory(filePath: string): void {
  observedInventoryCache.delete(filePath);
}

function isMonotonicSameInode(info: BigIntStats, current: BigIntStats): boolean {
  if (current.dev !== info.dev || current.ino !== info.ino || current.size < info.size) {
    return false;
  }
  if (
    current.size === info.size &&
    (current.mtimeNs !== info.mtimeNs || current.ctimeNs !== info.ctimeNs)
  ) {
    return false;
  }
  return true;
}

/**
 * Capture boundary samples directly from an already-open read handle at
 * `completeOffset = Number(info.size)` so actively appended large transcripts
 * still seed `observedInventoryCache` after a full cold scan.
 */
export async function captureObservedInventoryFromHandle(
  filePath: string,
  handle: FileHandle,
  info: BigIntStats,
  errorsRevision: string,
  turns: readonly ObservedInventoryTurn[],
  extras: {
    lastReplyModel?: string;
    firstStepIndex?: number;
    latestPlan?: TranscriptPage['latestPlan'];
  },
): Promise<void> {
  const bytes = Number(info.size);
  try {
    const current = await handle.stat({ bigint: true });
    if (!isMonotonicSameInode(info, current)) return;
    const { headSample, tailSample } = await captureBoundarySamples(handle, bytes);
    observedInventoryCache.set(filePath, {
      dev: info.dev,
      ino: info.ino,
      size: bytes,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
      errorsRevision,
      headSample,
      tailSample,
      completeOffset: bytes,
      ...(extras.lastReplyModel !== undefined && { lastReplyModel: extras.lastReplyModel }),
      ...(extras.firstStepIndex !== undefined && { firstStepIndex: extras.firstStepIndex }),
      ...(extras.latestPlan && { latestPlan: extras.latestPlan }),
      turns: turns.map((turn) => ({ ...turn })),
    });
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      diagnostics.publish({ stage: 'capture-inventory', code });
    }
  }
}

export async function captureObservedInventoryFromFile(
  filePath: string,
  info: BigIntStats,
  errorsRevision: string,
  turns: readonly ObservedInventoryTurn[],
  extras: {
    lastReplyModel?: string;
    firstStepIndex?: number;
    latestPlan?: TranscriptPage['latestPlan'];
  },
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, 'r');
    await captureObservedInventoryFromHandle(filePath, handle, info, errorsRevision, turns, extras);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      diagnostics.publish({ stage: 'capture-inventory', code });
    }
  } finally {
    await handle?.close();
  }
}

import { LRUCache } from 'lru-cache';
import type { TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import { estimateSnapshotMemoryBytes } from './transcript-memory.ts';

export const AGY_INHERITED_PREFIX_CACHE_MAX = 32;
export const AGY_INHERITED_PREFIX_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const AGY_PRE_FORK_REPLAY_CACHE_MAX = 32;
export const AGY_PRE_FORK_REPLAY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const AGY_FORK_CACHE_TTL_MS = 10 * 60_000;

export interface ForkSnapshotCacheOptions {
  maxInheritedPrefixes?: number;
  maxInheritedPrefixBytes?: number;
  maxPreForkReplays?: number;
  maxPreForkReplayBytes?: number;
  ttlMs?: number;
}

function createBoundedSnapshotCache(
  max: number,
  maxSize: number,
  ttl: number,
): LRUCache<string, TranscriptSnapshot> {
  return new LRUCache<string, TranscriptSnapshot>({
    max,
    maxSize,
    sizeCalculation: (snapshot) => Math.max(4096, estimateSnapshotMemoryBytes(snapshot)),
    ttl,
    updateAgeOnGet: true,
  });
}

export function createForkSnapshotCaches(options: ForkSnapshotCacheOptions = {}) {
  const ttlMs = options.ttlMs ?? AGY_FORK_CACHE_TTL_MS;
  const maxInheritedPrefixBytes =
    options.maxInheritedPrefixBytes ?? AGY_INHERITED_PREFIX_CACHE_MAX_BYTES;
  const maxPreForkReplayBytes =
    options.maxPreForkReplayBytes ?? AGY_PRE_FORK_REPLAY_CACHE_MAX_BYTES;
  const inheritedPrefixes = createBoundedSnapshotCache(
    options.maxInheritedPrefixes ?? AGY_INHERITED_PREFIX_CACHE_MAX,
    maxInheritedPrefixBytes,
    ttlMs,
  );
  const preForkReplays = createBoundedSnapshotCache(
    options.maxPreForkReplays ?? AGY_PRE_FORK_REPLAY_CACHE_MAX,
    maxPreForkReplayBytes,
    ttlMs,
  );

  const replayKey = (profile: string, nativeId: string) => `${profile}\0${nativeId}`;

  return {
    getInheritedPrefix(key: string, bypassCache?: boolean): TranscriptSnapshot | undefined {
      return bypassCache ? inheritedPrefixes.peek(key) : inheritedPrefixes.get(key);
    },
    setInheritedPrefix(key: string, snapshot: TranscriptSnapshot): void {
      inheritedPrefixes.purgeStale();
      if (estimateSnapshotMemoryBytes(snapshot) <= maxInheritedPrefixBytes) {
        inheritedPrefixes.set(key, snapshot);
      } else {
        inheritedPrefixes.delete(key);
      }
    },
    getPreForkReplay(profile: string, nativeId: string): TranscriptSnapshot | undefined {
      return preForkReplays.get(replayKey(profile, nativeId));
    },
    rememberPreForkReplay(profile: string, nativeId: string, snapshot: TranscriptSnapshot): void {
      preForkReplays.purgeStale();
      const key = replayKey(profile, nativeId);
      if (preForkReplays.peek(key)) return;
      if (estimateSnapshotMemoryBytes(snapshot) <= maxPreForkReplayBytes) {
        preForkReplays.set(key, snapshot);
      }
    },
    stats() {
      inheritedPrefixes.purgeStale();
      preForkReplays.purgeStale();
      return {
        inheritedPrefixes: inheritedPrefixes.size,
        inheritedPrefixBytes: inheritedPrefixes.calculatedSize,
        preForkReplays: preForkReplays.size,
        preForkReplayBytes: preForkReplays.calculatedSize,
      };
    },
    clear(): void {
      inheritedPrefixes.clear();
      preForkReplays.clear();
    },
  };
}

export type ForkSnapshotCaches = ReturnType<typeof createForkSnapshotCaches>;

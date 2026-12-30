import { channel } from 'node:diagnostics_channel';
import { join, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  listPresenceCandidates,
  normalizePresenceIds,
  probePresenceLocksWithPerlDetailed,
  type PerlPresenceProbeOutcome,
} from './darwin-presence.ts';
import { heldAgyAppWriters, probeLinuxPresenceLocks, type CheckWritersOptions } from './locks.ts';

export const PRESENCE_SNAPSHOT_TTL_MS = 1_500;

const diagnostics = channel('ai-pier.agy.observation');

export interface PresenceSnapshot {
  candidates: ReadonlySet<string>;
  held: ReadonlySet<string>;
  failedIds: ReadonlySet<string>;
  unknownFailure: boolean;
  expiresAt: number;
}

interface InFlightProbe {
  generation: number;
  promise: Promise<PresenceSnapshot>;
  abort: AbortController;
}

interface ProfilePresenceState {
  generation: number;
  snapshot?: PresenceSnapshot;
  inFlight?: InFlightProbe;
  activeAborts: Set<AbortController>;
  owners: number;
}

export interface PresenceSnapshotStoreDeps {
  ttlMs?: number;
  now?: () => number;
  listCandidates?: (profile: string) => Promise<Set<string>>;
  probeCandidates?: (
    profile: string,
    candidates: readonly string[],
    signal: AbortSignal,
  ) => Promise<Set<string> | PerlPresenceProbeOutcome>;
}

function normalizeProbeOutcome(
  result: Set<string> | PerlPresenceProbeOutcome,
): PerlPresenceProbeOutcome {
  if (result instanceof Set) {
    return { held: result, failedIds: new Set(), unknownFailure: false };
  }
  return result;
}

function assertStrictSnapshotComplete(snap: PresenceSnapshot, requested: readonly string[]): void {
  if (snap.unknownFailure || requested.some((id) => snap.failedIds.has(id))) {
    throw new PierError(
      'presence_lock_unavailable',
      '无法验证原会话锁状态，已拒绝写入以避免并发冲突。',
      503,
    );
  }
}

function projectHeld(held: ReadonlySet<string>, requested: readonly string[]): Set<string> {
  const projected = new Set<string>();
  for (const id of requested) {
    if (held.has(id)) projected.add(id);
  }
  return projected;
}

async function defaultProbeCandidates(
  profile: string,
  candidates: readonly string[],
  signal: AbortSignal,
): Promise<PerlPresenceProbeOutcome> {
  if (!candidates.length) {
    return { held: new Set(), failedIds: new Set(), unknownFailure: false };
  }
  if (process.platform === 'darwin') {
    return probePresenceLocksWithPerlDetailed(join(profile, 'presence'), candidates, { signal });
  }
  if (process.platform === 'linux') {
    return {
      held: await probeLinuxPresenceLocks(profile, candidates),
      failedIds: new Set(),
      unknownFailure: false,
    };
  }
  return { held: new Set(), failedIds: new Set(), unknownFailure: false };
}

export function createPresenceSnapshotStore(deps: PresenceSnapshotStoreDeps = {}) {
  const ttlMs = deps.ttlMs ?? PRESENCE_SNAPSHOT_TTL_MS;
  const now = deps.now ?? (() => performance.now());
  const listCandidates = deps.listCandidates ?? listPresenceCandidates;
  const probeCandidates = deps.probeCandidates ?? defaultProbeCandidates;
  const profiles = new Map<string, ProfilePresenceState>();

  function getOrCreate(key: string): ProfilePresenceState {
    let state = profiles.get(key);
    if (!state) {
      state = { generation: 0, activeAborts: new Set(), owners: 0 };
      profiles.set(key, state);
    }
    return state;
  }

  function acquire(profile: string): () => void {
    const key = resolve(profile);
    const state = getOrCreate(key);
    state.owners += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = profiles.get(key);
      if (!current) return;
      current.owners = Math.max(0, current.owners - 1);
      if (current.owners === 0) {
        current.generation += 1;
        current.snapshot = undefined;
        current.inFlight = undefined;
        for (const controller of current.activeAborts) {
          controller.abort();
        }
        current.activeAborts.clear();
        profiles.delete(key);
      }
    };
  }

  function invalidate(profile: string): void {
    const key = resolve(profile);
    const state = profiles.get(key);
    if (!state) return;
    state.generation += 1;
    state.snapshot = undefined;
  }

  async function query(
    profile: string,
    nativeIds: readonly string[],
    options?: CheckWritersOptions,
  ): Promise<Set<string>> {
    const ids = normalizePresenceIds(nativeIds);
    if (!ids.length) return new Set();

    const key = resolve(profile);
    const state = getOrCreate(key);
    const fresh = options?.fresh === true;
    const strict = options?.strict === true;
    const queryStart = now();

    if (!fresh) {
      const cached = state.snapshot;
      if (cached && queryStart < cached.expiresAt) {
        diagnostics.publish({
          stage: 'presence-lock',
          event: 'cache-hit',
          candidateCount: cached.candidates.size,
          heldCount: cached.held.size,
          durationMs: 0,
        });
        return projectHeld(cached.held, ids);
      }
      if (state.inFlight && state.inFlight.generation === state.generation) {
        diagnostics.publish({
          stage: 'presence-lock',
          event: 'coalesced',
          candidateCount: 0,
          heldCount: 0,
          durationMs: 0,
        });
        try {
          const snap = await state.inFlight.promise;
          if (strict) assertStrictSnapshotComplete(snap, ids);
          return projectHeld(snap.held, ids);
        } catch (error) {
          if (error instanceof PierError) throw error;
          if (strict) {
            throw new PierError(
              'presence_lock_unavailable',
              '无法验证原会话锁状态，已拒绝写入以避免并发冲突。',
              503,
              undefined,
            );
          }
          void error;
          return new Set();
        }
      }
    }

    const genBeforeList = state.generation;
    let candidates: Set<string>;
    try {
      candidates = await listCandidates(key);
    } catch {
      if (strict) {
        throw new PierError(
          'presence_lock_unavailable',
          '无法验证原会话锁状态，已拒绝写入以避免并发冲突。',
          503,
        );
      }
      return new Set();
    }

    if (candidates.size === 0) {
      const doneAt = now();
      if (profiles.get(key) === state && state.generation === genBeforeList) {
        state.snapshot = {
          candidates,
          held: new Set(),
          failedIds: new Set(),
          unknownFailure: false,
          expiresAt: doneAt + ttlMs,
        };
      }
      diagnostics.publish({
        stage: 'presence-lock',
        event: 'empty-shortcircuit',
        candidateCount: 0,
        heldCount: 0,
        durationMs: Math.max(0, Math.round(doneAt - queryStart)),
      });
      return new Set();
    }

    const hasIntersection = ids.some((id) => candidates.has(id));
    if (!hasIntersection) {
      diagnostics.publish({
        stage: 'presence-lock',
        event: 'empty-shortcircuit',
        candidateCount: candidates.size,
        heldCount: 0,
        durationMs: Math.max(0, Math.round(now() - queryStart)),
      });
      return new Set();
    }

    // Re-check shared snapshot/in-flight after async directory listing to coalesce bursts.
    if (!fresh) {
      const currentNow = now();
      const cached = state.snapshot;
      if (cached && currentNow < cached.expiresAt) {
        diagnostics.publish({
          stage: 'presence-lock',
          event: 'cache-hit',
          candidateCount: cached.candidates.size,
          heldCount: cached.held.size,
          durationMs: 0,
        });
        return projectHeld(cached.held, ids);
      }
      if (state.inFlight && state.inFlight.generation === state.generation) {
        diagnostics.publish({
          stage: 'presence-lock',
          event: 'coalesced',
          candidateCount: candidates.size,
          heldCount: 0,
          durationMs: 0,
        });
        try {
          const snap = await state.inFlight.promise;
          if (strict) assertStrictSnapshotComplete(snap, ids);
          return projectHeld(snap.held, ids);
        } catch (error) {
          if (error instanceof PierError) throw error;
          if (strict) {
            throw new PierError(
              'presence_lock_unavailable',
              '无法验证原会话锁状态，已拒绝写入以避免并发冲突。',
              503,
            );
          }
          return new Set();
        }
      }
    }

    const probeGeneration = state.generation;
    const candidateList = [...candidates];
    const abort = new AbortController();
    state.activeAborts.add(abort);
    const probeStart = now();

    let probePromise!: Promise<PresenceSnapshot>;
    probePromise = (async (): Promise<PresenceSnapshot> => {
      try {
        const outcome = normalizeProbeOutcome(
          await probeCandidates(key, candidateList, abort.signal),
        );
        const finishedAt = now();
        const durationMs = Math.max(0, Math.round(finishedAt - probeStart));
        diagnostics.publish({
          stage: 'presence-lock',
          event: 'probe',
          candidateCount: candidateList.length,
          heldCount: outcome.held.size,
          durationMs,
        });
        const snapshot: PresenceSnapshot = {
          candidates,
          held: outcome.held,
          failedIds: outcome.failedIds,
          unknownFailure: outcome.unknownFailure,
          expiresAt: finishedAt + ttlMs,
        };
        const incomplete = outcome.unknownFailure || outcome.failedIds.size > 0;
        if (!incomplete && profiles.get(key) === state && state.generation === probeGeneration) {
          state.snapshot = snapshot;
        }
        return snapshot;
      } finally {
        state.activeAborts.delete(abort);
        if (state.inFlight?.promise === probePromise) {
          state.inFlight = undefined;
        }
      }
    })();

    if (!fresh) {
      state.inFlight = {
        generation: probeGeneration,
        promise: probePromise,
        abort,
      };
    }

    try {
      const snap = await probePromise;
      if (strict) assertStrictSnapshotComplete(snap, ids);
      return projectHeld(snap.held, ids);
    } catch (error) {
      if (error instanceof PierError) throw error;
      if (strict) {
        throw new PierError(
          'presence_lock_unavailable',
          '无法验证原会话锁状态，已拒绝写入以避免并发冲突。',
          503,
        );
      }
      return new Set();
    }
  }

  function clear(): void {
    for (const state of profiles.values()) {
      state.generation += 1;
      state.snapshot = undefined;
      state.inFlight = undefined;
      for (const controller of state.activeAborts) {
        controller.abort();
      }
      state.activeAborts.clear();
    }
    profiles.clear();
  }

  function hasProfile(profile: string): boolean {
    return profiles.has(resolve(profile));
  }

  return { acquire, invalidate, query, clear, hasProfile };
}

export type PresenceSnapshotStore = ReturnType<typeof createPresenceSnapshotStore>;

const defaultStore = createPresenceSnapshotStore();

export function acquirePresenceProfile(profile: string): () => void {
  return defaultStore.acquire(profile);
}

export function invalidatePresence(profile: string): void {
  defaultStore.invalidate(profile);
}

export function queryPresenceWriters(
  profile: string,
  nativeIds: readonly string[],
  options?: CheckWritersOptions,
): Promise<Set<string>> {
  return defaultStore.query(profile, nativeIds, options);
}

export function queryAppPresenceWriters(
  profile: string,
  nativeIds: readonly string[],
  options?: CheckWritersOptions,
): Promise<Set<string>> {
  return heldAgyAppWriters(profile, nativeIds, (p, ids) => defaultStore.query(p, ids, options));
}

export function resetPresenceSnapshotStore(): void {
  defaultStore.clear();
}

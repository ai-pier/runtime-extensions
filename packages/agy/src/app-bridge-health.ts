import type { AgyAppBridge, BridgeHealth } from './app-bridge.ts';

export type BridgeHealthFailureKind = 'unavailable' | 'transient' | 'protocol';

export type BridgeHealthProbeResult =
  | { status: 'healthy'; health: BridgeHealth }
  | { status: 'failed'; kind: BridgeHealthFailureKind; code?: string };

export type SidecarHealthState = 'unconfigured' | 'healthy' | 'degraded' | 'disconnected';

export interface BridgeHealthReadResolution {
  health: BridgeHealth | undefined;
  state: SidecarHealthState;
}

export interface BridgeHealthTrackerOptions {
  now?: () => number;
  transientFailureThreshold?: number;
  transientGraceMs?: number;
  swrHealthWindowMs?: number;
  warmRevalidateWaitMs?: number;
}

export interface BridgeHealthTracker {
  readonly boundCwd: string | undefined;
  readonly state: SidecarHealthState;
  probe(force?: boolean): Promise<BridgeHealth | undefined>;
  resolveForRead(
    probePromise: Promise<BridgeHealth | undefined>,
    waitMs: number,
  ): Promise<BridgeHealthReadResolution>;
  markUnavailable(): void;
  close(): void;
}

export const DEFAULT_TRANSIENT_FAILURE_THRESHOLD = 3;
export const DEFAULT_TRANSIENT_GRACE_MS = 15_000;
export const DEFAULT_SWR_HEALTH_WINDOW_MS = 60_000;
export const DEFAULT_WARM_REVALIDATE_WAIT_MS = 250;

export function isUnavailableSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTSOCK' ||
    code === 'EACCES' ||
    code === 'EPERM'
  );
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

export function classifyBridgeHealthError(
  error: unknown,
): Extract<BridgeHealthProbeResult, { status: 'failed' }> {
  const code = errorCodeOf(error);
  if (isUnavailableSocketError(error)) {
    return { status: 'failed', kind: 'unavailable', ...(code && { code }) };
  }
  return { status: 'failed', kind: 'transient', ...(code && { code }) };
}

type ProbeWaitOutcome = { settled: true; health: BridgeHealth | undefined } | { settled: false };

function waitForProbeWithin(
  promise: Promise<BridgeHealth | undefined>,
  timeoutMs: number,
): Promise<ProbeWaitOutcome> {
  if (timeoutMs <= 0) {
    return promise.then(
      (health) => ({ settled: true, health }),
      () => ({ settled: true, health: undefined }),
    );
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ settled: false });
    }, timeoutMs);
    timer.unref();
    void promise.then(
      (health) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true, health });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true, health: undefined });
      },
    );
  });
}

/**
 * Wait briefly for an already-started health probe after history is ready.
 * If the probe is slow, returns `undefined` so cold read-only history returns promptly
 * without optimistically escalating write access while the probe finishes warming.
 */
export async function settleHealthWithin(
  promise: Promise<BridgeHealth | undefined>,
  timeoutMs: number,
): Promise<BridgeHealth | undefined> {
  const outcome = await waitForProbeWithin(promise, timeoutMs);
  return outcome.settled ? outcome.health : undefined;
}

async function executeBridgeProbe(
  bridge: AgyAppBridge,
  force: boolean,
): Promise<BridgeHealthProbeResult> {
  if (bridge.probeHealth) {
    try {
      return await bridge.probeHealth(force);
    } catch (error) {
      return classifyBridgeHealthError(error);
    }
  }
  try {
    const health = await bridge.health(force);
    if (health) return { status: 'healthy', health };
    return { status: 'failed', kind: 'unavailable' };
  } catch (error) {
    return classifyBridgeHealthError(error);
  }
}

/**
 * Single source of truth for Agy App Sidecar liveness, hysteresis, and project binding.
 *
 * State model:
 * - `unconfigured`: Sidecar has never been confirmed healthy in this lifecycle (fail-closed).
 * - `healthy`: Sidecar is confirmed writable (`canSend: true`).
 * - `degraded`: Previously healthy Sidecar experienced transient timeout/IPC errors below
 *   the consecutive-failure and grace-window thresholds; passive reads retain the last
 *   confirmed capability while explicit forced probes fail closed.
 * - `disconnected`: Previously healthy Sidecar definitively exited (`ENOENT`/`ECONNREFUSED`),
 *   reported `canSend: false`, or remained transiently unreachable beyond thresholds.
 */
export function createBridgeHealthTracker(
  bridge: AgyAppBridge,
  enableCreate: boolean,
  resolvePath: (dir: string) => Promise<string>,
  options: BridgeHealthTrackerOptions = {},
): BridgeHealthTracker {
  const now = options.now ?? Date.now;
  const transientFailureThreshold = Math.max(
    1,
    options.transientFailureThreshold ?? DEFAULT_TRANSIENT_FAILURE_THRESHOLD,
  );
  const transientGraceMs = Math.max(0, options.transientGraceMs ?? DEFAULT_TRANSIENT_GRACE_MS);
  const swrHealthWindowMs = Math.max(0, options.swrHealthWindowMs ?? DEFAULT_SWR_HEALTH_WINDOW_MS);
  const warmRevalidateWaitMs = Math.max(
    0,
    options.warmRevalidateWaitMs ?? DEFAULT_WARM_REVALIDATE_WAIT_MS,
  );

  let state: SidecarHealthState = 'unconfigured';
  let lastConfirmedHealth: BridgeHealth | undefined;
  let lastConfirmedAt: number | undefined;
  let degradedSince: number | undefined;
  let consecutiveTransientFailures = 0;
  let cachedBoundCwd: string | undefined;
  let cachedRawProjectCwd: string | undefined;
  let epoch = 0;
  let inflightForceTask: Promise<BridgeHealthProbeResult> | undefined;
  let inflightSoftTask: Promise<BridgeHealthProbeResult> | undefined;
  let closed = false;

  function clearConfirmedState(nextState: 'unconfigured' | 'disconnected') {
    state = nextState;
    lastConfirmedHealth = undefined;
    lastConfirmedAt = undefined;
    degradedSince = undefined;
    consecutiveTransientFailures = 0;
    cachedBoundCwd = undefined;
    cachedRawProjectCwd = undefined;
  }

  function retainedSoftHealth(currentTime = now()): BridgeHealth | undefined {
    if (!lastConfirmedHealth) return undefined;
    if (state === 'healthy') {
      if (lastConfirmedAt !== undefined && currentTime - lastConfirmedAt <= swrHealthWindowMs) {
        return lastConfirmedHealth;
      }
      return undefined;
    }
    if (state === 'degraded') {
      if (
        consecutiveTransientFailures < transientFailureThreshold &&
        degradedSince !== undefined &&
        currentTime - degradedSince < transientGraceMs
      ) {
        return lastConfirmedHealth;
      }
      return undefined;
    }
    return undefined;
  }

  async function runProbe(force: boolean): Promise<BridgeHealthProbeResult> {
    const currentEpoch = ++epoch;
    const result = await executeBridgeProbe(bridge, force);
    if (closed || currentEpoch !== epoch) return result;

    if (result.status === 'healthy') {
      const { health } = result;
      if (health.canSend) {
        state = 'healthy';
        lastConfirmedHealth = health;
        lastConfirmedAt = now();
        degradedSince = undefined;
        consecutiveTransientFailures = 0;
      } else {
        clearConfirmedState(state === 'unconfigured' ? 'unconfigured' : 'disconnected');
      }

      const rawProjectCwd = typeof health.projectCwd === 'string' ? health.projectCwd.trim() : '';
      if (!enableCreate || !health.canCreate || !rawProjectCwd) {
        cachedBoundCwd = undefined;
        cachedRawProjectCwd = undefined;
        return result;
      }
      if (force || cachedRawProjectCwd !== rawProjectCwd || cachedBoundCwd === undefined) {
        const resolved = await resolvePath(rawProjectCwd).catch(() => undefined);
        if (!closed && currentEpoch === epoch) {
          cachedBoundCwd = resolved;
          cachedRawProjectCwd = resolved ? rawProjectCwd : undefined;
        }
      }
      return result;
    }

    if (result.kind !== 'transient') {
      clearConfirmedState(state === 'unconfigured' ? 'unconfigured' : 'disconnected');
      return result;
    }

    if ((state === 'healthy' || state === 'degraded') && lastConfirmedHealth) {
      const currentTime = now();
      const staleBeforeFailure =
        state === 'healthy' &&
        (lastConfirmedAt === undefined || currentTime - lastConfirmedAt > swrHealthWindowMs);
      if (staleBeforeFailure) {
        clearConfirmedState('disconnected');
        return result;
      }
      consecutiveTransientFailures += 1;
      if (degradedSince === undefined) {
        degradedSince = currentTime;
      }
      if (
        consecutiveTransientFailures >= transientFailureThreshold ||
        currentTime - degradedSince >= transientGraceMs
      ) {
        clearConfirmedState('disconnected');
      } else {
        state = 'degraded';
      }
      return result;
    }

    cachedBoundCwd = undefined;
    cachedRawProjectCwd = undefined;
    return result;
  }

  function startProbeTask(force: boolean): Promise<BridgeHealthProbeResult> {
    const task = runProbe(force);
    if (force) {
      inflightForceTask = task;
      void task.finally(() => {
        if (inflightForceTask === task) inflightForceTask = undefined;
      });
    } else {
      inflightSoftTask = task;
      void task.finally(() => {
        if (inflightSoftTask === task) inflightSoftTask = undefined;
      });
    }
    return task;
  }

  return {
    get boundCwd(): string | undefined {
      return enableCreate ? cachedBoundCwd : undefined;
    },
    get state(): SidecarHealthState {
      return state;
    },
    async probe(force = false): Promise<BridgeHealth | undefined> {
      if (closed) return undefined;
      const task = force
        ? startProbeTask(true)
        : (inflightForceTask ?? inflightSoftTask ?? startProbeTask(false));
      const result = await task;
      if (closed) return undefined;
      if (result.status === 'healthy') {
        return result.health;
      }
      if (force) {
        return undefined;
      }
      return retainedSoftHealth();
    },
    async resolveForRead(
      probePromise: Promise<BridgeHealth | undefined>,
      waitMs: number,
    ): Promise<BridgeHealthReadResolution> {
      if (closed) return { health: undefined, state: 'unconfigured' };
      const currentTime = now();
      const needsWarmRevalidate =
        state === 'healthy' &&
        lastConfirmedHealth !== undefined &&
        lastConfirmedAt !== undefined &&
        currentTime - lastConfirmedAt > swrHealthWindowMs;
      const effectiveWaitMs = needsWarmRevalidate ? Math.max(waitMs, warmRevalidateWaitMs) : waitMs;
      const outcome = await waitForProbeWithin(probePromise, effectiveWaitMs);
      if (closed) return { health: undefined, state: 'unconfigured' };
      if (outcome.settled) {
        return { health: outcome.health, state };
      }
      const afterWaitTime = now();
      const retained = retainedSoftHealth(afterWaitTime);
      if (retained) {
        return { health: retained, state };
      }
      if (
        needsWarmRevalidate ||
        (state === 'degraded' &&
          degradedSince !== undefined &&
          afterWaitTime - degradedSince >= transientGraceMs)
      ) {
        return { health: undefined, state: 'disconnected' };
      }
      return { health: undefined, state };
    },
    markUnavailable() {
      if (closed) return;
      epoch += 1;
      inflightForceTask = undefined;
      inflightSoftTask = undefined;
      clearConfirmedState(state === 'unconfigured' ? 'unconfigured' : 'disconnected');
    },
    close() {
      closed = true;
      epoch += 1;
      inflightForceTask = undefined;
      inflightSoftTask = undefined;
      clearConfirmedState('unconfigured');
    },
  };
}

import { PierError } from '@ai-pier/core';
import type { AgyRpc } from './transport.ts';

const MAX_AUTH_REOPENS = 3;

interface SlotEntry {
  promise: Promise<AgyRpc>;
  rpc?: AgyRpc;
  authFingerprint?: string;
  closed: boolean;
  retired: boolean;
  rotationNotified: boolean;
  nullNotified: boolean;
  leases: number;
  retiredAt?: number;
  closing?: Promise<void>;
  stopObserver?: () => void;
}

export interface AcquiredRpc {
  rpc: AgyRpc;
  reused: boolean;
  /** Release the in-flight acquisition lease once immediate RPC setup finishes or hands off to a turn. */
  release(): void;
}

export interface AuthRotationEvent {
  draining: boolean;
  drainingCount: number;
}

export interface DrainingSettledEvent {
  drainingCount: number;
  residedMs: number;
}

export interface TransportSlotManager {
  acquire(): Promise<AcquiredRpc>;
  /** Atomically lease an existing RPC only if it is still the active, non-stale transport. */
  tryLease(rpc: AgyRpc): (() => void) | undefined;
  invalidate(staleRpc: AgyRpc): void;
  /** Retire a specific RPC if it is still active or draining; busy transports drain gracefully. */
  retire(staleRpc: AgyRpc): void;
  /** Re-check current active transport against on-disk auth state and reap any now-idle retired transports. */
  reconcileAuth(): boolean;
  /** Close any retired transports whose active turns, approvals, and in-flight leases have all settled. */
  reapDraining(): void;
  /** Report whether `rpc` is retired, detached, closed, or behind current on-disk auth state. */
  isStale(rpc: AgyRpc): boolean;
  close(): Promise<void>;
}

export interface TransportSlotConfig {
  fixedRpc?: AgyRpc;
  connect(onClose: () => void): Promise<AgyRpc>;
  onFrame(rpc: AgyRpc, frame: Record<string, unknown> | null): void;
  /** Synchronous opaque auth-generation probe captured before `connect()` and compared before reuse. */
  readAuthFingerprint?: () => string | undefined;
  /** Returns true when `rpc` still owns active turns or pending approvals and must drain before closing. */
  isBusy?: (rpc: AgyRpc) => boolean;
  /** Diagnostic callback invoked once per retired transport after state detachment completes. */
  onAuthRotate?: (event: AuthRotationEvent) => void;
  /** Diagnostic callback invoked when a previously draining transport finally closes and leaves the pool. */
  onDrainingSettled?: (event: DrainingSettledEvent) => void;
}

/**
 * Atomic single-slot ACP transport lifecycle manager with auth-generation rotation.
 *
 * Guarantees:
 * - Concurrent callers coalesce onto one in-flight `connect()` attempt.
 * - Failed or synchronously-closed connections never poison the slot.
 * - `onFrame(rpc, null)` runs at most once and before detaching observers.
 * - Stale connections are never silently returned; bounded reopens retry up to `MAX_AUTH_REOPENS`.
 * - Background closes never block fresh session creation and are fully awaited on `close()`.
 */
export function createTransportSlot(config: TransportSlotConfig): TransportSlotManager {
  let adapterClosed = false;
  let active: SlotEntry | undefined;
  const draining = new Set<SlotEntry>();
  const closing = new Set<Promise<void>>();
  const pendingConnects = new Set<Promise<void>>();
  let fixedObserved = false;
  let fixedStopObserver: (() => void) | undefined;

  const trackClosing = (task: Promise<void>): Promise<void> => {
    const settled = task.catch(() => {});
    closing.add(settled);
    void settled.finally(() => {
      closing.delete(settled);
    });
    return settled;
  };

  const closeRpcInBackground = (rpc: AgyRpc | undefined): Promise<void> => {
    if (!rpc || rpc.closed) return Promise.resolve();
    let task: Promise<void>;
    try {
      task = Promise.resolve(rpc.close?.());
    } catch (error) {
      task = Promise.reject(error);
    }
    return trackClosing(task);
  };

  const notifyDisconnectOnce = (entry: SlotEntry) => {
    if (entry.nullNotified || !entry.rpc) return;
    entry.nullNotified = true;
    config.onFrame(entry.rpc, null);
  };

  const notifyAuthRotationOnce = (entry: SlotEntry, isDraining: boolean) => {
    if (entry.rotationNotified) return;
    entry.rotationNotified = true;
    config.onAuthRotate?.({ draining: isDraining, drainingCount: draining.size });
  };

  const notifyDrainingSettledIfNeeded = (entry: SlotEntry) => {
    if (entry.retiredAt === undefined) return;
    const residedMs = Math.max(0, Date.now() - entry.retiredAt);
    entry.retiredAt = undefined;
    config.onDrainingSettled?.({ drainingCount: draining.size, residedMs });
  };

  const detachEntry = (entry: SlotEntry, stopObserver: boolean) => {
    entry.closed = true;
    const wasDraining = draining.delete(entry);
    if (stopObserver) {
      entry.stopObserver?.();
      entry.stopObserver = undefined;
    }
    if (active === entry) active = undefined;
    if (wasDraining) notifyDrainingSettledIfNeeded(entry);
  };

  const closeEntry = (entry: SlotEntry) => {
    try {
      notifyDisconnectOnce(entry);
    } finally {
      detachEntry(entry, true);
    }
  };

  const isEntryBusy = (entry: SlotEntry): boolean =>
    entry.leases > 0 || (entry.rpc !== undefined && config.isBusy?.(entry.rpc) === true);

  const closeEntryTransport = (entry: SlotEntry): Promise<void> => {
    if (entry.closing) return entry.closing;
    const rpc = entry.rpc;
    closeEntry(entry);
    const task = closeRpcInBackground(rpc);
    entry.closing = task;
    return task;
  };

  const tryCloseDraining = (entry: SlotEntry) => {
    if (!draining.has(entry)) return;
    if (entry.closed || entry.rpc?.closed) {
      closeEntry(entry);
      return;
    }
    if (!isEntryBusy(entry)) {
      void closeEntryTransport(entry);
    }
  };

  const retireEntry = (entry: SlotEntry, notifyRotation: boolean): void => {
    entry.retired = true;
    if (active === entry) active = undefined;
    if (!entry.rpc) {
      // Still connecting: connectPromise handler observes `entry.retired` and closes on arrival.
      if (notifyRotation) notifyAuthRotationOnce(entry, false);
      return;
    }
    if (entry.closed || entry.rpc.closed) {
      closeEntry(entry);
      if (notifyRotation) notifyAuthRotationOnce(entry, false);
      return;
    }
    if (isEntryBusy(entry)) {
      if (!draining.has(entry)) {
        entry.retiredAt = Date.now();
        draining.add(entry);
      }
      if (notifyRotation) notifyAuthRotationOnce(entry, true);
      return;
    }
    void closeEntryTransport(entry);
    if (notifyRotation) notifyAuthRotationOnce(entry, false);
  };

  const createRelease = (entry: SlotEntry): (() => void) => {
    entry.leases += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.leases = Math.max(0, entry.leases - 1);
      if (entry.retired) {
        tryCloseDraining(entry);
      }
    };
  };

  const grantLease = (entry: SlotEntry, rpc: AgyRpc, reused: boolean): AcquiredRpc => ({
    rpc,
    reused,
    release: createRelease(entry),
  });

  const findEntryByRpc = (rpc: AgyRpc): SlotEntry | undefined => {
    if (active?.rpc === rpc) return active;
    for (const entry of draining) {
      if (entry.rpc === rpc) return entry;
    }
    return undefined;
  };

  const adapterClosedError = () => new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
  const disconnectedError = () =>
    new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
  const reopenExhaustedError = () =>
    new PierError('agy_disconnected', 'Agy CLI 凭据持续变更，ACP 连接未能稳定建立。', 503);
  const reopenOrThrow = (remainingReopens: number): Promise<AcquiredRpc> => {
    if (remainingReopens > 0) return acquireInternal(remainingReopens - 1);
    throw reopenExhaustedError();
  };
  const isFingerprintStale = (expected: string | undefined): boolean =>
    Boolean(config.readAuthFingerprint && config.readAuthFingerprint() !== expected);

  async function acquireInternal(remainingReopens: number): Promise<AcquiredRpc> {
    if (adapterClosed) throw adapterClosedError();
    if (config.fixedRpc) {
      const rpc = config.fixedRpc;
      if (!fixedObserved) {
        fixedObserved = true;
        fixedStopObserver = rpc.observe?.((frame) => config.onFrame(rpc, frame));
      }
      return { rpc, reused: false, release() {} };
    }

    if (active && (active.closed || active.rpc?.closed)) {
      if (active.closed) closeEntry(active);
      else detachEntry(active, false);
    }

    const currentFingerprint = config.readAuthFingerprint?.();
    if (active && active.authFingerprint !== currentFingerprint) retireEntry(active, true);

    if (active) {
      const current = active;
      const wasEstablished = current.rpc !== undefined;
      let rpc: AgyRpc;
      try {
        rpc = await current.promise;
      } catch (error) {
        if (current.retired && !adapterClosed) return reopenOrThrow(remainingReopens);
        throw error;
      }
      if (adapterClosed) throw adapterClosedError();
      if (current.closed || current.retired || rpc.closed || active !== current) {
        if (wasEstablished || current.retired) return reopenOrThrow(remainingReopens);
        throw disconnectedError();
      }
      if (isFingerprintStale(current.authFingerprint)) {
        retireEntry(current, true);
        return reopenOrThrow(remainingReopens);
      }
      return grantLease(current, rpc, wasEstablished);
    }

    let resolveEntry!: (rpc: AgyRpc) => void;
    let rejectEntry!: (error: unknown) => void;
    const entryPromise = new Promise<AgyRpc>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    // Avoid unhandled rejection if a connect attempt fails after close() stopped awaiting it.
    entryPromise.catch(() => {});

    const entry: SlotEntry = {
      promise: entryPromise,
      authFingerprint: currentFingerprint,
      closed: false,
      retired: false,
      rotationNotified: false,
      nullNotified: false,
      leases: 0,
    };
    active = entry;

    let connectPromise: Promise<AgyRpc>;
    try {
      connectPromise = Promise.resolve(config.connect(() => closeEntry(entry)));
    } catch (error) {
      closeEntry(entry);
      rejectEntry(error);
      throw error;
    }

    const connectLifecycle = connectPromise
      .then(
        (rpc) => {
          if (adapterClosed || entry.closed || entry.retired || rpc.closed || active !== entry) {
            closeEntry(entry);
            rejectEntry(disconnectedError());
            return closeRpcInBackground(rpc);
          }
          if (isFingerprintStale(entry.authFingerprint)) {
            entry.retired = true;
            closeEntry(entry);
            rejectEntry(disconnectedError());
            const closingTask = closeRpcInBackground(rpc);
            notifyAuthRotationOnce(entry, false);
            return closingTask;
          }
          entry.rpc = rpc;
          entry.stopObserver = rpc.observe?.((frame) => {
            if (frame === null) {
              closeEntry(entry);
              return;
            }
            config.onFrame(rpc, frame);
          });
          resolveEntry(rpc);
        },
        (error) => {
          closeEntry(entry);
          rejectEntry(error);
        },
      )
      .finally(() => {
        pendingConnects.delete(connectLifecycle);
      });
    pendingConnects.add(connectLifecycle);

    let rpc: AgyRpc;
    try {
      rpc = await entry.promise;
    } catch (error) {
      if (entry.retired && !adapterClosed) return reopenOrThrow(remainingReopens);
      throw error;
    }
    if (adapterClosed) throw adapterClosedError();
    if (entry.closed || entry.retired || rpc.closed || active !== entry) {
      if (entry.retired) return reopenOrThrow(remainingReopens);
      throw disconnectedError();
    }
    if (isFingerprintStale(entry.authFingerprint)) {
      retireEntry(entry, true);
      return reopenOrThrow(remainingReopens);
    }
    return grantLease(entry, rpc, false);
  }

  return {
    acquire: () => acquireInternal(MAX_AUTH_REOPENS),
    tryLease(rpc) {
      if (adapterClosed || rpc.closed) return undefined;
      if (config.fixedRpc) {
        return config.fixedRpc === rpc ? () => {} : undefined;
      }
      if (!active || active.rpc !== rpc || active.closed || active.retired) {
        return undefined;
      }
      if (config.readAuthFingerprint && config.readAuthFingerprint() !== active.authFingerprint) {
        retireEntry(active, true);
        return undefined;
      }
      return createRelease(active);
    },
    invalidate(staleRpc) {
      if (config.fixedRpc) return;
      const entry = findEntryByRpc(staleRpc);
      if (entry) {
        void closeEntryTransport(entry);
        return;
      }
      void closeRpcInBackground(staleRpc);
    },
    retire(staleRpc) {
      if (config.fixedRpc) return;
      const entry = findEntryByRpc(staleRpc);
      if (!entry) return;
      if (active === entry) {
        retireEntry(entry, true);
      } else {
        tryCloseDraining(entry);
      }
    },
    reconcileAuth() {
      if (adapterClosed || config.fixedRpc) return false;
      let rotated = false;
      if (active && !active.closed && !active.rpc?.closed) {
        const currentFingerprint = config.readAuthFingerprint?.();
        if (active.authFingerprint !== currentFingerprint) {
          retireEntry(active, true);
          rotated = true;
        }
      }
      for (const entry of [...draining]) {
        tryCloseDraining(entry);
      }
      return rotated;
    },
    reapDraining() {
      if (adapterClosed || config.fixedRpc) return;
      for (const entry of [...draining]) {
        tryCloseDraining(entry);
      }
    },
    isStale(rpc) {
      if (rpc.closed) return true;
      if (config.fixedRpc) return config.fixedRpc !== rpc;
      if (!active || active.rpc !== rpc) return true;
      if (active.closed || active.retired) return true;
      if (!config.readAuthFingerprint) return false;
      return config.readAuthFingerprint() !== active.authFingerprint;
    },
    async close() {
      adapterClosed = true;
      if (config.fixedRpc) {
        fixedStopObserver?.();
        fixedStopObserver = undefined;
        fixedObserved = false;
        return;
      }
      const entries: SlotEntry[] = [];
      if (active) {
        entries.push(active);
        active = undefined;
      }
      for (const entry of draining) {
        entries.push(entry);
      }
      draining.clear();
      await Promise.all(
        entries.map(async (entry) => {
          entry.closed = true;
          entry.stopObserver?.();
          entry.stopObserver = undefined;
          const rpc = entry.rpc ?? (await entry.promise.catch(() => undefined));
          await closeRpcInBackground(rpc);
        }),
      );
      while (pendingConnects.size > 0 || closing.size > 0) {
        await Promise.allSettled([...pendingConnects, ...closing]);
      }
    },
  };
}

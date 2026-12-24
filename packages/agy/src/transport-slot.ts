import { PierError } from '@ai-pier/core';
import type { AgyRpc } from './transport.ts';

interface SlotEntry {
  promise: Promise<AgyRpc>;
  rpc?: AgyRpc;
  authFingerprint?: string;
  closed: boolean;
  retired: boolean;
  nullNotified: boolean;
  leases: number;
  closing?: Promise<void>;
  stopObserver?: () => void;
}

export interface AcquiredRpc {
  rpc: AgyRpc;
  reused: boolean;
  /** Release the in-flight acquisition lease once immediate RPC setup finishes or hands off to a turn. */
  release(): void;
}

export interface TransportSlotManager {
  acquire(): Promise<AcquiredRpc>;
  invalidate(staleRpc: AgyRpc): void;
  /** Retire a specific RPC if it is still active or draining; busy transports drain gracefully. */
  retire(staleRpc: AgyRpc): void;
  /** Re-check current active transport against on-disk auth state and reap any now-idle retired transports. */
  reconcileAuth(): boolean;
  /** Close any retired transports whose active turns, approvals, and in-flight leases have all settled. */
  reapDraining(): void;
  /** Report whether `rpc` was started under an auth fingerprint that differs from current on-disk state. */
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
  /** Diagnostic callback invoked whenever an existing transport is retired for auth rotation. */
  onAuthRotate?: (event: { draining: boolean }) => void;
}

/**
 * Atomic single-slot ACP transport lifecycle manager with auth-generation rotation.
 *
 * Guarantees:
 * - Concurrent callers coalesce onto one in-flight `connect()` attempt.
 * - Failed or synchronously-closed connections never poison the slot.
 * - `onFrame(rpc, null)` runs at most once and before detaching observers.
 * - Closing or dead handles are never handed out; stale reused connections can be
 *   invalidated cleanly without tearing down a newer replacement connection.
 * - When on-disk auth credentials rotate, idle connections close gracefully and are
 *   replaced immediately, while busy connections (with active turns, approvals, or
 *   in-flight leases) detach into a draining set and close as soon as they become idle.
 */
export function createTransportSlot(config: TransportSlotConfig): TransportSlotManager {
  let adapterClosed = false;
  let active: SlotEntry | undefined;
  const draining = new Set<SlotEntry>();
  let fixedObserved = false;
  let fixedStopObserver: (() => void) | undefined;

  const notifyDisconnectOnce = (entry: SlotEntry) => {
    if (entry.nullNotified || !entry.rpc) return;
    entry.nullNotified = true;
    config.onFrame(entry.rpc, null);
  };

  const detachEntry = (entry: SlotEntry, stopObserver: boolean) => {
    entry.closed = true;
    draining.delete(entry);
    if (stopObserver) {
      entry.stopObserver?.();
      entry.stopObserver = undefined;
    }
    if (active === entry) active = undefined;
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
    const task =
      rpc && !rpc.closed ? Promise.resolve(rpc.close?.()).catch(() => {}) : Promise.resolve();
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

  const retireEntry = (entry: SlotEntry, notifyRotation: boolean): Promise<void> | undefined => {
    entry.retired = true;
    if (active === entry) active = undefined;
    if (!entry.rpc) {
      // Still connecting: connectPromise handler observes `entry.retired` and closes it on arrival.
      return undefined;
    }
    if (entry.closed || entry.rpc.closed) {
      closeEntry(entry);
      return entry.closing;
    }
    if (isEntryBusy(entry)) {
      const added = !draining.has(entry);
      draining.add(entry);
      if (notifyRotation && added) config.onAuthRotate?.({ draining: true });
      return undefined;
    }
    if (notifyRotation) config.onAuthRotate?.({ draining: false });
    return closeEntryTransport(entry);
  };

  const grantLease = (entry: SlotEntry, rpc: AgyRpc, reused: boolean): AcquiredRpc => {
    entry.leases += 1;
    let released = false;
    return {
      rpc,
      reused,
      release() {
        if (released) return;
        released = true;
        entry.leases = Math.max(0, entry.leases - 1);
        if (entry.retired) {
          tryCloseDraining(entry);
        }
      },
    };
  };

  const findEntryByRpc = (rpc: AgyRpc): SlotEntry | undefined => {
    if (active?.rpc === rpc) return active;
    for (const entry of draining) {
      if (entry.rpc === rpc) return entry;
    }
    return undefined;
  };

  async function acquireInternal(allowReopenAfterStale: boolean): Promise<AcquiredRpc> {
    if (adapterClosed) {
      throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    }
    if (config.fixedRpc) {
      const rpc = config.fixedRpc;
      if (!fixedObserved) {
        fixedObserved = true;
        fixedStopObserver = rpc.observe?.((frame) => config.onFrame(rpc, frame));
      }
      return { rpc, reused: false, release() {} };
    }

    if (active && (active.closed || active.rpc?.closed)) {
      if (active.closed) {
        closeEntry(active);
      } else {
        // Process exited while stdout drain/close callback may still be pending:
        // detach the slot immediately so new callers spawn a fresh connection.
        detachEntry(active, false);
      }
    }

    const currentFingerprint = config.readAuthFingerprint?.();
    let previousClose: Promise<void> | undefined;
    if (active && active.authFingerprint !== currentFingerprint) {
      previousClose = retireEntry(active, true);
    }

    if (active) {
      const current = active;
      const wasEstablished = current.rpc !== undefined;
      let rpc: AgyRpc;
      try {
        rpc = await current.promise;
      } catch (error) {
        if (current.retired && allowReopenAfterStale && !adapterClosed) {
          return acquireInternal(false);
        }
        throw error;
      }
      if (adapterClosed) {
        throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
      }
      if (current.closed || current.retired || rpc.closed || active !== current) {
        if ((wasEstablished || current.retired) && allowReopenAfterStale) {
          return acquireInternal(false);
        }
        throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
      }
      if (
        config.readAuthFingerprint &&
        config.readAuthFingerprint() !== current.authFingerprint &&
        allowReopenAfterStale
      ) {
        retireEntry(current, true);
        return acquireInternal(false);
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

    connectPromise.then(
      async (rpc) => {
        if (previousClose) {
          await previousClose.catch(() => {});
        }
        if (adapterClosed || entry.closed || entry.retired || rpc.closed || active !== entry) {
          closeEntry(entry);
          if (!rpc.closed) {
            await rpc.close?.().catch(() => {});
          }
          rejectEntry(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
          return;
        }
        if (config.readAuthFingerprint && config.readAuthFingerprint() !== entry.authFingerprint) {
          entry.retired = true;
          config.onAuthRotate?.({ draining: false });
          closeEntry(entry);
          if (!rpc.closed) {
            await rpc.close?.().catch(() => {});
          }
          rejectEntry(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
          return;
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
    );

    let rpc: AgyRpc;
    try {
      rpc = await entry.promise;
    } catch (error) {
      if (entry.retired && allowReopenAfterStale && !adapterClosed) {
        return acquireInternal(false);
      }
      throw error;
    }
    if (adapterClosed) {
      throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    }
    if (entry.closed || entry.retired || rpc.closed || active !== entry) {
      if (entry.retired && allowReopenAfterStale) {
        return acquireInternal(false);
      }
      throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
    }
    return grantLease(entry, rpc, false);
  }

  return {
    acquire: () => acquireInternal(true),
    invalidate(staleRpc) {
      if (config.fixedRpc) return;
      const entry = findEntryByRpc(staleRpc);
      if (entry) {
        closeEntry(entry);
      }
      if (!staleRpc.closed) {
        void staleRpc.close?.().catch(() => {});
      }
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
      if (config.fixedRpc) return false;
      const entry = findEntryByRpc(rpc);
      if (!entry) return false;
      if (entry.retired) return true;
      if (!config.readAuthFingerprint) return false;
      return config.readAuthFingerprint() !== entry.authFingerprint;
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
          await rpc?.close?.().catch(() => {});
        }),
      );
    },
  };
}

export interface AgyTransportPoolConfig {
  fixedRpc?: AgyRpc;
  isClosed: () => boolean;
  connect: (skipPermissions: boolean, onClose: () => void) => Promise<AgyRpc>;
  onFrame: (rpc: AgyRpc, frame: Record<string, unknown> | null) => void;
  readAuthFingerprint: () => string | undefined;
  isBusy: (rpc: AgyRpc) => boolean;
  onAuthRotate?: (event: { slot: 'standard' | 'bypass'; draining: boolean }) => void;
}

export interface AgyTransportPool {
  slotFor(skipPermissions?: boolean): TransportSlotManager;
  acquire(skipPermissions?: boolean): Promise<AcquiredRpc>;
  withRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T>;
  runReadOnlyRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T>;
  reconcileAuth(): void;
  reapDraining(): void;
  close(): Promise<void>;
}

/**
 * Dual-slot (`standard` + `--dangerously-skip-permissions`) ACP transport pool.
 * Coordinates auth-rotation across both slots so switching accounts never leaves
 * either resident subprocess bound to stale credentials.
 */
export function createAgyTransportPool(config: AgyTransportPoolConfig): AgyTransportPool {
  let standardSlot!: TransportSlotManager;
  let bypassSlot!: TransportSlotManager;

  const handleAuthRotate = (slot: 'standard' | 'bypass', { draining }: { draining: boolean }) => {
    config.onAuthRotate?.({ slot, draining });
    const sibling = slot === 'standard' ? bypassSlot : standardSlot;
    sibling?.reconcileAuth();
  };

  standardSlot = createTransportSlot({
    fixedRpc: config.fixedRpc,
    connect: (onClose) => config.connect(false, onClose),
    onFrame: config.onFrame,
    readAuthFingerprint: config.readAuthFingerprint,
    isBusy: config.isBusy,
    onAuthRotate: (event) => handleAuthRotate('standard', event),
  });
  bypassSlot = createTransportSlot({
    fixedRpc: config.fixedRpc,
    connect: (onClose) => config.connect(true, onClose),
    onFrame: config.onFrame,
    readAuthFingerprint: config.readAuthFingerprint,
    isBusy: config.isBusy,
    onAuthRotate: (event) => handleAuthRotate('bypass', event),
  });

  const slotFor = (skipPermissions = false): TransportSlotManager =>
    config.fixedRpc ? standardSlot : skipPermissions ? bypassSlot : standardSlot;

  const reconcileAuth = () => {
    if (config.isClosed()) return;
    standardSlot.reconcileAuth();
    bypassSlot.reconcileAuth();
  };

  const reapDraining = () => {
    if (config.isClosed()) return;
    standardSlot.reapDraining();
    bypassSlot.reapDraining();
  };

  const acquire = async (skipPermissions = false): Promise<AcquiredRpc> => {
    if (config.isClosed()) {
      throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    }
    return slotFor(skipPermissions).acquire();
  };

  return {
    slotFor,
    acquire,
    async withRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T> {
      const acquired = await acquire(skipPermissions);
      try {
        return await operation(acquired.rpc);
      } catch (error) {
        reconcileAuth();
        throw error;
      } finally {
        acquired.release();
      }
    },
    async runReadOnlyRpc<T>(
      skipPermissions: boolean,
      operation: (rpc: AgyRpc) => Promise<T>,
    ): Promise<T> {
      if (config.isClosed()) {
        throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
      }
      const slot = slotFor(skipPermissions);
      let acquired = await slot.acquire();
      try {
        return await operation(acquired.rpc);
      } catch (error) {
        if (
          acquired.reused &&
          !config.fixedRpc &&
          !config.isClosed() &&
          error instanceof PierError &&
          (error.code === 'agy_disconnected' ||
            (error.code === 'agy_auth_required' && slot.isStale(acquired.rpc)))
        ) {
          if (error.code === 'agy_disconnected') slot.invalidate(acquired.rpc);
          else slot.retire(acquired.rpc);
          acquired.release();
          acquired = await slot.acquire();
          return await operation(acquired.rpc);
        }
        throw error;
      } finally {
        acquired.release();
      }
    },
    reconcileAuth,
    reapDraining,
    async close() {
      await Promise.all([standardSlot.close(), bypassSlot.close()]);
    },
  };
}

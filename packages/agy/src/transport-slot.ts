import { PierError } from '@ai-pier/core';
import type { AgyRpc } from './transport.ts';

interface SlotEntry {
  promise: Promise<AgyRpc>;
  rpc?: AgyRpc;
  closed: boolean;
  nullNotified: boolean;
  stopObserver?: () => void;
}

export interface AcquiredRpc {
  rpc: AgyRpc;
  reused: boolean;
}

export interface TransportSlotManager {
  acquire(): Promise<AcquiredRpc>;
  invalidate(staleRpc: AgyRpc): void;
  close(): Promise<void>;
}

export interface TransportSlotConfig {
  fixedRpc?: AgyRpc;
  connect(onClose: () => void): Promise<AgyRpc>;
  onFrame(rpc: AgyRpc, frame: Record<string, unknown> | null): void;
}

/**
 * Atomic single-slot ACP transport lifecycle manager.
 *
 * Guarantees:
 * - Concurrent callers coalesce onto one in-flight `connect()` attempt.
 * - Failed or synchronously-closed connections never poison the slot.
 * - `onFrame(rpc, null)` runs at most once and before detaching observers.
 * - Closing or dead handles are never handed out; stale reused connections can be
 *   invalidated cleanly without tearing down a newer replacement connection.
 */
export function createTransportSlot(config: TransportSlotConfig): TransportSlotManager {
  let adapterClosed = false;
  let active: SlotEntry | undefined;
  let fixedObserved = false;
  let fixedStopObserver: (() => void) | undefined;

  const notifyDisconnectOnce = (entry: SlotEntry) => {
    if (entry.nullNotified || !entry.rpc) return;
    entry.nullNotified = true;
    config.onFrame(entry.rpc, null);
  };

  const detachEntry = (entry: SlotEntry, stopObserver: boolean) => {
    entry.closed = true;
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
      return { rpc, reused: false };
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

    if (active) {
      const current = active;
      const wasEstablished = current.rpc !== undefined;
      const rpc = await current.promise;
      if (adapterClosed) {
        throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
      }
      if (current.closed || rpc.closed || active !== current) {
        if (wasEstablished && allowReopenAfterStale) {
          return acquireInternal(false);
        }
        throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
      }
      return { rpc, reused: wasEstablished };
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
      closed: false,
      nullNotified: false,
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
        if (adapterClosed || entry.closed || rpc.closed || active !== entry) {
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

    const rpc = await entry.promise;
    if (adapterClosed) {
      throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    }
    if (entry.closed || rpc.closed || active !== entry) {
      throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
    }
    return { rpc, reused: false };
  }

  return {
    acquire: () => acquireInternal(true),
    invalidate(staleRpc) {
      if (config.fixedRpc) return;
      if (active?.rpc === staleRpc) {
        closeEntry(active);
      }
      if (!staleRpc.closed) {
        void staleRpc.close?.().catch(() => {});
      }
    },
    async close() {
      adapterClosed = true;
      if (config.fixedRpc) {
        fixedStopObserver?.();
        fixedStopObserver = undefined;
        fixedObserved = false;
        return;
      }
      const current = active;
      active = undefined;
      if (!current) return;
      current.closed = true;
      current.stopObserver?.();
      current.stopObserver = undefined;
      const rpc = current.rpc ?? (await current.promise.catch(() => undefined));
      await rpc?.close?.().catch(() => {});
    },
  };
}

import { PierError } from '@ai-pier/core';
import {
  isAgyTransportDisconnectError,
  preWriteRuntimeUnavailable,
  toPreWriteRuntimeUnavailable,
} from './disconnect-errors.ts';
import type { AgyRpc } from './transport.ts';
import {
  createTransportSlot,
  type AcquiredRpc,
  type AuthRotationEvent,
  type DrainingSettledEvent,
  type TransportRecycleEvent,
  type TransportSlotManager,
} from './transport-slot.ts';

export type TransportSlotName = 'standard' | 'bypass';

export interface AgyTransportPoolConfig {
  fixedRpc?: AgyRpc;
  isClosed: () => boolean;
  connect: (skipPermissions: boolean, onClose: () => void) => Promise<AgyRpc>;
  onFrame: (rpc: AgyRpc, frame: Record<string, unknown> | null) => void;
  readAuthFingerprint: () => string | undefined;
  isBusy: (rpc: AgyRpc) => boolean;
  maxSessionsPerTransport?: number;
  idleTransportTimeoutMs?: number;
  onAuthRotate?: (event: AuthRotationEvent & { slot: TransportSlotName }) => void;
  onRecycleRotate?: (event: TransportRecycleEvent & { slot: TransportSlotName }) => void;
  onDrainingSettled?: (event: DrainingSettledEvent & { slot: TransportSlotName }) => void;
}

export interface AgyTransportPool {
  slotFor(skipPermissions?: boolean): TransportSlotManager;
  acquire(skipPermissions?: boolean): Promise<AcquiredRpc>;
  /** Lease an existing RPC only if it is currently the active, non-stale transport in either slot. */
  tryLease(rpc: AgyRpc): (() => void) | undefined;
  /** Record a session open (`new`/`fork`/`resume`/`load`) on `rpc` in whichever slot owns it. */
  recordSessionOpen(rpc: AgyRpc): void;
  withRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T>;
  runReadOnlyRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T>;
  reconcileAuth(): void;
  reapDraining(): void;
  close(): Promise<void>;
}

/**
 * Dual-slot (`standard` + `--dangerously-skip-permissions`) ACP transport pool.
 * Coordinates auth-rotation across both slots with re-entrancy protection so switching
 * accounts never leaves either resident subprocess bound to stale credentials.
 */
export function createAgyTransportPool(config: AgyTransportPoolConfig): AgyTransportPool {
  let standardSlot!: TransportSlotManager;
  let bypassSlot!: TransportSlotManager;
  let reconcilingSibling = false;

  const handleAuthRotate = (slot: TransportSlotName, event: AuthRotationEvent) => {
    config.onAuthRotate?.({ slot, ...event });
    if (reconcilingSibling) return;
    reconcilingSibling = true;
    try {
      const sibling = slot === 'standard' ? bypassSlot : standardSlot;
      sibling?.reconcileAuth();
    } finally {
      reconcilingSibling = false;
    }
  };

  standardSlot = createTransportSlot({
    fixedRpc: config.fixedRpc,
    connect: (onClose) => config.connect(false, onClose),
    onFrame: config.onFrame,
    readAuthFingerprint: config.readAuthFingerprint,
    isBusy: config.isBusy,
    maxSessionsPerTransport: config.maxSessionsPerTransport,
    idleTransportTimeoutMs: config.idleTransportTimeoutMs,
    onAuthRotate: (event) => handleAuthRotate('standard', event),
    onRecycleRotate: (event) => config.onRecycleRotate?.({ slot: 'standard', ...event }),
    onDrainingSettled: (event) => config.onDrainingSettled?.({ slot: 'standard', ...event }),
  });
  bypassSlot = createTransportSlot({
    fixedRpc: config.fixedRpc,
    connect: (onClose) => config.connect(true, onClose),
    onFrame: config.onFrame,
    readAuthFingerprint: config.readAuthFingerprint,
    isBusy: config.isBusy,
    maxSessionsPerTransport: config.maxSessionsPerTransport,
    idleTransportTimeoutMs: config.idleTransportTimeoutMs,
    onAuthRotate: (event) => handleAuthRotate('bypass', event),
    onRecycleRotate: (event) => config.onRecycleRotate?.({ slot: 'bypass', ...event }),
    onDrainingSettled: (event) => config.onDrainingSettled?.({ slot: 'bypass', ...event }),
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
      throw preWriteRuntimeUnavailable('Agy CLI 适配器已关闭。');
    }
    return slotFor(skipPermissions).acquire();
  };

  return {
    slotFor,
    acquire,
    tryLease(rpc) {
      if (config.isClosed()) return undefined;
      return standardSlot.tryLease(rpc) ?? (config.fixedRpc ? undefined : bypassSlot.tryLease(rpc));
    },
    recordSessionOpen(rpc) {
      if (config.isClosed() || config.fixedRpc) return;
      standardSlot.recordSessionOpen(rpc);
      bypassSlot.recordSessionOpen(rpc);
    },
    async withRpc<T>(skipPermissions: boolean, operation: (rpc: AgyRpc) => Promise<T>): Promise<T> {
      const acquired = await acquire(skipPermissions);
      try {
        return await operation(acquired.rpc);
      } catch (error) {
        acquired.release();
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
        throw preWriteRuntimeUnavailable('Agy CLI 适配器已关闭。');
      }
      const slot = slotFor(skipPermissions);
      let acquired = await slot.acquire();
      try {
        return await operation(acquired.rpc);
      } catch (error) {
        const isDisconnect = isAgyTransportDisconnectError(error);
        if (
          acquired.reused &&
          !config.fixedRpc &&
          !config.isClosed() &&
          (isDisconnect ||
            (error instanceof PierError &&
              error.code === 'agy_auth_required' &&
              slot.isStale(acquired.rpc)))
        ) {
          const staleRpc = acquired.rpc;
          // Release our own lease first so retiring an otherwise-idle transport does not misreport draining: true.
          acquired.release();
          if (isDisconnect) slot.invalidate(staleRpc);
          else slot.retire(staleRpc);
          acquired = await slot.acquire();
          try {
            return await operation(acquired.rpc);
          } catch (retryError) {
            acquired.release();
            reconcileAuth();
            throw toPreWriteRuntimeUnavailable(retryError);
          }
        }
        acquired.release();
        reconcileAuth();
        throw toPreWriteRuntimeUnavailable(error);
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

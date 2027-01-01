import { autoApproveOptionId } from './approvals.ts';
import { toPreWriteRuntimeUnavailable } from './disconnect-errors.ts';
import { agyFullAccessModeId } from './protocol.ts';
import {
  reconcilePendingApprovals,
  validateModeId,
  type ChangePublisher,
  type SessionRegistry,
} from './session.ts';
import type { AgyHistory } from './history.ts';
import type { AgyTransportPool } from './transport-pool.ts';

export interface PermissionModeDeps {
  registry: SessionRegistry;
  history: AgyHistory;
  transportPool: AgyTransportPool;
  publish: ChangePublisher;
}

export async function applyAgyPermissionMode(
  deps: PermissionModeDeps,
  nativeId: string,
  mode: string,
): Promise<{ permissionMode: string }> {
  validateModeId(mode);
  const { managed } = deps.registry;
  let entry = managed.get(nativeId);
  if (!entry) {
    const session = await deps.history.resolveStoredOrRpcSession(nativeId);
    entry = deps.registry.getOrCreateManaged(session);
  }
  if (mode === agyFullAccessModeId) {
    entry.preferredMode = agyFullAccessModeId;
    entry.skipPermissions = true;
    entry.unloadAfterTurn = false;
    entry.currentSettings = { ...entry.currentSettings, permissionMode: agyFullAccessModeId };
    reconcilePendingApprovals(entry);
    let clearedLiveApprovals = false;
    for (const [key, pending] of [...entry.pendingApprovals]) {
      const optionId = autoApproveOptionId(pending);
      entry.pendingApprovals.delete(key);
      if (optionId && pending.rpc.closed !== true && typeof pending.rpc.respond === 'function') {
        clearedLiveApprovals = true;
        try {
          pending.rpc.respond(pending.requestId, {
            outcome: { outcome: 'selected', optionId },
          });
        } catch {
          // Transport closed mid-response; stale convergence runs on read.
        }
      }
    }
    if (clearedLiveApprovals || entry.pendingApprovals.size === 0) {
      entry.staleApprovalAt = undefined;
    }
    deps.publish({ nativeId, scope: 'session' });
    deps.transportPool.reapDraining();
    return { permissionMode: agyFullAccessModeId };
  }
  const liveRpc =
    entry.rpc && entry.rpc.closed !== true
      ? entry.rpc
      : [...entry.pendingApprovals.values()].find((pending) => pending.rpc.closed !== true)?.rpc;
  const onBypassTransport = Boolean(entry.rpcBypass && entry.loaded && liveRpc);
  if (onBypassTransport) {
    entry.skipPermissions = false;
    entry.preferredMode = mode;
    entry.currentSettings = { ...entry.currentSettings, permissionMode: mode };
    if (!entry.activeTurn && entry.pendingApprovals.size === 0) {
      await deps.registry.unloadSession(entry);
    } else {
      entry.unloadAfterTurn = true;
    }
    deps.publish({ nativeId, scope: 'session' });
    return { permissionMode: mode };
  }
  let unloadDeferred = false;
  if (liveRpc) {
    const release = deps.transportPool.tryLease(liveRpc);
    if (release) {
      try {
        await liveRpc.request(
          'session/set_mode',
          { sessionId: nativeId, modeId: mode },
          { timeoutMs: 10_000 },
        );
      } catch (error) {
        throw toPreWriteRuntimeUnavailable(error);
      } finally {
        release();
      }
    } else if (entry.loaded) {
      if (!entry.activeTurn && entry.pendingApprovals.size === 0) {
        await deps.registry.unloadSession(entry);
        deps.transportPool.reconcileAuth();
      } else {
        unloadDeferred = true;
      }
    }
  }
  // Remembered even without a live connection: the send path applies it via
  // session/set_mode (or transport migration for full-access) on the next turn.
  entry.skipPermissions = false;
  entry.unloadAfterTurn = unloadDeferred;
  entry.preferredMode = mode;
  entry.currentSettings = { ...entry.currentSettings, permissionMode: mode };
  deps.publish({ nativeId, scope: 'session' });
  return { permissionMode: mode };
}

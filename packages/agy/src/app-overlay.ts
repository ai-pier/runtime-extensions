import { normalizeWaiting, type Activity, type ActivityWaitItem } from '@ai-pier/core';
import {
  readTranscriptSnapshot,
  type StoredImage,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import type { SavedUpload } from './app-input.ts';
import {
  DEFAULT_ACTIVE_PENDING_TTL_MS,
  DEFAULT_IDLE_PENDING_GRACE_MS,
  DEFAULT_MAX_ACTIVE_PENDING_TTL_MS,
  DEFAULT_MAX_PENDING_TURNS,
  appendProvisionalPendingTurns,
  canOverlayOnTailForState,
  earliestAnchorTurnNumber,
  evaluatePendingRetention,
  findOverlayImageInState,
  hardExpirationBeforeReconcile,
  uploadsFromBindingRecord,
  type PendingExpirationReason,
  type PendingRetentionPolicy,
} from './app-overlay-policy.ts';
import { hasNativeUndeliveredUserMessages } from './app-undelivered-inbox.ts';
import {
  assignGroupSourceMessageId,
  capturePendingTurnAnchor,
  collectUserInputGroups,
  commitInputBindingResolutions,
  ensureImageAssetIndexLoaded,
  loadSessionInputBindings,
  reconcileOverlayGroups,
  type BindingResolutionUpdate,
  type StagedBindingCandidate,
} from './input-binding/index.ts';

export {
  capturePendingTurnAnchor,
  DEFAULT_ACTIVE_PENDING_TTL_MS,
  DEFAULT_IDLE_PENDING_GRACE_MS,
  DEFAULT_MAX_ACTIVE_PENDING_TTL_MS,
  DEFAULT_MAX_PENDING_TURNS,
};

const MAX_TRACKED_RANGES = 512;

export interface PendingTurnAnchor {
  /** Last native `range.id` present at send time (snapshot-invariant across tail & full reads). */
  lastTurnId: string;
  /** Last native user-input group key present at send time (for same-turn inline inputs). */
  lastGroupKey?: string;
  /** Monotonic turn number parsed from `lastTurnId`, used if a later tail window advances past it. */
  lastTurnNumber?: number;
}

export interface PendingTurn {
  baseTurnCount: number;
  baseMessageCount?: number;
  baseAnchor?: PendingTurnAnchor;
  turnId: string;
  requestId?: string;
  nativeGroupId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
  createdAtMs: number;
  idleSinceMs?: number;
}

export interface EnqueuePendingTurnInput {
  baseTurnCount: number;
  baseMessageCount?: number;
  baseAnchor?: PendingTurnAnchor;
  turnId: string;
  requestId?: string;
  nativeGroupId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
}

export interface SessionOverlay {
  submittedRequests: Map<string, string>;
  settledInputs: Set<string>;
  ambiguousRequests: Set<string>;
  stagedBindings: Map<string, StagedBindingCandidate>;
  pendingTurns: PendingTurn[];
}

export interface AppOverlayOptions {
  now?: () => number;
  activeTtlMs?: number;
  maxActiveTtlMs?: number;
  idleGraceMs?: number;
  maxPendingTurns?: number;
  hasUndeliveredUserMessages?: (nativeId: string) => boolean;
  onError?: (stage: string, error: unknown) => void;
}

export function isNativeSessionRunning(
  session: Pick<StoredSession, 'nativeId' | 'nativeStatus' | 'notFullyIdle'>,
  writers: ReadonlySet<string>,
): boolean {
  if (!writers.has(session.nativeId)) return false;
  return session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' || session.notFullyIdle === true;
}

export function emptySnapshot(): TranscriptSnapshot {
  return {
    revision: 'empty',
    bytes: 0,
    messages: [],
    ranges: [],
    toolBodies: new Map(),
    images: new Map(),
  };
}

function trimBoundedSet<T>(set: Set<T>, maxSize: number) {
  if (set.size <= maxSize) return;
  for (const item of set) {
    set.delete(item);
    if (set.size <= maxSize) break;
  }
}

function trimBoundedMap<K, V>(map: Map<K, V>, maxSize: number) {
  if (map.size <= maxSize) return;
  for (const key of map.keys()) {
    map.delete(key);
    if (map.size <= maxSize) break;
  }
}

export function createAppOverlay(profile: string, options: AppOverlayOptions = {}) {
  const now = options.now ?? Date.now;
  const activeTtlMs = options.activeTtlMs ?? DEFAULT_ACTIVE_PENDING_TTL_MS;
  const maxActiveTtlMs = Math.max(
    activeTtlMs,
    options.maxActiveTtlMs ?? DEFAULT_MAX_ACTIVE_PENDING_TTL_MS,
  );
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_PENDING_GRACE_MS;
  const maxPendingTurns = options.maxPendingTurns ?? DEFAULT_MAX_PENDING_TURNS;
  const retentionPolicy: PendingRetentionPolicy = { activeTtlMs, maxActiveTtlMs, idleGraceMs };
  const checkUndelivered =
    options.hasUndeliveredUserMessages ??
    ((nativeId: string) =>
      hasNativeUndeliveredUserMessages(profile, nativeId, { onError: options.onError }));
  const overlays = new Map<string, SessionOverlay>();

  function makeUndeliveredResolver(nativeId: string, override?: boolean): () => boolean {
    let resolved: boolean | undefined = override;
    return () => {
      if (resolved === undefined) resolved = checkUndelivered(nativeId);
      return resolved;
    };
  }

  function recordExpiredPending(
    overlay: SessionOverlay,
    pending: PendingTurn,
    reason: PendingExpirationReason,
    updates: BindingResolutionUpdate[],
  ): void {
    if (!pending.requestId) return;
    overlay.ambiguousRequests.add(pending.requestId);
    trimBoundedSet(overlay.ambiguousRequests, MAX_TRACKED_RANGES);
    updates.push({
      requestId: pending.requestId,
      state: 'ambiguous',
      proofKind: 'none',
      ambiguityReason: reason,
    });
  }

  function getOverlay(nativeId: string): SessionOverlay {
    let overlay = overlays.get(nativeId);
    if (!overlay) {
      overlay = {
        submittedRequests: new Map(),
        settledInputs: new Set(),
        ambiguousRequests: new Set(),
        stagedBindings: new Map(),
        pendingTurns: [],
      };
      overlays.set(nativeId, overlay);
    }
    return overlay;
  }

  function hasRequestAlreadySettled(overlay: SessionOverlay, requestId: string): boolean {
    if (overlay.ambiguousRequests.has(requestId)) return true;
    for (const reqId of overlay.submittedRequests.values()) {
      if (reqId === requestId) return true;
    }
    return false;
  }

  function registerStagedBinding(nativeId: string, candidate: StagedBindingCandidate): void {
    const overlay = getOverlay(nativeId);
    if (hasRequestAlreadySettled(overlay, candidate.requestId)) return;
    overlay.stagedBindings.set(candidate.requestId, candidate);
    trimBoundedMap(overlay.stagedBindings, maxPendingTurns * 2);
  }

  function removeStagedBinding(nativeId: string, requestId: string): void {
    overlays.get(nativeId)?.stagedBindings.delete(requestId);
  }

  function enqueuePendingTurn(
    nativeId: string,
    input: EnqueuePendingTurnInput,
  ): PendingTurn | undefined {
    const overlay = getOverlay(nativeId);
    if (input.requestId) {
      overlay.stagedBindings.delete(input.requestId);
      const existing = overlay.pendingTurns.find((item) => item.requestId === input.requestId);
      if (existing) return existing;
      if (hasRequestAlreadySettled(overlay, input.requestId)) return undefined;
    }
    const pending: PendingTurn = {
      ...input,
      createdAtMs: now(),
    };
    overlay.pendingTurns.push(pending);
    if (overlay.pendingTurns.length > maxPendingTurns) {
      overlay.pendingTurns.splice(0, overlay.pendingTurns.length - maxPendingTurns);
    }
    return pending;
  }

  /**
   * Hydrate persisted per-session InputBindings and ImageAssets into memory so
   * point lookups across restarts or fresh instances restore `sourceMessageId`
   * and reconcile accepted/staged bindings without relying on RAM or `list()`.
   */
  async function hydrateOverlay(
    nativeId: string,
    hydrateOptions?: { hasUndeliveredUserMessages?: boolean },
  ): Promise<void> {
    const [records] = await Promise.all([
      loadSessionInputBindings(profile, nativeId),
      ensureImageAssetIndexLoaded(profile, nativeId),
    ]);
    if (!records.length) return;
    const overlay = getOverlay(nativeId);
    const currentNow = now();
    const resolveUndelivered = makeUndeliveredResolver(
      nativeId,
      hydrateOptions?.hasUndeliveredUserMessages,
    );
    for (const record of records) {
      if (record.state === 'bound' && record.nativeGroupId) {
        overlay.submittedRequests.set(record.nativeGroupId, record.requestId);
        overlay.settledInputs.add(record.nativeGroupId);
        overlay.stagedBindings.delete(record.requestId);
        overlay.pendingTurns = overlay.pendingTurns.filter(
          (item) => item.requestId !== record.requestId,
        );
        trimBoundedMap(overlay.submittedRequests, MAX_TRACKED_RANGES);
        trimBoundedSet(overlay.settledInputs, MAX_TRACKED_RANGES);
        continue;
      }
      if (record.state === 'ambiguous') {
        overlay.ambiguousRequests.add(record.requestId);
        overlay.stagedBindings.delete(record.requestId);
        overlay.pendingTurns = overlay.pendingTurns.filter(
          (item) => item.requestId !== record.requestId,
        );
        trimBoundedSet(overlay.ambiguousRequests, MAX_TRACKED_RANGES);
        continue;
      }
      const ageMs = currentNow - record.createdAtMs;
      if (ageMs >= maxActiveTtlMs) continue;
      if (ageMs >= activeTtlMs && !resolveUndelivered()) continue;
      if (hasRequestAlreadySettled(overlay, record.requestId)) continue;
      if (record.state === 'accepted') {
        overlay.stagedBindings.delete(record.requestId);
        const alreadyPending = overlay.pendingTurns.some(
          (item) => item.requestId === record.requestId,
        );
        if (!alreadyPending) {
          overlay.pendingTurns.push({
            baseTurnCount: record.baseTurnCount,
            ...(record.baseMessageCount !== undefined && {
              baseMessageCount: record.baseMessageCount,
            }),
            ...(record.baseAnchor && { baseAnchor: record.baseAnchor }),
            turnId: record.pendingTurnId,
            requestId: record.requestId,
            ...(record.nativeGroupId && { nativeGroupId: record.nativeGroupId }),
            text: record.pendingText ?? '',
            uploadedImages: uploadsFromBindingRecord(record),
            startedAt: record.startedAt,
            createdAtMs: record.createdAtMs,
          });
          if (overlay.pendingTurns.length > maxPendingTurns) {
            overlay.pendingTurns.splice(0, overlay.pendingTurns.length - maxPendingTurns);
          }
        }
        continue;
      }
      if (record.state === 'staged' || record.state === 'delivery_unknown') {
        if (!overlay.stagedBindings.has(record.requestId)) {
          overlay.stagedBindings.set(record.requestId, {
            requestId: record.requestId,
            state: record.state,
            baseTurnCount: record.baseTurnCount,
            ...(record.baseMessageCount !== undefined && {
              baseMessageCount: record.baseMessageCount,
            }),
            ...(record.baseAnchor && { baseAnchor: record.baseAnchor }),
            text: record.pendingText ?? '',
            uploadedImages: uploadsFromBindingRecord(record),
            ...(record.nativeGroupId && { nativeGroupId: record.nativeGroupId }),
          });
        }
      }
    }
  }

  function prunePendingTurns(
    nativeId: string,
    isRunning?: boolean,
    hasUndeliveredUserMessages?: boolean,
  ): PendingTurn[] {
    const overlay = overlays.get(nativeId);
    if (!overlay?.pendingTurns.length) return [];
    const currentNow = now();
    const resolveUndelivered = makeUndeliveredResolver(nativeId, hasUndeliveredUserMessages);
    const kept: PendingTurn[] = [];
    const expiredUpdates: BindingResolutionUpdate[] = [];
    for (const pending of overlay.pendingTurns) {
      const decision = evaluatePendingRetention(
        pending,
        currentNow,
        isRunning,
        retentionPolicy,
        resolveUndelivered,
        true,
      );
      if (!decision.keep) {
        recordExpiredPending(overlay, pending, decision.reason, expiredUpdates);
        continue;
      }
      kept.push(pending);
    }
    overlay.pendingTurns = kept;
    if (expiredUpdates.length) persistResolutions(nativeId, expiredUpdates);
    return kept;
  }

  function peekHasActivePendingTurn(
    nativeId: string,
    isRunning?: boolean,
    hasUndeliveredUserMessages?: boolean,
  ): boolean {
    const overlay = overlays.get(nativeId);
    if (!overlay?.pendingTurns.length) return false;
    const currentNow = now();
    const resolveUndelivered = makeUndeliveredResolver(nativeId, hasUndeliveredUserMessages);
    for (const pending of overlay.pendingTurns) {
      const decision = evaluatePendingRetention(
        pending,
        currentNow,
        isRunning,
        retentionPolicy,
        resolveUndelivered,
        false,
      );
      if (decision.keep) return true;
    }
    return false;
  }

  function hasPendingOverlayWork(nativeId: string): boolean {
    const overlay = overlays.get(nativeId);
    return Boolean(overlay && (overlay.pendingTurns.length > 0 || overlay.stagedBindings.size > 0));
  }

  function activityFor(
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ): Activity {
    const waits = normalizeWaiting(waiting);
    const isRunning = isNativeSessionRunning(session, writers);
    const pending = prunePendingTurns(session.nativeId, isRunning);
    if (pending.length) {
      return {
        state: 'running',
        since: pending[0].startedAt,
        ...(waits && { waiting: waits }),
      };
    }
    const mainRunning = session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING';
    if (writers.has(session.nativeId) && mainRunning) {
      return { state: 'running', ...(waits && { waiting: waits }) };
    }
    if (waits) return { state: 'idle', waiting: waits };
    if (writers.has(session.nativeId) && session.notFullyIdle === true) {
      return { state: 'running' };
    }
    return { state: 'idle' };
  }

  function persistResolutions(nativeId: string, updates: readonly BindingResolutionUpdate[]): void {
    if (!updates.length) return;
    void commitInputBindingResolutions(profile, nativeId, updates, now).catch((error: unknown) => {
      options.onError?.('input-binding-commit', error);
    });
  }

  function applyOverlay(
    nativeId: string,
    snapshot: TranscriptSnapshot,
    applyOptions?: { isRunning?: boolean; hasUndeliveredUserMessages?: boolean },
  ): TranscriptSnapshot {
    const overlay = overlays.get(nativeId);
    if (
      !overlay ||
      (!overlay.submittedRequests.size &&
        !overlay.pendingTurns.length &&
        !overlay.stagedBindings.size)
    ) {
      return snapshot;
    }
    const messages = [...snapshot.messages];
    const ranges = snapshot.ranges.map((r) => ({ ...r }));
    const toolBodies = new Map(snapshot.toolBodies);
    const images = new Map(snapshot.images);

    const groups = collectUserInputGroups(messages, ranges);
    const currentNow = now();
    const resolutionUpdates: BindingResolutionUpdate[] = [];
    const reconcilablePending: PendingTurn[] = [];
    for (const pending of overlay.pendingTurns) {
      const hardReason = hardExpirationBeforeReconcile(pending, currentNow, retentionPolicy);
      if (hardReason) {
        recordExpiredPending(overlay, pending, hardReason, resolutionUpdates);
        continue;
      }
      reconcilablePending.push(pending);
    }
    overlay.pendingTurns = reconcilablePending;
    const stagedList = [...overlay.stagedBindings.values()];

    if (reconcilablePending.length || stagedList.length) {
      const claimedInputs = new Set<string>([
        ...overlay.settledInputs,
        ...overlay.submittedRequests.keys(),
      ]);
      const reconciled = reconcileOverlayGroups({
        profile,
        nativeId,
        messages,
        ranges,
        groups,
        activePending: reconcilablePending,
        stagedBindings: stagedList,
        claimedInputs,
      });
      for (const bound of reconciled.boundGroups) {
        overlay.settledInputs.add(bound.group.key);
        trimBoundedSet(overlay.settledInputs, MAX_TRACKED_RANGES);
        if (bound.requestId) {
          overlay.submittedRequests.set(bound.group.key, bound.requestId);
          trimBoundedMap(overlay.submittedRequests, MAX_TRACKED_RANGES);
        }
      }
      for (const stagedReqId of reconciled.resolvedStagedRequestIds) {
        overlay.stagedBindings.delete(stagedReqId);
      }
      for (const ambReqId of reconciled.ambiguousRequestIds) {
        overlay.ambiguousRequests.add(ambReqId);
        trimBoundedSet(overlay.ambiguousRequests, MAX_TRACKED_RANGES);
      }
      overlay.pendingTurns = reconciled.remainingPending;
      resolutionUpdates.push(...reconciled.resolvedUpdates);
    }
    if (resolutionUpdates.length) persistResolutions(nativeId, resolutionUpdates);
    prunePendingTurns(nativeId, applyOptions?.isRunning, applyOptions?.hasUndeliveredUserMessages);

    if (overlay.submittedRequests.size) {
      for (const group of groups) {
        const reqId = overlay.submittedRequests.get(group.key);
        if (!reqId) continue;
        assignGroupSourceMessageId(messages, group, reqId);
      }
    }

    appendProvisionalPendingTurns(
      profile,
      nativeId,
      overlay.pendingTurns,
      messages,
      ranges,
      images,
    );

    return {
      ...snapshot,
      messages,
      ranges,
      toolBodies,
      images,
    };
  }

  async function snapshotFor(
    nativeId: string,
    applyOptions?: {
      isRunning?: boolean;
      bypassCache?: boolean;
      hasUndeliveredUserMessages?: boolean;
    },
  ): Promise<TranscriptSnapshot> {
    await hydrateOverlay(nativeId, {
      ...(applyOptions?.hasUndeliveredUserMessages !== undefined && {
        hasUndeliveredUserMessages: applyOptions.hasUndeliveredUserMessages,
      }),
    });
    const base =
      (await readTranscriptSnapshot(profile, nativeId, {
        ...(applyOptions?.bypassCache && { bypassCache: true }),
      })) ?? emptySnapshot();
    return applyOverlay(nativeId, base, applyOptions);
  }

  function hasActivePendingTurn(
    nativeId: string,
    isRunning?: boolean,
    hasUndeliveredUserMessages?: boolean,
  ): boolean {
    return prunePendingTurns(nativeId, isRunning, hasUndeliveredUserMessages).length > 0;
  }

  function earliestPendingAnchorTurnNumber(nativeId: string): number | undefined {
    const overlay = overlays.get(nativeId);
    if (!overlay) return undefined;
    return earliestAnchorTurnNumber(overlay.pendingTurns, overlay.stagedBindings.values());
  }

  function canOverlayOnTail(
    nativeId: string,
    hasEarlier: boolean,
    firstTailTurnId?: string,
  ): boolean {
    if (!hasEarlier) return true;
    const overlay = overlays.get(nativeId);
    if (!overlay) return true;
    return canOverlayOnTailForState(
      overlay.pendingTurns,
      overlay.stagedBindings,
      hasEarlier,
      firstTailTurnId,
    );
  }

  function findOverlayImage(nativeId: string, key: string): StoredImage | undefined {
    const overlay = overlays.get(nativeId);
    if (!overlay) return undefined;
    return findOverlayImageInState(
      profile,
      nativeId,
      key,
      overlay.pendingTurns,
      overlay.stagedBindings.values(),
    );
  }

  return {
    getOverlay,
    registerStagedBinding,
    removeStagedBinding,
    enqueuePendingTurn,
    hydrateOverlay,
    hasActivePendingTurn,
    peekHasActivePendingTurn,
    hasPendingOverlayWork,
    earliestPendingAnchorTurnNumber,
    canOverlayOnTail,
    findOverlayImage,
    applyOverlay,
    snapshotFor,
    activityFor,
    clear: () => overlays.clear(),
  };
}

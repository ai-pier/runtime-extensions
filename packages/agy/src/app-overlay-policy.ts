import type { Message } from '@ai-pier/core';
import type { SavedUpload } from './app-input.ts';
import { parseTurnNumber } from './app-turn-evidence.ts';
import {
  resolveUploadImageKey,
  type InputBindingRecord,
  type StagedBindingCandidate,
} from './input-binding/index.ts';
import type { StoredImage, TurnRange } from './store.ts';

export const DEFAULT_MAX_PENDING_TURNS = 32;
export const DEFAULT_ACTIVE_PENDING_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_ACTIVE_PENDING_TTL_MS = 60 * 60_000;
export const DEFAULT_IDLE_PENDING_GRACE_MS = 60_000;

export interface AnchorCarrier {
  baseAnchor?: {
    lastTurnNumber?: number;
  };
}

export interface PendingTimingState {
  createdAtMs: number;
  idleSinceMs?: number;
}

export interface PendingRetentionPolicy {
  activeTtlMs: number;
  maxActiveTtlMs: number;
  idleGraceMs: number;
}

export type PendingExpirationReason = 'active_ttl_expired' | 'idle_grace_expired';

export type PendingRetentionDecision =
  | { keep: true }
  | { keep: false; reason: PendingExpirationReason };

/**
 * Return the smallest numeric `baseAnchor.lastTurnNumber` across all unsettled
 * `pendingTurns` and `stagedBindings`, or `undefined` if none carry a numeric anchor.
 */
export function earliestAnchorTurnNumber(
  pendingTurns: readonly AnchorCarrier[],
  stagedBindings: Iterable<AnchorCarrier>,
): number | undefined {
  let minAnchorNum: number | undefined;
  for (const pending of pendingTurns) {
    const num = pending.baseAnchor?.lastTurnNumber;
    if (num !== undefined && (minAnchorNum === undefined || num < minAnchorNum)) {
      minAnchorNum = num;
    }
  }
  for (const staged of stagedBindings) {
    const num = staged.baseAnchor?.lastTurnNumber;
    if (num !== undefined && (minAnchorNum === undefined || num < minAnchorNum)) {
      minAnchorNum = num;
    }
  }
  return minAnchorNum;
}

/**
 * Decide whether a tail window starting at `firstTailTurnId` safely covers every
 * unsettled pending/staged item's baseline anchor so `applyOverlay` will not miss
 * already-flushed older turns and duplicate them as trailing `pending-*` entries.
 */
export function canOverlayOnTailForState(
  pendingTurns: readonly AnchorCarrier[],
  stagedBindings: ReadonlyMap<string, AnchorCarrier>,
  hasEarlier: boolean,
  firstTailTurnId?: string,
): boolean {
  if (!hasEarlier) return true;
  if (!pendingTurns.length && !stagedBindings.size) return true;
  let minAnchorNum: number | undefined;
  for (const pending of pendingTurns) {
    const num = pending.baseAnchor?.lastTurnNumber;
    if (num === undefined) return false;
    if (minAnchorNum === undefined || num < minAnchorNum) minAnchorNum = num;
  }
  for (const staged of stagedBindings.values()) {
    const num = staged.baseAnchor?.lastTurnNumber;
    if (num === undefined) return false;
    if (minAnchorNum === undefined || num < minAnchorNum) minAnchorNum = num;
  }
  const firstTailNum = firstTailTurnId ? parseTurnNumber(firstTailTurnId) : undefined;
  return minAnchorNum !== undefined && firstTailNum !== undefined && firstTailNum <= minAnchorNum;
}

/**
 * Check whether a pending turn has crossed a hard pre-reconcile boundary (the 60-minute
 * safety ceiling or an already-elapsed idle grace period) and must not be matched against
 * unrelated later turns on disk.
 */
export function hardExpirationBeforeReconcile(
  pending: PendingTimingState,
  currentNow: number,
  policy: PendingRetentionPolicy,
): PendingExpirationReason | undefined {
  if (currentNow - pending.createdAtMs >= policy.maxActiveTtlMs) {
    return 'active_ttl_expired';
  }
  if (pending.idleSinceMs !== undefined && currentNow - pending.idleSinceMs >= policy.idleGraceMs) {
    return 'idle_grace_expired';
  }
  return undefined;
}

/**
 * Evaluate whether an unmatched pending turn should be retained or expired.
 *
 * - Always expires once `maxActiveTtlMs` (default 60m) is reached.
 * - Between `activeTtlMs` (default 10m) and `maxActiveTtlMs`, defers `active_ttl_expired`
 *   only while the native undelivered user inbox still holds queued user input.
 * - Once the session transitions to `idle` (`isRunning === false`), expires after `idleGraceMs`.
 */
export function evaluatePendingRetention(
  pending: PendingTimingState,
  currentNow: number,
  isRunning: boolean | undefined,
  policy: PendingRetentionPolicy,
  resolveUndelivered: () => boolean,
  mutateIdleSince: boolean,
): PendingRetentionDecision {
  const ageMs = currentNow - pending.createdAtMs;
  if (ageMs >= policy.maxActiveTtlMs) {
    return { keep: false, reason: 'active_ttl_expired' };
  }
  if (ageMs >= policy.activeTtlMs && !resolveUndelivered()) {
    return { keep: false, reason: 'active_ttl_expired' };
  }
  if (isRunning === true) {
    if (mutateIdleSince) pending.idleSinceMs = undefined;
    return { keep: true };
  }
  if (isRunning === false) {
    const idleSince = pending.idleSinceMs ?? currentNow;
    if (mutateIdleSince && pending.idleSinceMs === undefined) {
      pending.idleSinceMs = currentNow;
    }
    if (currentNow - idleSince >= policy.idleGraceMs) {
      return { keep: false, reason: 'idle_grace_expired' };
    }
    return { keep: true };
  }
  if (pending.idleSinceMs !== undefined && currentNow - pending.idleSinceMs >= policy.idleGraceMs) {
    return { keep: false, reason: 'idle_grace_expired' };
  }
  return { keep: true };
}

export function uploadsFromBindingRecord(record: InputBindingRecord): SavedUpload[] {
  return record.attachments.map((att) => ({
    path: att.path,
    name: att.name,
    mediaType: att.mediaType,
    assetId: att.assetId,
    ordinal: att.ordinal,
    ...(att.uploadId && { uploadId: att.uploadId }),
    ...(att.size !== undefined && { size: att.size }),
    ...(att.sha256 && { sha256: att.sha256 }),
  }));
}

export interface ProvisionalPendingLike {
  turnId: string;
  requestId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
}

export function appendProvisionalPendingTurns(
  profile: string,
  nativeId: string,
  pendingTurns: readonly ProvisionalPendingLike[],
  messages: Message[],
  ranges: TurnRange[],
  images: Map<string, StoredImage>,
): void {
  for (const pending of pendingTurns) {
    const start = messages.length;
    const sourceMessageId = pending.requestId ?? `${pending.turnId}-user`;
    if (pending.text.trim() || !pending.uploadedImages.length) {
      messages.push({
        id: `${pending.turnId}/user`,
        turnId: pending.turnId,
        sourceMessageId,
        nativeType: 'userMessage',
        role: 'user',
        text: pending.text,
        at: pending.startedAt,
        provisional: true,
      });
    }
    pending.uploadedImages.forEach((img, imgIndex) => {
      const key = resolveUploadImageKey(profile, nativeId, img);
      images.set(key, {
        key,
        name: img.name,
        mediaType: img.mediaType,
        path: img.path,
      });
      messages.push({
        id: `${pending.turnId}/image-${imgIndex}`,
        turnId: pending.turnId,
        sourceMessageId,
        nativeType: 'userImage',
        role: 'user',
        text: img.name,
        at: pending.startedAt,
        provisional: true,
        presentation: {
          kind: 'attachment',
          mediaType: img.mediaType,
          name: img.name,
          imageKey: key,
          imageSource: 'input',
        },
      });
    });
    const prevRev = ranges.length ? ranges[ranges.length - 1].revision : '';
    ranges.push({
      id: pending.turnId,
      start,
      end: messages.length,
      status: 'running',
      startedAt: pending.startedAt,
      revision: `pending:${pending.turnId}:${messages.length}`,
      previousRevision: prevRev,
    });
  }
}

export function trimBoundedSet<T>(set: Set<T>, maxSize: number): void {
  if (set.size <= maxSize) return;
  for (const item of set) {
    set.delete(item);
    if (set.size <= maxSize) break;
  }
}

export function trimBoundedMap<K, V>(map: Map<K, V>, maxSize: number): void {
  if (map.size <= maxSize) return;
  for (const key of map.keys()) {
    map.delete(key);
    if (map.size <= maxSize) break;
  }
}

export function findOverlayImageInState(
  profile: string,
  nativeId: string,
  key: string,
  pendingTurns: readonly Pick<ProvisionalPendingLike, 'uploadedImages'>[],
  stagedBindings: Iterable<Pick<StagedBindingCandidate, 'uploadedImages'>>,
): StoredImage | undefined {
  for (const pending of pendingTurns) {
    for (const img of pending.uploadedImages) {
      if (resolveUploadImageKey(profile, nativeId, img) === key) {
        return { key, name: img.name, mediaType: img.mediaType, path: img.path };
      }
    }
  }
  for (const staged of stagedBindings) {
    for (const img of staged.uploadedImages) {
      if (resolveUploadImageKey(profile, nativeId, img) === key) {
        return { key, name: img.name, mediaType: img.mediaType, path: img.path };
      }
    }
  }
  return undefined;
}

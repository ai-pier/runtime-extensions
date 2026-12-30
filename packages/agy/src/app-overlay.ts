import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  normalizeWaiting,
  type Activity,
  type ActivityWaitItem,
  type Message,
} from '@ai-pier/core';
import {
  readTranscriptSnapshot,
  type StoredSession,
  type TranscriptSnapshot,
  type TurnRange,
} from './store.ts';
import { parseTurnNumber } from './app-turn-evidence.ts';
import type { SavedUpload } from './app-input.ts';

export const DEFAULT_MAX_PENDING_TURNS = 32;
export const DEFAULT_ACTIVE_PENDING_TTL_MS = 10 * 60_000;
export const DEFAULT_IDLE_PENDING_GRACE_MS = 60_000;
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
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
}

export interface SessionOverlay {
  submittedRequests: Map<string, string>;
  settledInputs: Set<string>;
  pendingTurns: PendingTurn[];
}

export interface AppOverlayOptions {
  now?: () => number;
  activeTtlMs?: number;
  idleGraceMs?: number;
  maxPendingTurns?: number;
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

function normalizePendingText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function isUserAttachment(message: Message): boolean {
  return message.nativeType === 'userImage' || message.presentation?.kind === 'attachment';
}

interface UserInputGroup {
  key: string;
  rangeIndex: number;
  start: number;
  end: number;
  isFirstInRange: boolean;
}

function collectUserInputGroups(
  messages: readonly Message[],
  ranges: readonly TurnRange[],
): UserInputGroup[] {
  const groups: UserInputGroup[] = [];
  for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
    const range = ranges[rangeIndex];
    let idx = range.start;
    let seenInRange = false;
    while (idx < range.end) {
      const first = messages[idx];
      if (!first || first.role !== 'user' || first.provisional) {
        idx++;
        continue;
      }
      const originalSourceId = first.sourceMessageId;
      const firstIsAttachment = isUserAttachment(first);
      let end = idx + 1;
      while (end < range.end) {
        const next = messages[end];
        if (!next || next.role !== 'user' || next.provisional) break;
        if (originalSourceId) {
          if (next.sourceMessageId !== originalSourceId) break;
        } else if (firstIsAttachment || !isUserAttachment(next) || next.sourceMessageId) {
          // Without a shared sourceMessageId, only attach trailing images to a preceding
          // text prompt; adjacent image-only messages remain independent groups.
          break;
        }
        end++;
      }
      groups.push({
        key: first.id || `${range.id}:${idx}`,
        rangeIndex,
        start: idx,
        end,
        isFirstInRange: !seenInRange,
      });
      seenInRange = true;
      idx = end;
    }
  }
  return groups;
}

export function capturePendingTurnAnchor(
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
): PendingTurnAnchor | undefined {
  const lastRange = snapshot.ranges.at(-1);
  if (!lastRange) return undefined;
  const groups = collectUserInputGroups(snapshot.messages, snapshot.ranges);
  const lastGroupKey = groups.at(-1)?.key;
  const lastTurnNumber = parseTurnNumber(lastRange.id);
  return {
    lastTurnId: lastRange.id,
    ...(lastGroupKey !== undefined && { lastGroupKey }),
    ...(lastTurnNumber !== undefined && { lastTurnNumber }),
  };
}

function isEligibleGroupForPending(
  group: UserInputGroup,
  groupIndex: number,
  groups: readonly UserInputGroup[],
  ranges: readonly TurnRange[],
  pending: PendingTurn,
): boolean {
  if (pending.baseAnchor) {
    const anchor = pending.baseAnchor;
    const anchorRangeIdx = ranges.findIndex((range) => range.id === anchor.lastTurnId);
    if (anchorRangeIdx >= 0) {
      if (group.rangeIndex > anchorRangeIdx) return true;
      if (group.rangeIndex < anchorRangeIdx) return false;
      if (anchor.lastGroupKey !== undefined) {
        const anchorGroupIdx = groups.findIndex((item) => item.key === anchor.lastGroupKey);
        if (anchorGroupIdx >= 0) return groupIndex > anchorGroupIdx;
      }
      return !group.isFirstInRange;
    }
    const range = ranges[group.rangeIndex];
    const turnNumber = range ? parseTurnNumber(range.id) : undefined;
    if (turnNumber !== undefined && anchor.lastTurnNumber !== undefined) {
      return turnNumber > anchor.lastTurnNumber;
    }
    return false;
  }
  const minRangeIdx = Math.max(0, pending.baseTurnCount);
  if (group.rangeIndex >= minRangeIdx) return true;
  if (pending.baseTurnCount > 0 && group.rangeIndex === pending.baseTurnCount - 1) {
    if (pending.baseMessageCount !== undefined) {
      return group.start >= pending.baseMessageCount;
    }
    return !group.isFirstInRange;
  }
  return false;
}

function assignGroupSourceMessageId(
  messages: Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  sourceMessageId: string,
): void {
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (!msg || msg.role !== 'user') continue;
    messages[idx] = { ...msg, sourceMessageId };
  }
}

function groupMatchesUploadedImages(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  uploadedImages: readonly SavedUpload[],
): boolean {
  const diskImageNames = new Set<string>();
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'user' || msg.provisional || !isUserAttachment(msg)) continue;
    const candidate =
      msg.presentation?.kind === 'attachment' && msg.presentation.name
        ? msg.presentation.name
        : msg.text.trim();
    const name = candidate ? basename(candidate) : '';
    if (name) diskImageNames.add(name);
  }
  const expectedNames = uploadedImages.map((img) => basename(img.path || img.name)).filter(Boolean);
  if (expectedNames.length > 0) {
    return expectedNames.every((name) => diskImageNames.has(name));
  }
  return diskImageNames.size > 0;
}

function groupMatchesPendingTurn(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  pending: PendingTurn,
): boolean {
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'user' || msg.provisional) continue;
    if (pending.requestId && msg.sourceMessageId === pending.requestId) return true;
  }

  const expectedText = normalizePendingText(pending.text);
  if (expectedText) {
    let textMatched = false;
    for (let idx = group.start; idx < group.end; idx++) {
      const msg = messages[idx];
      if (msg.role !== 'user' || msg.provisional || isUserAttachment(msg)) continue;
      if (normalizePendingText(msg.text) === expectedText) {
        textMatched = true;
        break;
      }
    }
    if (!textMatched) return false;
    if (pending.uploadedImages.length > 0) {
      return groupMatchesUploadedImages(messages, group, pending.uploadedImages);
    }
    return true;
  }

  if (pending.uploadedImages.length > 0) {
    return groupMatchesUploadedImages(messages, group, pending.uploadedImages);
  }

  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (msg.role === 'user' && !msg.provisional && normalizePendingText(msg.text) === '') {
      return true;
    }
  }
  return false;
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
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_PENDING_GRACE_MS;
  const maxPendingTurns = options.maxPendingTurns ?? DEFAULT_MAX_PENDING_TURNS;
  const overlays = new Map<string, SessionOverlay>();

  function getOverlay(nativeId: string): SessionOverlay {
    let overlay = overlays.get(nativeId);
    if (!overlay) {
      overlay = {
        submittedRequests: new Map(),
        settledInputs: new Set(),
        pendingTurns: [],
      };
      overlays.set(nativeId, overlay);
    }
    return overlay;
  }

  function enqueuePendingTurn(
    nativeId: string,
    input: EnqueuePendingTurnInput,
  ): PendingTurn | undefined {
    const overlay = getOverlay(nativeId);
    if (input.requestId) {
      const existing = overlay.pendingTurns.find((item) => item.requestId === input.requestId);
      if (existing) return existing;
      for (const reqId of overlay.submittedRequests.values()) {
        if (reqId === input.requestId) return undefined;
      }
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

  function prunePendingTurns(nativeId: string, isRunning?: boolean): PendingTurn[] {
    const overlay = overlays.get(nativeId);
    if (!overlay?.pendingTurns.length) return [];
    const currentNow = now();
    const kept: PendingTurn[] = [];
    for (const pending of overlay.pendingTurns) {
      if (currentNow - pending.createdAtMs >= activeTtlMs) continue;
      if (isRunning === true) {
        pending.idleSinceMs = undefined;
        kept.push(pending);
        continue;
      }
      if (isRunning === false) {
        if (pending.idleSinceMs === undefined) pending.idleSinceMs = currentNow;
        if (currentNow - pending.idleSinceMs >= idleGraceMs) continue;
        kept.push(pending);
        continue;
      }
      if (pending.idleSinceMs !== undefined && currentNow - pending.idleSinceMs >= idleGraceMs) {
        continue;
      }
      kept.push(pending);
    }
    overlay.pendingTurns = kept;
    return kept;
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
    // Only the main conversation RUNNING row locks the turn. A RUNNING flag
    // that only reflects children stays idle once concrete child waits exist.
    const mainRunning = session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING';
    if (writers.has(session.nativeId) && mainRunning) {
      return { state: 'running', ...(waits && { waiting: waits }) };
    }
    if (waits) return { state: 'idle', waiting: waits };
    // Without concrete child/task facts the flag stays ambiguous (an external
    // writer may still be between intermediate replies); keep the running
    // projection so the last turn aligns while the writer is alive.
    if (writers.has(session.nativeId) && session.notFullyIdle === true) {
      return { state: 'running' };
    }
    return { state: 'idle' };
  }

  function applyOverlay(
    nativeId: string,
    snapshot: TranscriptSnapshot,
    applyOptions?: { isRunning?: boolean },
  ): TranscriptSnapshot {
    const overlay = overlays.get(nativeId);
    if (!overlay || (!overlay.submittedRequests.size && !overlay.pendingTurns.length)) {
      return snapshot;
    }
    const messages = [...snapshot.messages];
    const ranges = snapshot.ranges.map((r) => ({ ...r }));
    const toolBodies = new Map(snapshot.toolBodies);
    const images = new Map(snapshot.images);

    const groups = collectUserInputGroups(messages, ranges);
    const activePending = prunePendingTurns(nativeId, applyOptions?.isRunning);
    if (activePending.length) {
      const claimedInputs = new Set<string>([
        ...overlay.settledInputs,
        ...overlay.submittedRequests.keys(),
      ]);
      const remaining: PendingTurn[] = [];
      for (const pending of activePending) {
        let matched: UserInputGroup | undefined;
        for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
          const group = groups[groupIndex];
          if (claimedInputs.has(group.key)) continue;
          if (!isEligibleGroupForPending(group, groupIndex, groups, ranges, pending)) continue;
          if (groupMatchesPendingTurn(messages, group, pending)) {
            matched = group;
            break;
          }
        }
        if (matched) {
          claimedInputs.add(matched.key);
          overlay.settledInputs.add(matched.key);
          trimBoundedSet(overlay.settledInputs, MAX_TRACKED_RANGES);
          if (pending.requestId) {
            overlay.submittedRequests.set(matched.key, pending.requestId);
            trimBoundedMap(overlay.submittedRequests, MAX_TRACKED_RANGES);
          }
        } else {
          remaining.push(pending);
        }
      }
      overlay.pendingTurns = remaining;
    }

    if (overlay.submittedRequests.size) {
      for (const group of groups) {
        const reqId = overlay.submittedRequests.get(group.key);
        if (!reqId) continue;
        assignGroupSourceMessageId(messages, group, reqId);
      }
    }

    for (const pending of overlay.pendingTurns) {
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
        const key = createHash('sha256')
          .update(JSON.stringify([nativeId, pending.turnId, 'input', img.path]))
          .digest('hex');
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
    applyOptions?: { isRunning?: boolean; bypassCache?: boolean },
  ): Promise<TranscriptSnapshot> {
    const base =
      (await readTranscriptSnapshot(profile, nativeId, {
        ...(applyOptions?.bypassCache && { bypassCache: true }),
      })) ?? emptySnapshot();
    return applyOverlay(nativeId, base, applyOptions);
  }

  function hasActivePendingTurn(nativeId: string, isRunning?: boolean): boolean {
    return prunePendingTurns(nativeId, isRunning).length > 0;
  }

  return {
    getOverlay,
    enqueuePendingTurn,
    hasActivePendingTurn,
    applyOverlay,
    snapshotFor,
    activityFor,
    clear: () => overlays.clear(),
  };
}

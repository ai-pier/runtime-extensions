import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  normalizeWaiting,
  type Activity,
  type ActivityWaitItem,
  type Message,
} from '@ai-pier/core';
import {
  assignTurnInputSourceMessageId,
  readTranscriptSnapshot,
  type StoredSession,
  type TranscriptSnapshot,
  type TurnRange,
} from './store.ts';
import type { SavedUpload } from './app-input.ts';

export const DEFAULT_MAX_PENDING_TURNS = 32;
export const DEFAULT_ACTIVE_PENDING_TTL_MS = 10 * 60_000;
export const DEFAULT_IDLE_PENDING_GRACE_MS = 60_000;
const MAX_TRACKED_RANGES = 512;

export interface PendingTurn {
  baseTurnCount: number;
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
  turnId: string;
  requestId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
}

export interface SessionOverlay {
  submittedRequests: Map<number, string>;
  settledRanges: Set<number>;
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

function rangeMatchesPendingTurn(
  messages: readonly Message[],
  range: TurnRange,
  pending: PendingTurn,
): boolean {
  for (let idx = range.start; idx < range.end; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'user' || msg.provisional) continue;
    if (pending.requestId && msg.sourceMessageId === pending.requestId) return true;
  }

  const expectedText = normalizePendingText(pending.text);
  if (expectedText) {
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role !== 'user' || msg.provisional || isUserAttachment(msg)) continue;
      if (normalizePendingText(msg.text) === expectedText) return true;
    }
    return false;
  }

  if (pending.uploadedImages.length > 0) {
    const diskImageNames = new Set<string>();
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role !== 'user' || msg.provisional || !isUserAttachment(msg)) continue;
      const candidate =
        msg.presentation?.kind === 'attachment' && msg.presentation.name
          ? msg.presentation.name
          : msg.text.trim();
      const name = candidate ? basename(candidate) : '';
      if (name) diskImageNames.add(name);
    }
    const expectedNames = pending.uploadedImages
      .map((img) => basename(img.path || img.name))
      .filter(Boolean);
    if (expectedNames.length > 0) {
      return expectedNames.every((name) => diskImageNames.has(name));
    }
    return diskImageNames.size > 0;
  }

  for (let idx = range.start; idx < range.end; idx++) {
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
        settledRanges: new Set(),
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

    const activePending = prunePendingTurns(nativeId, applyOptions?.isRunning);
    if (activePending.length) {
      const claimedRanges = new Set<number>([
        ...overlay.settledRanges,
        ...overlay.submittedRequests.keys(),
      ]);
      const remaining: PendingTurn[] = [];
      for (const pending of activePending) {
        let matchedIdx = -1;
        const startIdx = Math.max(0, pending.baseTurnCount);
        for (let idx = startIdx; idx < ranges.length; idx++) {
          if (claimedRanges.has(idx)) continue;
          if (rangeMatchesPendingTurn(messages, ranges[idx], pending)) {
            matchedIdx = idx;
            break;
          }
        }
        if (matchedIdx >= 0) {
          claimedRanges.add(matchedIdx);
          overlay.settledRanges.add(matchedIdx);
          trimBoundedSet(overlay.settledRanges, MAX_TRACKED_RANGES);
          if (pending.requestId) {
            overlay.submittedRequests.set(matchedIdx, pending.requestId);
            trimBoundedMap(overlay.submittedRequests, MAX_TRACKED_RANGES);
          }
        } else {
          remaining.push(pending);
        }
      }
      overlay.pendingTurns = remaining;
    }

    if (overlay.submittedRequests.size) {
      for (const [turnIdx, reqId] of overlay.submittedRequests) {
        const range = ranges[turnIdx];
        if (!range) continue;
        assignTurnInputSourceMessageId(messages, range, reqId);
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
    applyOptions?: { isRunning?: boolean },
  ): Promise<TranscriptSnapshot> {
    const base = (await readTranscriptSnapshot(profile, nativeId)) ?? emptySnapshot();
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

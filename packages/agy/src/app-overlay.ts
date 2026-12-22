import { createHash } from 'node:crypto';
import { normalizeWaiting, type Activity, type ActivityWaitItem } from '@ai-pier/core';
import {
  assignTurnInputSourceMessageId,
  readTranscriptSnapshot,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';

import type { SavedUpload } from './app-input.ts';
interface PendingTurn {
  baseTurnCount: number;
  turnId: string;
  requestId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
  expiresAt: number;
}

interface SessionOverlay {
  submittedRequests: Map<number, string>;
  pendingTurn?: PendingTurn;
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

export function createAppOverlay(profile: string) {
  const overlays = new Map<string, SessionOverlay>();
  function getOverlay(nativeId: string): SessionOverlay {
    let overlay = overlays.get(nativeId);
    if (!overlay) {
      overlay = { submittedRequests: new Map() };
      overlays.set(nativeId, overlay);
    }
    return overlay;
  }

  function activePendingTurn(nativeId: string): PendingTurn | undefined {
    const overlay = overlays.get(nativeId);
    const pending = overlay?.pendingTurn;
    if (!pending) return undefined;
    if (Date.now() >= pending.expiresAt) {
      overlay.pendingTurn = undefined;
      return undefined;
    }
    return pending;
  }

  function activityFor(
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ): Activity {
    const waits = normalizeWaiting(waiting);
    const pending = activePendingTurn(session.nativeId);
    if (pending) {
      return {
        state: 'running',
        since: pending.startedAt,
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

  function applyOverlay(nativeId: string, snapshot: TranscriptSnapshot): TranscriptSnapshot {
    const overlay = overlays.get(nativeId);
    if (!overlay || (!overlay.submittedRequests.size && !overlay.pendingTurn)) {
      return snapshot;
    }
    const messages = [...snapshot.messages];
    const ranges = snapshot.ranges.map((r) => ({ ...r }));
    const toolBodies = new Map(snapshot.toolBodies);
    const images = new Map(snapshot.images);

    const pending = activePendingTurn(nativeId);
    if (pending) {
      if (ranges.length > pending.baseTurnCount) {
        overlay.pendingTurn = undefined;
      } else {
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

    if (overlay.submittedRequests.size) {
      for (const [turnIdx, reqId] of overlay.submittedRequests) {
        const range = ranges[turnIdx];
        if (!range) continue;
        assignTurnInputSourceMessageId(messages, range, reqId);
      }
    }

    return {
      ...snapshot,
      messages,
      ranges,
      toolBodies,
      images,
    };
  }

  async function snapshotFor(nativeId: string): Promise<TranscriptSnapshot> {
    const base = (await readTranscriptSnapshot(profile, nativeId)) ?? emptySnapshot();
    return applyOverlay(nativeId, base);
  }

  function hasActivePendingTurn(nativeId: string): boolean {
    return activePendingTurn(nativeId) !== undefined;
  }

  return {
    getOverlay,
    hasActivePendingTurn,
    snapshotFor,
    activityFor,
    clear: () => overlays.clear(),
  };
}

import { createHash } from 'node:crypto';
import { type Message } from '@ai-pier/core';
import { runningRange, unpersistedPlans } from './progress.ts';
import {
  assignTurnInputSourceMessageId,
  buildSnapshotFromAcpUpdates,
  readTranscriptSnapshot,
  type TranscriptSnapshot,
} from './store.ts';

import {
  type ActiveTurn,
  type ManagedSession,
  type SubmittedTurn,
  diagnostics,
} from './session.ts';
import { computeCliLiveImageKey } from './input-binding/image-keys.ts';
export function textDigest(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

export function closeActiveStream(turn: ActiveTurn) {
  if (!turn.onStream || !turn.activeStream) return;
  const { messageId, sourceMessageId } = turn.activeStream;
  turn.activeStream = undefined;
  turn.closedStreams.add(messageId);
  turn.liveSegmentIndex++;
  const seg = turn.streamedById.get(messageId);
  if (seg) {
    const trimmed = seg.text.trim();
    seg.textHash = trimmed ? textDigest(trimmed) : '';
    seg.text = '';
  }
  try {
    turn.onStream({ type: 'complete', messageId, sourceMessageId });
  } catch {
    // Ignore stream consumer errors.
  }
}

function isSystemWakeupRange(
  messages: readonly Message[],
  range: TranscriptSnapshot['ranges'][number],
): boolean {
  return messages[range.start]?.nativeType === 'systemWakeup';
}

function rangeMatchesSubmittedUser(
  messages: readonly Message[],
  range: TranscriptSnapshot['ranges'][number],
  turn: SubmittedTurn,
): boolean {
  if (turn.userTextHash) {
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role === 'user') {
        const trimmed = msg.text.trim();
        if (trimmed && textDigest(trimmed) === turn.userTextHash) return true;
      }
    }
    return false;
  }
  if (turn.hasUserImages) {
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role === 'user' && msg.nativeType === 'userImage') return true;
    }
    return false;
  }
  return true;
}

export function reconcileSubmittedTurns(
  entry: ManagedSession,
  messages: Message[],
  ranges: TranscriptSnapshot['ranges'],
  mutateMessages: boolean,
  isFullReplay: boolean,
): number | undefined {
  if (!entry.submittedTurns.size || !ranges.length) return undefined;
  const ordered = [...entry.submittedTurns.values()].sort(
    (a, b) => a.baseTurnCount - b.baseTurnCount,
  );
  const resolved = new Map<SubmittedTurn, number>();
  const claimed = new Set<number>();
  const unanchored: SubmittedTurn[] = [];

  for (const turn of ordered) {
    const useExactIndex = turn.localBaseAnchored && !(isFullReplay && entry.forked);
    if (useExactIndex) {
      if (turn.baseTurnCount < ranges.length) {
        resolved.set(turn, turn.baseTurnCount);
        claimed.add(turn.baseTurnCount);
      }
    } else {
      unanchored.push(turn);
    }
  }

  let tailCursor = ranges.length - 1;
  for (let i = unanchored.length - 1; i >= 0; i--) {
    const turn = unanchored[i];
    let matchedRangeIdx = -1;
    const preferredMaxIdx = tailCursor - turn.steers.length;
    for (let idx = preferredMaxIdx; idx >= 0; idx--) {
      if (claimed.has(idx)) continue;
      if (rangeMatchesSubmittedUser(messages, ranges[idx], turn)) {
        matchedRangeIdx = idx;
        break;
      }
    }
    if (matchedRangeIdx < 0 && turn.steers.length > 0) {
      const fallbackMinIdx = Math.max(0, preferredMaxIdx + 1);
      for (let idx = tailCursor; idx >= fallbackMinIdx; idx--) {
        if (claimed.has(idx)) continue;
        if (rangeMatchesSubmittedUser(messages, ranges[idx], turn)) {
          matchedRangeIdx = idx;
          break;
        }
      }
    }
    if (matchedRangeIdx >= 0) {
      resolved.set(turn, matchedRangeIdx);
      claimed.add(matchedRangeIdx);
      tailCursor = matchedRangeIdx - 1;
    }
  }

  const aligned = [...resolved.entries()].sort((a, b) => a[1] - b[1]);
  const active = entry.activeTurn;
  let activeRangeIdx: number | undefined;

  for (let i = 0; i < aligned.length; i++) {
    const [turn, startTurnIdx] = aligned[i];
    if (active?.submittedTurn === turn) activeRangeIdx = startTurnIdx;
    const startRange = ranges[startTurnIdx];
    if (!startRange) continue;
    if (mutateMessages && turn.requestId) {
      assignTurnInputSourceMessageId(messages, startRange, turn.requestId);
    }

    const nextTurnIdx = aligned[i + 1]?.[1];
    const maxEndTurnIdx = Math.min(
      ranges.length - 1,
      startTurnIdx + turn.steers.length,
      nextTurnIdx !== undefined ? nextTurnIdx - 1 : ranges.length - 1,
    );
    if (maxEndTurnIdx < startTurnIdx) continue;
    if (mutateMessages && turn.steers.length) {
      const { finalIdx } = persistedBoundary(messages, ranges, turn, startTurnIdx, maxEndTurnIdx);
      for (let idx = startTurnIdx + 1; idx <= finalIdx; idx++) {
        const { requestId } = turn.steers[idx - startTurnIdx - 1];
        if (requestId) assignTurnInputSourceMessageId(messages, ranges[idx], requestId);
      }
    }
    if (!turn.segments.length) continue;
    let segmentEndTurnIdx = maxEndTurnIdx;
    const upperTurnIdx = nextTurnIdx !== undefined ? nextTurnIdx - 1 : ranges.length - 1;
    while (
      segmentEndTurnIdx + 1 <= upperTurnIdx &&
      isSystemWakeupRange(messages, ranges[segmentEndTurnIdx + 1])
    ) {
      segmentEndTurnIdx++;
    }
    const endMsgIdx = ranges[segmentEndTurnIdx].end;

    let diskCursor = startRange.start;
    for (const seg of turn.segments) {
      const expectedHash = seg.textHash;
      const expectedText = expectedHash === undefined ? seg.text.trim() : '';
      if (expectedHash === '' || (expectedHash === undefined && !expectedText)) continue;

      let matchedIdx = -1;
      for (let idx = diskCursor; idx < endMsgIdx; idx++) {
        const msg = messages[idx];
        if (msg.role !== 'assistant' || msg.nativeType !== 'agentMessage') continue;
        const diskText = msg.text.trim();
        const matches =
          expectedHash !== undefined
            ? diskText.length > 0 && textDigest(diskText) === expectedHash
            : diskText === expectedText;
        if (matches) {
          matchedIdx = idx;
          break;
        }
      }
      if (matchedIdx < 0) continue;
      if (mutateMessages) {
        messages[matchedIdx] = {
          ...messages[matchedIdx],
          sourceMessageId: seg.sourceMessageId,
        };
      }
      if (
        active &&
        active.submittedTurn === turn &&
        active.activeStream?.messageId === seg.messageId
      ) {
        closeActiveStream(active);
      }
      diskCursor = matchedIdx + 1;
    }
  }
  return activeRangeIdx;
}

function rangeMatchesUserInput(
  messages: readonly Message[],
  range: TranscriptSnapshot['ranges'][number],
  text: string,
  hasImages: boolean,
): boolean {
  const trimmed = text.trim();
  if (trimmed) {
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role === 'user' && msg.nativeType === 'userMessage' && msg.text.trim() === trimmed) {
        return true;
      }
    }
    return false;
  }
  if (hasImages) {
    for (let idx = range.start; idx < range.end; idx++) {
      const msg = messages[idx];
      if (msg.role === 'user' && msg.nativeType === 'userImage') return true;
    }
    return false;
  }
  return true;
}

/** A single prompt can span several native inputs. Terminal events and live
 * progress must advance at the very same persisted input boundary. */
function persistedBoundary(
  messages: readonly Message[],
  ranges: TranscriptSnapshot['ranges'],
  turn: Pick<ActiveTurn, 'steers'>,
  startIdx: number,
  maxEndTurnIdx = ranges.length - 1,
) {
  let finalIdx = startIdx;
  let updateOffset = 0;
  for (let s = 0; s < turn.steers.length; s++) {
    const candidateIdx = startIdx + 1 + s;
    if (candidateIdx > maxEndTurnIdx) break;
    const candidate = ranges[candidateIdx];
    if (!candidate) break;
    const steer = turn.steers[s];
    if (!rangeMatchesUserInput(messages, candidate, steer.text, steer.hasImages)) break;
    finalIdx = candidateIdx;
    updateOffset = steer.updateOffset;
  }

  return { finalIdx, updateOffset };
}

export async function resolvePersistedTurnSpan(
  profile: string,
  entry: ManagedSession,
  turn: ActiveTurn,
  cleanUnmatched = false,
): Promise<{ initialTurnId: string; terminalTurnId: string; rangeIds: string[] } | undefined> {
  try {
    const snapshot = await readTranscriptSnapshot(profile, entry.nativeId);
    if (!snapshot?.ranges.length) return undefined;
    const { messages, ranges } = snapshot;

    let startIdx = -1;
    if (turn.localBaseAnchored) {
      const range = ranges[turn.baseTurnCount];
      if (
        range &&
        rangeMatchesUserInput(messages, range, turn.userText, turn.userImages.length > 0)
      ) {
        startIdx = turn.baseTurnCount;
      } else if (
        cleanUnmatched &&
        range &&
        turn.submittedTurn &&
        entry.submittedTurns.get(turn.baseTurnCount) === turn.submittedTurn
      ) {
        entry.submittedTurns.delete(turn.baseTurnCount);
      }
    } else {
      const preferredMax = Math.min(ranges.length - 1, ranges.length - 1 - turn.steers.length);
      for (let idx = preferredMax; idx >= 0; idx--) {
        if (
          rangeMatchesUserInput(messages, ranges[idx], turn.userText, turn.userImages.length > 0)
        ) {
          startIdx = idx;
          break;
        }
      }
      if (startIdx < 0 && turn.steers.length > 0) {
        for (let idx = ranges.length - 1; idx > preferredMax; idx--) {
          if (
            rangeMatchesUserInput(messages, ranges[idx], turn.userText, turn.userImages.length > 0)
          ) {
            startIdx = idx;
            break;
          }
        }
      }
    }

    if (startIdx < 0) return undefined;

    const { finalIdx } = persistedBoundary(messages, ranges, turn, startIdx);
    return {
      initialTurnId: ranges[startIdx].id,
      terminalTurnId: ranges[finalIdx].id,
      rangeIds: ranges.slice(startIdx, finalIdx + 1).map((r) => r.id),
    };
  } catch (error) {
    diagnostics.publish({
      stage: 'turn-id',
      code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
    });
    return undefined;
  }
}

export function applySubmittedRequestIds(
  entry: ManagedSession | undefined,
  nativeId: string,
  snapshot: TranscriptSnapshot,
  isFullReplay = false,
): TranscriptSnapshot {
  if (
    !entry?.submittedTurns.size &&
    !entry?.activeTurn &&
    !entry?.terminalOverrides.size &&
    !entry?.terminalFailureNotices.size
  ) {
    return snapshot;
  }

  const messages = [...snapshot.messages];
  let focus = snapshot.focus;
  const ranges = snapshot.ranges.map((r) => ({ ...r }));
  const toolBodies = new Map(snapshot.toolBodies);
  const images = new Map(snapshot.images);

  // Align submitted user turns and flushed assistant messages with their exact requestId /
  // streamed sourceMessageId so EventStore anchoring and canonicalMessage() reconcile seamlessly.
  const activeRangeIdx = reconcileSubmittedTurns(entry, messages, ranges, true, isFullReplay);

  if (entry.terminalOverrides.size || entry.terminalFailureNotices.size) {
    let rehashed = false;
    for (let idx = 0; idx < ranges.length; idx++) {
      const range = ranges[idx];
      const hasPersistedError = messages
        .slice(range.start, range.end)
        .some(
          (m) =>
            m.nativeType === 'errorMessage' ||
            (m.presentation?.kind === 'notice' && m.presentation.status === 'failed'),
        );
      if (hasPersistedError) {
        entry.terminalFailureNotices.delete(range.id);
      } else {
        const failureNotice = entry.terminalFailureNotices.get(range.id);
        if (failureNotice) {
          const insertAt = range.end;
          messages.splice(insertAt, 0, failureNotice);
          range.end += 1;
          for (let j = idx + 1; j < ranges.length; j++) {
            ranges[j].start += 1;
            ranges[j].end += 1;
          }
          range.status = 'failed';
          const noticeDigest = createHash('sha256')
            .update(JSON.stringify(failureNotice.presentation))
            .digest('base64url')
            .slice(0, 12);
          range.revision = `${range.revision}:rpc-error:${noticeDigest}`;
          rehashed = true;
        }
      }
      const override = entry.terminalOverrides.get(range.id);
      if (!override) continue;
      if (range.status === 'failed' || range.status === 'interrupted') {
        entry.terminalOverrides.delete(range.id);
      } else {
        range.status = override;
        range.revision = `${range.revision}:${override}`;
        rehashed = true;
      }
    }
    if (rehashed) {
      const prefix = createHash('sha256');
      for (const range of ranges) {
        range.previousRevision = prefix.copy().digest('base64url');
        prefix.update(range.revision);
      }
    }
  }

  const active = entry.activeTurn;
  if (active) {
    const first = active.submittedTurn
      ? activeRangeIdx
      : ranges.length > active.baseTurnCount
        ? active.baseTurnCount
        : undefined;
    const flushed = first !== undefined;
    const offset = flushed ? persistedBoundary(messages, ranges, active, first).updateOffset : 0;
    const updates = offset ? active.liveUpdates.slice(offset) : active.liveUpdates;
    const liveProjection = updates.length
      ? buildSnapshotFromAcpUpdates(nativeId, updates)
      : undefined;
    const liveFocus = liveProjection?.focus;
    // Once the native turn has caught up, its timestamps and subsequent
    // phases are authoritative even when the ACP completion is delayed.
    if (!flushed) focus = undefined;
    if (liveFocus && liveFocus.position > (focus?.position ?? 0)) {
      focus = { ...liveFocus, turnId: flushed ? ranges[ranges.length - 1].id : active.turnId };
    }
    if (!flushed) {
      // Disk hasn't flushed this turn's USER_INPUT yet: project the active turn cleanly.
      const start = messages.length;
      const sourceMessageId = active.requestId ?? `${active.turnId}-user`;
      if (active.userText.trim() || !active.userImages.length) {
        messages.push({
          id: `${active.turnId}/user`,
          turnId: active.turnId,
          sourceMessageId,
          nativeType: 'userMessage',
          role: 'user',
          text: active.userText,
          at: active.startedAt,
        });
      }
      active.userImages.forEach((img, imgIndex) => {
        const name = '图片';
        const key = computeCliLiveImageKey(
          nativeId,
          active.requestId ?? active.turnId,
          imgIndex,
          img.data,
        );
        images.set(key, {
          key,
          name,
          mediaType: img.mediaType,
          base64: img.data,
        });
        messages.push({
          id: `${active.turnId}/image-${imgIndex}`,
          turnId: active.turnId,
          sourceMessageId,
          nativeType: 'userImage',
          role: 'user',
          text: name,
          at: active.startedAt,
          presentation: {
            kind: 'attachment',
            mediaType: img.mediaType,
            name,
            imageKey: key,
            imageSource: 'input',
          },
        });
      });
      if (liveProjection) {
        for (const msg of liveProjection.messages) {
          // Avoid duplicating streamed assistant text if onStream/liveText is already handling it;
          // keep tool calls, reasoning, and plans visible immediately.
          if (msg.nativeType === 'agentMessage') continue;
          messages.push({ ...msg, turnId: active.turnId, id: `${active.turnId}/${msg.id}` });
        }
        for (const [, tb] of liveProjection.toolBodies) {
          toolBodies.set(`${active.turnId}/${tb.itemId}`, { ...tb, turnId: active.turnId });
        }
        for (const [k, img] of liveProjection.images) {
          images.set(k, img);
        }
      }
      const prevRev = ranges.length ? ranges[ranges.length - 1].revision : '';
      ranges.push({
        id: active.turnId,
        start,
        end: messages.length,
        status: 'running',
        startedAt: active.startedAt,
        revision: `live:${active.turnId}:${messages.length}:${active.liveUpdates.length}`,
        previousRevision: prevRev,
      });
    } else {
      const last = runningRange(ranges[ranges.length - 1]);
      ranges[ranges.length - 1] = last;
      if (liveProjection) {
        const extraLivePlans = unpersistedPlans(
          liveProjection.messages,
          messages.slice(last.start, last.end),
        );
        if (extraLivePlans.length) {
          for (const planMsg of extraLivePlans) {
            messages.push({
              ...planMsg,
              turnId: last.id,
              id: `${last.id}/live-${planMsg.id}`,
            });
          }
          last.end = messages.length;
          last.revision = `${last.revision}:live-plan:${createHash('sha256')
            .update(JSON.stringify(extraLivePlans.map((m) => m.presentation)))
            .digest('base64url')}`;
        }
      }
    }
  }

  return {
    ...snapshot,
    focus,
    messages,
    ranges,
    toolBodies,
    images,
  };
}

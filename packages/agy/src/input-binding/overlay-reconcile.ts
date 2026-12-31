import { basename } from 'node:path';
import type { Message } from '@ai-pier/core';
import type { TranscriptSnapshot, TurnRange } from '../store.ts';
import { isPendingTurnId, parseTurnNumber } from '../app-turn-evidence.ts';
import type { SavedUpload } from '../app-input.ts';
import type { PendingTurn, PendingTurnAnchor } from '../app-overlay.ts';
import {
  normalizeBindingText,
  type BindingResolutionUpdate,
  type InputBindingProofKind,
} from './binding-store.ts';
import { resolveRegisteredAssetIdSync } from './image-assets.ts';
import { computeStableNativeImageKey } from './image-keys.ts';

export interface UserInputGroup {
  key: string;
  rangeIndex: number;
  start: number;
  end: number;
  isFirstInRange: boolean;
}

export interface StagedBindingCandidate {
  requestId: string;
  state: 'staged' | 'delivery_unknown';
  baseTurnCount: number;
  baseMessageCount?: number;
  baseAnchor?: PendingTurnAnchor;
  text: string;
  uploadedImages: SavedUpload[];
  nativeGroupId?: string;
}

function isUserAttachment(message: Message): boolean {
  return message.nativeType === 'userImage' || message.presentation?.kind === 'attachment';
}

export function collectUserInputGroups(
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

/**
 * Capture a snapshot-invariant baseline anchor from the last *native* (non-pending)
 * turn range so pending overlays or tail windows never corrupt anchor comparison.
 */
export function capturePendingTurnAnchor(
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
): PendingTurnAnchor | undefined {
  let lastNativeRange: TurnRange | undefined;
  for (let i = snapshot.ranges.length - 1; i >= 0; i--) {
    const candidate = snapshot.ranges[i];
    if (candidate && !isPendingTurnId(candidate.id)) {
      lastNativeRange = candidate;
      break;
    }
  }
  if (!lastNativeRange) return undefined;
  const groups = collectUserInputGroups(snapshot.messages, snapshot.ranges);
  const lastGroupKey = groups.at(-1)?.key;
  const lastTurnNumber = parseTurnNumber(lastNativeRange.id);
  return {
    lastTurnId: lastNativeRange.id,
    ...(lastGroupKey !== undefined && { lastGroupKey }),
    ...(lastTurnNumber !== undefined && { lastTurnNumber }),
  };
}

export function isEligibleGroupForAnchor(
  group: UserInputGroup,
  groupIndex: number,
  groups: readonly UserInputGroup[],
  ranges: readonly TurnRange[],
  anchorRef: { baseAnchor?: PendingTurnAnchor; baseTurnCount: number; baseMessageCount?: number },
): boolean {
  if (anchorRef.baseAnchor) {
    const anchor = anchorRef.baseAnchor;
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
  const minRangeIdx = Math.max(0, anchorRef.baseTurnCount);
  if (group.rangeIndex >= minRangeIdx) return true;
  if (anchorRef.baseTurnCount > 0 && group.rangeIndex === anchorRef.baseTurnCount - 1) {
    if (anchorRef.baseMessageCount !== undefined) {
      return group.start >= anchorRef.baseMessageCount;
    }
    return !group.isFirstInRange;
  }
  return false;
}

export function assignGroupSourceMessageId(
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

export function resolveUploadImageKey(
  profile: string,
  nativeId: string,
  upload: SavedUpload,
): string {
  return (
    upload.assetId ??
    resolveRegisteredAssetIdSync(profile, nativeId, upload.path) ??
    computeStableNativeImageKey(nativeId, upload.path)
  );
}

function collectGroupUserAttachments(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
): { keys: Set<string>; names: Set<string>; count: number } {
  const keys = new Set<string>();
  const names = new Set<string>();
  let count = 0;
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (!msg || msg.role !== 'user' || msg.provisional || !isUserAttachment(msg)) continue;
    count += 1;
    if (msg.presentation?.kind === 'attachment' && msg.presentation.imageKey) {
      keys.add(msg.presentation.imageKey);
    }
    const candidate =
      msg.presentation?.kind === 'attachment' && msg.presentation.name
        ? msg.presentation.name
        : msg.text.trim();
    const name = candidate ? basename(candidate) : '';
    if (name) names.add(name);
  }
  return { keys, names, count };
}

function extractGroupUserText(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
): { hasTextMessage: boolean; normalizedText: string } {
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (!msg || msg.role !== 'user' || msg.provisional || isUserAttachment(msg)) continue;
    return { hasTextMessage: true, normalizedText: normalizeBindingText(msg.text) };
  }
  return { hasTextMessage: false, normalizedText: '' };
}

function groupHasNativeEcho(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  requestId: string | undefined,
): boolean {
  if (!requestId) return false;
  for (let idx = group.start; idx < group.end; idx++) {
    const msg = messages[idx];
    if (msg && msg.role === 'user' && !msg.provisional && msg.sourceMessageId === requestId) {
      return true;
    }
  }
  return false;
}

function groupMatchesUploadedImagesStrict(
  profile: string,
  nativeId: string,
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  uploadedImages: readonly SavedUpload[],
): boolean {
  const disk = collectGroupUserAttachments(messages, group);
  if (disk.count !== uploadedImages.length) return false;
  if (uploadedImages.length === 0) return true;

  // Prefer cryptographic/stable assetId match first; fall back to unique upload basename
  // when pure-memory fixtures synthesize placeholder imageKeys.
  const expectedKeys = uploadedImages.map((img) => resolveUploadImageKey(profile, nativeId, img));
  if (expectedKeys.every((key) => disk.keys.has(key))) return true;

  const expectedNames = uploadedImages.map((img) => basename(img.path || img.name)).filter(Boolean);
  if (expectedNames.length === uploadedImages.length) {
    return expectedNames.every((name) => disk.names.has(name));
  }
  return false;
}

function groupMatchesStrongProof(
  profile: string,
  nativeId: string,
  messages: readonly Message[],
  group: UserInputGroup,
  candidate: {
    requestId?: string;
    nativeGroupId?: string;
    text: string;
    uploadedImages: readonly SavedUpload[];
  },
): InputBindingProofKind | undefined {
  if (groupHasNativeEcho(messages, group, candidate.requestId)) {
    return 'native-echo';
  }
  if (candidate.nativeGroupId && group.key === candidate.nativeGroupId) {
    return 'bridge-group-id';
  }
  if (candidate.uploadedImages.length > 0) {
    const expectedText = normalizeBindingText(candidate.text);
    const groupText = extractGroupUserText(messages, group);
    if (expectedText) {
      if (!groupText.hasTextMessage || groupText.normalizedText !== expectedText) return undefined;
    } else if (groupText.normalizedText !== '') {
      return undefined;
    }
    if (
      groupMatchesUploadedImagesStrict(profile, nativeId, messages, group, candidate.uploadedImages)
    ) {
      return 'uploaded-asset-match';
    }
  }
  return undefined;
}

function groupMatchesTextOnly(
  messages: readonly Message[],
  group: Pick<UserInputGroup, 'start' | 'end'>,
  expectedText: string,
): boolean {
  const attachments = collectGroupUserAttachments(messages, group);
  if (attachments.count > 0) return false;
  const groupText = extractGroupUserText(messages, group);
  if (expectedText) {
    return groupText.hasTextMessage && groupText.normalizedText === expectedText;
  }
  return groupText.hasTextMessage && groupText.normalizedText === '';
}

export interface ReconcileOverlayInput {
  profile: string;
  nativeId: string;
  messages: readonly Message[];
  ranges: readonly TurnRange[];
  groups: readonly UserInputGroup[];
  activePending: readonly PendingTurn[];
  stagedBindings: readonly StagedBindingCandidate[];
  claimedInputs: Set<string>;
}

export interface ReconcileOverlayResult {
  remainingPending: PendingTurn[];
  boundGroups: Array<{
    group: UserInputGroup;
    requestId?: string;
    proofKind: InputBindingProofKind;
  }>;
  resolvedUpdates: BindingResolutionUpdate[];
  resolvedStagedRequestIds: Set<string>;
  ambiguousRequestIds: Set<string>;
}

/**
 * Reconcile pending and staged requests against native disk `UserInputGroup`s.
 *
 * Proof priority:
 * 1. Unique causal proofs (`native-echo`, `bridge-group-id`, `uploaded-asset-match`)
 *    bind cleanly from `staged`, `accepted`, or `delivery_unknown` (including across restarts).
 * 2. Text-only `accepted` requests require unambiguous 1-to-1 correspondence after `baseAnchor`
 *    with 0 attachments. If more matching native groups appear than matching Pier requests
 *    (concurrent external same-text bypass input), refuse to claim any group and mark `ambiguous`.
 */
export function reconcileOverlayGroups(input: ReconcileOverlayInput): ReconcileOverlayResult {
  const {
    profile,
    nativeId,
    messages,
    ranges,
    groups,
    activePending,
    stagedBindings,
    claimedInputs,
  } = input;
  const boundGroups: ReconcileOverlayResult['boundGroups'] = [];
  const resolvedUpdates: BindingResolutionUpdate[] = [];
  const resolvedStagedRequestIds = new Set<string>();
  const ambiguousRequestIds = new Set<string>();

  const recordBound = (
    group: UserInputGroup,
    requestId: string | undefined,
    proofKind: InputBindingProofKind,
  ) => {
    claimedInputs.add(group.key);
    boundGroups.push({ group, requestId, proofKind });
    if (requestId) {
      const range = ranges[group.rangeIndex];
      const firstMsg = messages[group.start];
      resolvedUpdates.push({
        requestId,
        state: 'bound',
        proofKind,
        nativeGroupId: group.key,
        ...(range && { nativeTurnId: range.id }),
        ...(firstMsg?.sourceMessageId && { nativeInputId: firstMsg.sourceMessageId }),
      });
    }
  };

  // Phase 1a: Strong causal proof on staged / delivery_unknown records (e.g. native flushed before ACK).
  for (const staged of stagedBindings) {
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex];
      if (claimedInputs.has(group.key)) continue;
      if (!isEligibleGroupForAnchor(group, groupIndex, groups, ranges, staged)) continue;
      const proof = groupMatchesStrongProof(profile, nativeId, messages, group, staged);
      if (proof) {
        recordBound(group, staged.requestId, proof);
        resolvedStagedRequestIds.add(staged.requestId);
        break;
      }
    }
  }

  // Phase 1b: Strong causal proof on active accepted pending turns.
  const unmatchedTextPending: PendingTurn[] = [];
  const remainingPending: PendingTurn[] = [];
  for (const pending of activePending) {
    let matchedProof: { group: UserInputGroup; proofKind: InputBindingProofKind } | undefined;
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex];
      if (claimedInputs.has(group.key)) continue;
      if (!isEligibleGroupForAnchor(group, groupIndex, groups, ranges, pending)) continue;
      const proof = groupMatchesStrongProof(profile, nativeId, messages, group, pending);
      if (proof) {
        matchedProof = { group, proofKind: proof };
        break;
      }
    }
    if (matchedProof) {
      recordBound(matchedProof.group, pending.requestId, matchedProof.proofKind);
      continue;
    }
    if (pending.uploadedImages.length > 0) {
      // Image-bearing turns must NEVER fall back to text-only matching.
      remainingPending.push(pending);
      continue;
    }
    unmatchedTextPending.push(pending);
  }

  // Phase 2: Text-only accepted pending turns grouped by normalized text with ambiguity guard.
  const textBuckets = new Map<string, PendingTurn[]>();
  for (const pending of unmatchedTextPending) {
    const norm = normalizeBindingText(pending.text);
    const bucket = textBuckets.get(norm);
    if (bucket) bucket.push(pending);
    else textBuckets.set(norm, [pending]);
  }

  for (const [normText, bucket] of textBuckets) {
    const candidateGroupIndices: number[] = [];
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex];
      if (claimedInputs.has(group.key)) continue;
      if (!groupMatchesTextOnly(messages, group, normText)) continue;
      const eligibleForAny = bucket.some((pending) =>
        isEligibleGroupForAnchor(group, groupIndex, groups, ranges, pending),
      );
      if (eligibleForAny) {
        candidateGroupIndices.push(groupIndex);
      }
    }

    if (candidateGroupIndices.length > bucket.length) {
      // Concurrent external bypass input with identical text makes attribution unprovable:
      // never falsely claim any native group and do not duplicate the text as provisional.
      for (const pending of bucket) {
        if (pending.requestId) {
          ambiguousRequestIds.add(pending.requestId);
          resolvedUpdates.push({
            requestId: pending.requestId,
            state: 'ambiguous',
            proofKind: 'none',
            ambiguityReason: 'ambiguous_external_input',
          });
        }
      }
      continue;
    }

    for (const pending of bucket) {
      let matched: UserInputGroup | undefined;
      for (const groupIndex of candidateGroupIndices) {
        const group = groups[groupIndex];
        if (claimedInputs.has(group.key)) continue;
        if (!isEligibleGroupForAnchor(group, groupIndex, groups, ranges, pending)) continue;
        matched = group;
        break;
      }
      if (matched) {
        recordBound(matched, pending.requestId, 'anchored-sole-input');
      } else {
        remainingPending.push(pending);
      }
    }
  }

  // Preserve original enqueue order among still-pending turns.
  const remainingSet = new Set(remainingPending);
  const orderedRemaining = activePending.filter((item) => remainingSet.has(item));

  return {
    remainingPending: orderedRemaining,
    boundGroups,
    resolvedUpdates,
    resolvedStagedRequestIds,
    ambiguousRequestIds,
  };
}

import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Activity,
  HistoryObservation,
  HistoryObservationRequest,
  Message,
  TranscriptPage,
  TurnSummary,
} from '@ai-pier/core';
import { selectLatestPlan } from '@ai-pier/core/timeline';
import type { TranscriptSnapshot, TurnRange } from '@ai-pier/adapter-acp/core';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';
import {
  getObservedTurnInventory,
  setObservedTurnInventory,
  type ObservedInventoryTurn,
} from './transcript-observed-inventory.ts';
import { captureBoundarySamples, verifyBoundarySamples } from './transcript-turn-index.ts';
import {
  readTranscriptTailWindow,
  tryReadRecentTailWindow,
  tryReadSingleTurnSnapshotForToolBody,
} from './transcript-tail-reader.ts';
import type { NativeSession, NativeToolBody, ToolBodyRef } from '@ai-pier/core';
import { resolveStoredToolBody } from '@ai-pier/adapter-acp/core';

export type IncrementalObservedTail = NonNullable<
  Awaited<ReturnType<typeof tryReadIncrementalObservedTail>>
>;

export async function finalizeIncrementalObservedProjection(input: {
  observeTail: IncrementalObservedTail;
  overlaidTail?: TranscriptSnapshot;
  request: HistoryObservationRequest;
  activity: Activity;
}): Promise<{
  snapshot: TranscriptSnapshot;
  page: TranscriptPage;
  observation: HistoryObservation;
  activity: Activity;
  totalTurnCount: number;
}> {
  const { observeTail, overlaidTail, request, activity } = input;
  const rawTail = observeTail.tailSnapshot;
  const activeTail = overlaidTail ?? rawTail;
  const effectiveModel = activeTail.lastReplyModel ?? observeTail.prefixLastReplyModel;
  const snapshot =
    effectiveModel && effectiveModel !== activeTail.lastReplyModel
      ? { ...activeTail, lastReplyModel: effectiveModel }
      : activeTail;
  const projected = projectIncrementalObservation({
    prefixTurns: observeTail.prefixTurns,
    tailSnapshot: snapshot,
    request,
    activity,
    prefixLatestPlan: observeTail.prefixLatestPlan,
  });
  const rawProjected =
    overlaidTail && overlaidTail !== rawTail
      ? projectIncrementalObservation({
          prefixTurns: observeTail.prefixTurns,
          tailSnapshot: rawTail,
          request,
          activity,
          prefixLatestPlan: observeTail.prefixLatestPlan,
        })
      : projected;
  await observeTail.updateInventory(
    rawProjected.mergedTurns,
    rawProjected.effectiveLatestPlan,
    rawTail.lastReplyModel ?? observeTail.prefixLastReplyModel,
  );
  return {
    snapshot,
    page: projected.page,
    observation: projected.observation,
    activity: projected.activity,
    totalTurnCount: projected.mergedTurns.length,
  };
}

import type { InternalDetailReadOptions } from './store.ts';
import type { TranscriptTailSnapshot } from './transcript-tail-reader.ts';

export function startFastDetailReads(
  profile: string,
  nativeId: string,
  selection: InternalDetailReadOptions | { observe: HistoryObservationRequest } | undefined,
  allowFastTail: boolean,
): {
  tailPromise: Promise<TranscriptTailSnapshot | undefined>;
  observeTailPromise: Promise<IncrementalObservedTail | undefined>;
} {
  if (!allowFastTail || !selection) {
    return {
      tailPromise: Promise.resolve(undefined),
      observeTailPromise: Promise.resolve(undefined),
    };
  }
  if ('observe' in selection) {
    return {
      tailPromise: Promise.resolve(undefined),
      observeTailPromise: tryReadIncrementalObservedTail({
        profile,
        nativeId,
        request: selection.observe,
        allowed: true,
      }),
    };
  }
  return {
    tailPromise: tryReadRecentTailWindow(profile, nativeId, selection, true),
    observeTailPromise: Promise.resolve(undefined),
  };
}

import { projectAgySnapshot } from './progress.ts';

export async function resolveDetailProjection(input: {
  nativeId: string;
  selection: InternalDetailReadOptions | { observe: HistoryObservationRequest } | undefined;
  tail: TranscriptTailSnapshot | undefined;
  observeTail: IncrementalObservedTail | undefined;
  resolveActivity: () => Activity;
  transformSnapshot?: (snapshot: TranscriptSnapshot) => TranscriptSnapshot;
  loadFullSnapshot: () => Promise<TranscriptSnapshot>;
}): Promise<{
  snapshot: TranscriptSnapshot;
  page: TranscriptPage;
  observation?: HistoryObservation;
  activity: Activity;
  totalTurnCount?: number;
}> {
  const {
    nativeId,
    selection,
    tail,
    observeTail,
    resolveActivity,
    transformSnapshot,
    loadFullSnapshot,
  } = input;
  if (observeTail && selection && 'observe' in selection) {
    const overlaidTail = transformSnapshot
      ? transformSnapshot(observeTail.tailSnapshot)
      : undefined;
    return finalizeIncrementalObservedProjection({
      observeTail,
      overlaidTail,
      request: selection.observe,
      activity: resolveActivity(),
    });
  }
  const base = tail
    ? transformSnapshot
      ? transformSnapshot(tail.snapshot)
      : tail.snapshot
    : await loadFullSnapshot();
  return {
    snapshot: base,
    ...projectAgySnapshot(nativeId, base, resolveActivity(), selection),
  };
}

export async function resolveFastOrFullToolBody(input: {
  profile: string;
  source: Pick<NativeSession, 'nativeId' | 'cwd'>;
  ref: ToolBodyRef;
  allowFast: boolean;
  loadFullSnapshot: () => Promise<TranscriptSnapshot>;
}): Promise<NativeToolBody> {
  if (input.allowFast) {
    const fast = await tryReadSingleTurnSnapshotForToolBody(
      input.profile,
      input.source.nativeId,
      input.ref.turnId,
    );
    if (fast?.toolBodies.has(`${input.ref.turnId}/${input.ref.itemId}`)) {
      return resolveStoredToolBody(input.source, fast, input.ref);
    }
  }
  return resolveStoredToolBody(input.source, await input.loadFullSnapshot(), input.ref);
}

const diagnostics = channel('ai-pier.agy.observe-reader');

export interface IncrementalObserveResult {
  snapshot: TranscriptSnapshot;
  page: TranscriptPage;
  observation: HistoryObservation;
  activity: Activity;
  totalTurnCount: number;
}

function transcriptFilePath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function recomputeRangeChain(
  prefix: readonly ObservedInventoryTurn[],
  tail: readonly TurnRange[],
): {
  allTurns: ObservedInventoryTurn[];
  tailPreviousRevisions: string[];
} {
  const hash = createHash('sha256');
  const allTurns: ObservedInventoryTurn[] = [];
  for (const item of prefix) {
    const previousRevision = hash.copy().digest('base64url');
    allTurns.push({ ...item, previousRevision });
    hash.update(item.revision);
  }
  const tailPreviousRevisions: string[] = [];
  for (const range of tail) {
    const previousRevision = hash.copy().digest('base64url');
    tailPreviousRevisions.push(previousRevision);
    allTurns.push({
      id: range.id,
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
      revision: range.revision,
      previousRevision,
    });
    hash.update(range.revision);
  }
  return { allTurns, tailPreviousRevisions };
}

function activityWithFocus(
  activity: Activity,
  snapshot: TranscriptSnapshot,
  lastTurnId: string | undefined,
): Activity {
  const { focus } = snapshot;
  if (activity.state !== 'running' || !focus || focus.turnId !== lastTurnId) {
    return activity;
  }
  return { ...activity, focus: { text: focus.text, ...(focus.since && { since: focus.since }) } };
}

export interface TryIncrementalObserveOptions {
  profile: string;
  nativeId: string;
  request: HistoryObservationRequest;
  allowed: boolean;
  readErrors?: (profile: string, nativeId: string) => Promise<NativeErrorSet>;
}

/**
 * Shared incremental `readObserved()` path backed by the lightweight `ObservedTurnInventory`
 * and bounded tail-window reader. When `request.checkpoint` already covers all stable prefix
 * turns, avoids projecting the full transcript while preserving byte-identical observation
 * inventory, previousRevision hash chains, messages, and latestPlan.
 */
export async function tryReadIncrementalObservedTail(
  options: TryIncrementalObserveOptions,
): Promise<
  | {
      tailSnapshot: TranscriptSnapshot;
      prefixTurns: ObservedInventoryTurn[];
      prefixLastReplyModel?: string;
      prefixFirstStepIndex?: number;
      prefixLatestPlan?: TranscriptPage['latestPlan'];
      updateInventory: (
        mergedTurns: ObservedInventoryTurn[],
        latestPlan?: TranscriptPage['latestPlan'],
        lastReplyModel?: string,
      ) => Promise<void>;
    }
  | undefined
> {
  const { profile, nativeId, request, allowed } = options;
  if (!allowed || request.rewritten) return undefined;
  const checkpoint = request.checkpoint;
  if (!checkpoint || checkpoint.length === 0) return undefined;

  const filePath = transcriptFilePath(profile, nativeId);
  const inventory = getObservedTurnInventory(filePath);
  if (!inventory || inventory.turns.length === 0) return undefined;

  const readErrors = options.readErrors ?? readNativeErrorSteps;
  const errors = await readErrors(profile, nativeId);
  if (inventory.errorsRevision !== errors.revision) return undefined;

  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }

  let fileSize = 0;
  let infoDev = 0n;
  let infoIno = 0n;
  let infoMtimeNs = 0n;
  let infoCtimeNs = 0n;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
    fileSize = Number(info.size);
    infoDev = info.dev;
    infoIno = info.ino;
    infoMtimeNs = info.mtimeNs;
    infoCtimeNs = info.ctimeNs;

    if (info.dev !== inventory.dev || info.ino !== inventory.ino) return undefined;
    if (fileSize < inventory.size) return undefined;
    const sameSizeModified =
      fileSize === inventory.size &&
      (info.mtimeNs !== inventory.mtimeNs || info.ctimeNs !== inventory.ctimeNs);
    if (sameSizeModified) return undefined;
    if (fileSize > inventory.size) {
      const intact = await verifyBoundarySamples(
        handle,
        inventory.completeOffset,
        inventory.headSample,
        inventory.tailSample,
      );
      if (!intact) return undefined;
    }
  } finally {
    await handle.close();
  }

  const dirty = new Set(request.changedTurns);
  // Find the earliest turn index that might need to be read from the tail.
  let stablePrefixCount = 0;
  const maxPrefix = Math.max(0, inventory.turns.length - 1);
  while (stablePrefixCount < maxPrefix) {
    const invTurn = inventory.turns[stablePrefixCount];
    const cpTurn = checkpoint[stablePrefixCount];
    if (
      !cpTurn ||
      cpTurn.id !== invTurn.id ||
      cpTurn.revision !== invTurn.revision ||
      invTurn.status === 'running' ||
      dirty.has(invTurn.id)
    ) {
      break;
    }
    stablePrefixCount += 1;
  }
  if (stablePrefixCount === 0) return undefined;

  // Read enough tail turns to cover from `stablePrefixCount` through EOF (including newly appended turns).
  const expectedTailFromKnown = inventory.turns.length - stablePrefixCount;
  // Add modest headroom (4 turns) for newly appended turns since last observation.
  const requestedTailTurns = Math.min(24, Math.max(4, expectedTailFromKnown + 4));
  const tail = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: requestedTailTurns,
    minFileBytes: 0,
    readErrors,
  });
  if (!tail || tail.snapshot.ranges.length === 0) return undefined;

  // Locate where the tail window aligns with the known inventory prefix.
  const firstTailId = tail.snapshot.ranges[0].id;
  const matchIdx = inventory.turns.findIndex((turn) => turn.id === firstTailId);
  if (matchIdx <= 0 || matchIdx > stablePrefixCount) {
    // Tail window did not reach back into the verified stable prefix -> fall back to full read.
    return undefined;
  }

  const prefixTurns = inventory.turns.slice(0, matchIdx);
  return {
    tailSnapshot: tail.snapshot,
    prefixTurns,
    prefixLastReplyModel: inventory.lastReplyModel,
    prefixFirstStepIndex: inventory.firstStepIndex,
    prefixLatestPlan: inventory.latestPlan,
    async updateInventory(mergedTurns, latestPlan, lastReplyModel) {
      let h: FileHandle | undefined;
      try {
        h = await open(filePath, 'r');
        const st = await h.stat({ bigint: true });
        if (
          st.dev !== infoDev ||
          st.ino !== infoIno ||
          Number(st.size) !== fileSize ||
          st.mtimeNs !== infoMtimeNs ||
          st.ctimeNs !== infoCtimeNs
        ) {
          return;
        }
        const { headSample, tailSample } = await captureBoundarySamples(h, fileSize);
        setObservedTurnInventory(filePath, {
          dev: infoDev,
          ino: infoIno,
          size: fileSize,
          mtimeNs: infoMtimeNs,
          ctimeNs: infoCtimeNs,
          errorsRevision: errors.revision,
          headSample,
          tailSample,
          completeOffset: fileSize,
          ...(lastReplyModel !== undefined && { lastReplyModel }),
          ...(inventory.firstStepIndex !== undefined && {
            firstStepIndex: inventory.firstStepIndex,
          }),
          ...(latestPlan && { latestPlan }),
          turns: mergedTurns,
        });
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'unknown';
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          diagnostics.publish({ stage: 'update-inventory', code });
        }
      } finally {
        await h?.close();
      }
    },
  };
}

/**
 * Project an incremental observed tail + verified prefix inventory into the exact same
 * `{ page, observation, activity }` contract as `observeSnapshot()` on a full snapshot.
 */
export function projectIncrementalObservation(input: {
  prefixTurns: readonly ObservedInventoryTurn[];
  tailSnapshot: TranscriptSnapshot;
  request: HistoryObservationRequest;
  activity: Activity;
  prefixLatestPlan?: TranscriptPage['latestPlan'];
}): {
  page: TranscriptPage;
  observation: HistoryObservation;
  activity: Activity;
  mergedTurns: ObservedInventoryTurn[];
  effectiveLatestPlan?: TranscriptPage['latestPlan'];
} {
  const { prefixTurns, tailSnapshot, request, activity, prefixLatestPlan } = input;
  const { allTurns } = recomputeRangeChain(prefixTurns, tailSnapshot.ranges);
  const checkpoint = request.checkpoint ?? [];
  const dirty = new Set(request.changedTurns);

  const selectedTailRanges: TurnRange[] = [];
  for (let i = 0; i < tailSnapshot.ranges.length; i++) {
    const globalIdx = prefixTurns.length + i;
    const range = tailSnapshot.ranges[i];
    const isLast = globalIdx === allTurns.length - 1;
    if (
      checkpoint[globalIdx]?.revision !== range.revision ||
      isLast ||
      range.status === 'running' ||
      dirty.has(range.id)
    ) {
      selectedTailRanges.push(range);
    }
  }

  const messages: Message[] = selectedTailRanges.flatMap(({ start, end, id }) =>
    tailSnapshot.messages
      .slice(start, end)
      .map((msg) => (msg.turnId ? msg : { ...msg, turnId: id })),
  );
  const turns: TurnSummary[] = allTurns.map((turn) => ({
    id: turn.id,
    status: turn.status,
    previousRevision: turn.previousRevision,
    ...(turn.startedAt && { startedAt: turn.startedAt }),
    ...(turn.completedAt && { completedAt: turn.completedAt }),
  }));
  const tailPlan = selectLatestPlan(tailSnapshot.messages);
  const effectiveLatestPlan = tailPlan ?? prefixLatestPlan;

  return {
    page: {
      messages,
      turns,
      ...(effectiveLatestPlan && { latestPlan: effectiveLatestPlan }),
    },
    observation: {
      turns: allTurns.map(({ id, revision }) => ({ id, revision })),
      readTurns: selectedTailRanges.map(({ id }) => id),
    },
    activity: activityWithFocus(activity, tailSnapshot, allTurns.at(-1)?.id),
    mergedTurns: allTurns,
    effectiveLatestPlan,
  };
}

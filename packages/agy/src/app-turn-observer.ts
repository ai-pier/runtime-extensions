import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Activity, ActivityWaitItem, NativeChange, NativeTransition } from '@ai-pier/core';
import { emptySnapshot, isNativeSessionRunning } from './app-overlay.ts';
import {
  createAppTurnLifecycle,
  extractWatermarkSeedFromSnapshot,
  hasRangeTerminalEvidence,
  hasTrailingSettledFinalAnswer,
  isNativeStatusActive,
  isPendingTurnId,
  isSessionBlockingTerminal,
  mapTerminalRangeStatus,
  parseTurnNumber,
  type SessionWatermarkSeed,
} from './app-turn-lifecycle.ts';
import { readNativeErrorSteps } from './native-errors.ts';
import type { CheckWritersOptions } from './locks.ts';
import { invalidatePresence } from './presence-snapshot.ts';
import {
  buildSnapshotFromRows,
  mapWithConcurrency,
  readTranscriptSnapshot,
  type ActiveChildSummary,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import type { RawTranscriptRow } from './transcript.ts';
import { readTranscriptTailWindow } from './transcript-tail-reader.ts';
import { findProvedTurnBoundaries } from './transcript-turn-boundary.ts';

const BASELINE_CONCURRENCY = 16;
const INITIAL_TAIL_WINDOW_BYTES = 64 * 1024;
const TAIL_WINDOW_GROWTH_FACTOR = 4;

type ColdStartWatermarkResult =
  | { kind: 'ok'; seed: SessionWatermarkSeed }
  | { kind: 'deferred'; code: string };

interface ParsedWindowResult {
  rows: RawTranscriptRow[];
  malformedLines: number;
  nonBlankLines: number;
  firstParseError?: unknown;
}

function transcriptFilePath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function parseJsonlWindow(buffer: Buffer, discardLeadingPartialLine: boolean): ParsedWindowResult {
  const rows: RawTranscriptRow[] = [];
  let malformedLines = 0;
  let nonBlankLines = 0;
  let firstParseError: unknown;
  let start = 0;
  if (discardLeadingPartialLine) {
    const firstNl = buffer.indexOf(0x0a, 0);
    if (firstNl === -1) return { rows, malformedLines, nonBlankLines };
    start = firstNl + 1;
  }
  while (start < buffer.length) {
    const nl = buffer.indexOf(0x0a, start);
    const end = nl === -1 ? buffer.length : nl;
    const trimmedEnd = end > start && buffer[end - 1] === 0x0d ? end - 1 : end;
    const line = buffer.subarray(start, trimmedEnd).toString('utf8').trim();
    if (line) {
      nonBlankLines += 1;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as RawTranscriptRow);
        } else {
          malformedLines += 1;
          firstParseError ??= new SyntaxError('Non-object JSONL record');
        }
      } catch (error) {
        malformedLines += 1;
        firstParseError ??= error;
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { rows, malformedLines, nonBlankLines, firstParseError };
}

/**
 * Sample the authoritative cold-start historical turn watermark directly from
 * the tail of `transcript_full.jsonl`. Distinguishes truly empty history
 * (`ENOENT` / 0-byte file) from unreadable (`EACCES`) or corrupt transcripts so
 * unreadable histories stay deferred instead of seeding an empty baseline.
 */
async function readColdStartTurnWatermark(
  profile: string,
  nativeId: string,
  resolveInitiallyActive: (snapshot: TranscriptSnapshot) => Promise<boolean>,
  onError?: (stage: string, error: unknown) => void,
): Promise<ColdStartWatermarkResult> {
  const emptySeed: SessionWatermarkSeed = { watermarkTurnNumber: -1, watermarkRangeCount: 0 };
  const filePath = transcriptFilePath(profile, nativeId);
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'ok', seed: emptySeed };
    }
    onError?.('turn-lifecycle-baseline', error);
    return { kind: 'deferred', code: code ?? 'unreadable' };
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return { kind: 'ok', seed: emptySeed };
    const errors = await readNativeErrorSteps(profile, nativeId).catch((error: unknown) => {
      onError?.('turn-lifecycle-baseline-errors', error);
      return { revision: 'unavailable', steps: [] as const };
    });

    let windowBytes = Math.min(INITIAL_TAIL_WINDOW_BYTES, info.size);
    while (true) {
      const offset = Math.max(0, info.size - windowBytes);
      const length = info.size - offset;
      const buffer = Buffer.allocUnsafe(length);
      let readTotal = 0;
      while (readTotal < length) {
        const { bytesRead } = await handle.read(
          buffer,
          readTotal,
          length - readTotal,
          offset + readTotal,
        );
        if (bytesRead === 0) break;
        readTotal += bytesRead;
      }
      const { rows, malformedLines, nonBlankLines, firstParseError } = parseJsonlWindow(
        buffer.subarray(0, readTotal),
        offset > 0,
      );

      if (offset === 0) {
        if (malformedLines > 0) {
          onError?.(
            'turn-lifecycle-baseline-parse',
            firstParseError ?? new Error('Corrupt cold-start transcript'),
          );
          return { kind: 'deferred', code: 'corrupt_transcript' };
        }
        const snapshot = buildSnapshotFromRows(
          nativeId,
          rows,
          `cold-start:${info.size}`,
          readTotal,
          undefined,
          errors.steps,
        );
        const initiallyActive = await resolveInitiallyActive(snapshot);
        return {
          kind: 'ok',
          seed: extractWatermarkSeedFromSnapshot(snapshot, true, initiallyActive),
        };
      }

      if (malformedLines > 0) {
        // Expand to file start before classifying corruption vs torn boundary.
        windowBytes = info.size;
        continue;
      }

      const boundaries = findProvedTurnBoundaries(rows, false);
      if (boundaries.length > 0) {
        if (boundaries.some((b) => typeof rows[b.lineIndex].step_index !== 'number')) {
          // Missing step_index on a truncated boundary requires full-file row indices.
          windowBytes = info.size;
          continue;
        }
        const firstBoundary = boundaries[0];
        const tailSnapshot = buildSnapshotFromRows(
          nativeId,
          rows.slice(firstBoundary.lineIndex),
          `cold-start-tail:${offset}:${info.size}`,
          readTotal,
          undefined,
          errors.steps,
          firstBoundary.beforeState,
        );
        const initiallyActive = await resolveInitiallyActive(tailSnapshot);
        const lastRange = tailSnapshot.ranges.at(-1);
        const lastTerminalType = lastRange ? mapTerminalRangeStatus(lastRange.status) : undefined;
        const lastIsTerminal =
          lastRange !== undefined &&
          lastTerminalType !== undefined &&
          hasRangeTerminalEvidence(lastRange, tailSnapshot.messages, lastTerminalType);
        // When initiallyActive is true, we withhold the trailing turn in
        // pendingColdTail and anchor the finalized watermark to the preceding turn,
        // so require at least 2 turns in the window (or expand to offset 0).
        if ((!initiallyActive && lastIsTerminal) || boundaries.length >= 2) {
          return {
            kind: 'ok',
            seed: extractWatermarkSeedFromSnapshot(tailSnapshot, false, initiallyActive),
          };
        }
      }

      windowBytes = Math.min(info.size, windowBytes * TAIL_WINDOW_GROWTH_FACTOR);
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unreadable';
    onError?.('turn-lifecycle-baseline', error);
    return { kind: 'deferred', code };
  } finally {
    await handle.close();
  }
}

export interface AppTurnObserverDeps {
  profile: string;
  now?: () => number;
  hasListeners: () => boolean;
  isClosed: () => boolean;
  publish: (change: NativeChange) => void;
  lookupSession: (nativeId: string) => Promise<StoredSession | undefined>;
  checkWriters: (
    profile: string,
    nativeIds: readonly string[],
    options?: CheckWritersOptions,
  ) => Promise<Set<string>>;
  waitingForSession: (
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ) => Promise<ActivityWaitItem[]>;
  hasActivePendingTurn: (nativeId: string, isRunning?: boolean) => boolean;
  applyOverlay: (
    nativeId: string,
    snapshot: TranscriptSnapshot,
    applyOptions?: { isRunning?: boolean },
  ) => TranscriptSnapshot;
  activityFor: (
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ) => Activity;
  onError?: (stage: string, error: unknown) => void;
}

export function createAppTurnObserver(deps: AppTurnObserverDeps) {
  const lifecycle = createAppTurnLifecycle();
  const inFlight = new Map<string, Promise<void>>();
  const pendingAgain = new Set<string>();
  const generations = new Map<string, number>();
  let baselineSeeded = false;

  function bumpGeneration(nativeId: string): number {
    const next = (generations.get(nativeId) ?? 0) + 1;
    generations.set(nativeId, next);
    return next;
  }

  function emitTransitions(nativeId: string, transitions: readonly NativeTransition[]): void {
    if (!transitions.length || deps.isClosed()) return;
    let hasTerminal = false;
    for (const transition of transitions) {
      if (transition.type !== 'turn.started') hasTerminal = true;
      deps.publish({
        nativeId,
        scope: 'messages',
        changedTurn: transition.turnId,
        transition,
      });
    }
    if (hasTerminal) {
      deps.publish({ nativeId, scope: 'session' });
    }
  }

  function runReconcile(nativeId: string): Promise<void> {
    if (deps.isClosed() || !deps.hasListeners()) return Promise.resolve();
    const existing = inFlight.get(nativeId);
    if (existing) {
      pendingAgain.add(nativeId);
      bumpGeneration(nativeId);
      return existing;
    }

    const work = (async () => {
      try {
        do {
          pendingAgain.delete(nativeId);
          if (deps.isClosed() || !deps.hasListeners()) return;
          const gen = bumpGeneration(nativeId);

          // Sample transcript FIRST, then session/writer/waiting status so an
          // old IDLE session row can never be paired with a newly written turn.
          const tailResult = await readTranscriptTailWindow(deps.profile, nativeId, {
            recentTurns: 4,
          });
          let rawSnapshot = tailResult?.snapshot;
          let isFullTranscript = !tailResult?.hasEarlier;
          if (tailResult?.hasEarlier) {
            const watermark = lifecycle.getWatermarkTurnNumber(nativeId);
            const firstDiskRange = tailResult.snapshot.ranges.find(
              (range) => !isPendingTurnId(range.id),
            );
            const firstTurnNum = firstDiskRange ? parseTurnNumber(firstDiskRange.id) : undefined;
            if (
              watermark !== undefined &&
              (firstTurnNum === undefined || firstTurnNum > watermark)
            ) {
              rawSnapshot = undefined;
            }
          }
          if (!rawSnapshot) {
            rawSnapshot = (await readTranscriptSnapshot(deps.profile, nativeId)) ?? emptySnapshot();
            isFullTranscript = true;
          }
          if (deps.isClosed() || !deps.hasListeners()) return;

          const session = await deps.lookupSession(nativeId);
          if (!session || deps.isClosed() || !deps.hasListeners()) continue;
          const writers = await deps.checkWriters(deps.profile, [nativeId]);
          const isRunning = isNativeSessionRunning(session, writers);
          const snapshot = deps.applyOverlay(nativeId, rawSnapshot, { isRunning });
          const waiting = await deps.waitingForSession(session, undefined, isRunning);
          const activity = deps.activityFor(session, writers, waiting);
          const hasPendingTurn = deps.hasActivePendingTurn(nativeId, isRunning);
          const hasSettledFinalAnswer = hasTrailingSettledFinalAnswer(snapshot);

          if (deps.isClosed() || !deps.hasListeners()) return;
          if (generations.get(nativeId) !== gen || pendingAgain.has(nativeId)) {
            pendingAgain.add(nativeId);
            continue;
          }

          let effectiveSession = session;
          let effectiveWriters = writers;
          let effectiveActivity = activity;
          let effectiveHasPendingTurn = hasPendingTurn;

          const blocking = isSessionBlockingTerminal({
            session,
            writers,
            activity,
            hasPendingTurn,
            hasSettledFinalAnswer,
          });
          if (!blocking) {
            const [freshSession, freshWriters] = await Promise.all([
              deps.lookupSession(nativeId),
              deps.checkWriters(deps.profile, [nativeId], { fresh: true }),
            ]);
            if (deps.isClosed() || !deps.hasListeners()) return;
            if (!freshSession) continue;
            const freshIsRunning = isNativeSessionRunning(freshSession, freshWriters);
            const freshWaiting = await deps.waitingForSession(
              freshSession,
              undefined,
              freshIsRunning,
            );
            const freshActivity = deps.activityFor(freshSession, freshWriters, freshWaiting);
            const freshHasPendingTurn = deps.hasActivePendingTurn(nativeId, freshIsRunning);
            if (deps.isClosed() || !deps.hasListeners()) return;
            if (generations.get(nativeId) !== gen || pendingAgain.has(nativeId)) {
              pendingAgain.add(nativeId);
              continue;
            }
            effectiveSession = freshSession;
            effectiveWriters = freshWriters;
            effectiveActivity = freshActivity;
            effectiveHasPendingTurn = freshHasPendingTurn;
          }

          const transitions = lifecycle.reconcile({
            nativeId,
            session: effectiveSession,
            writers: effectiveWriters,
            activity: effectiveActivity,
            snapshot,
            hasPendingTurn: effectiveHasPendingTurn,
            isFullTranscript,
          });
          emitTransitions(nativeId, transitions);
        } while (pendingAgain.has(nativeId) && !deps.isClosed() && deps.hasListeners());
      } catch (error) {
        deps.onError?.('turn-lifecycle', error);
      } finally {
        inFlight.delete(nativeId);
        if (deps.isClosed() || !deps.hasListeners()) {
          pendingAgain.delete(nativeId);
        }
      }
    })();

    inFlight.set(nativeId, work);
    return work;
  }

  function scheduleReconcile(nativeId: string): void {
    if (deps.isClosed() || !deps.hasListeners()) return;
    void runReconcile(nativeId);
  }

  async function reconcileNow(nativeId: string): Promise<void> {
    if (deps.isClosed() || !deps.hasListeners()) return;
    const running = inFlight.get(nativeId);
    if (running) {
      pendingAgain.add(nativeId);
      bumpGeneration(nativeId);
      await running;
      if (pendingAgain.has(nativeId) && !deps.isClosed() && deps.hasListeners()) {
        await runReconcile(nativeId);
      }
      return;
    }
    await runReconcile(nativeId);
  }

  async function seedColdStart(sessions: readonly StoredSession[]): Promise<void> {
    const results = await mapWithConcurrency(sessions, BASELINE_CONCURRENCY, (session) => {
      const resolveInitiallyActive = async (snapshot: TranscriptSnapshot): Promise<boolean> => {
        if (
          session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          isNativeStatusActive(session.nativeStatus)
        ) {
          return true;
        }
        if (session.notFullyIdle !== true) return false;
        if (
          session.nativeStatus === 'CASCADE_RUN_STATUS_IDLE' &&
          hasTrailingSettledFinalAnswer(snapshot)
        ) {
          const waiting = await deps.waitingForSession(session, undefined, true);
          if (waiting.length > 0) return false;
        }
        return true;
      };
      return readColdStartTurnWatermark(
        deps.profile,
        session.nativeId,
        resolveInitiallyActive,
        deps.onError,
      );
    });
    const okEntries = new Map<string, SessionWatermarkSeed>();
    const deferredIds = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const result = results[i];
      if (result.kind === 'ok') {
        okEntries.set(sessions[i].nativeId, result.seed);
      } else {
        deferredIds.add(sessions[i].nativeId);
      }
    }
    lifecycle.seedColdStartWatermarks(okEntries, deferredIds);
    baselineSeeded = true;
  }

  function prepareSendBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
    isFullTranscript = true,
  ): void {
    bumpGeneration(nativeId);
    if (lifecycle.isSeeded(nativeId)) return;
    if (lifecycle.isBaselineDeferred(nativeId)) {
      lifecycle.seedSessionBaseline(nativeId, baseSnapshot, isFullTranscript);
      return;
    }
    if (baselineSeeded) {
      lifecycle.seedEmptyBaseline(nativeId);
      return;
    }
    lifecycle.seedSessionBaseline(nativeId, baseSnapshot, isFullTranscript);
  }

  function pruneKnownSessions(
    existingIds: ReadonlySet<string>,
    isStillPresentOnDisk?: (nativeId: string) => boolean,
  ): void {
    lifecycle.pruneKnownSessions(existingIds, isStillPresentOnDisk);
  }

  function prepareCreateBaseline(nativeId: string): void {
    bumpGeneration(nativeId);
    lifecycle.seedEmptyBaseline(nativeId);
  }

  function notifySubmitted(nativeId: string): void {
    if (deps.isClosed()) return;
    invalidatePresence(deps.profile);
    deps.publish({ nativeId, scope: 'messages' });
    deps.publish({ nativeId, scope: 'session' });
    if (deps.hasListeners()) {
      queueMicrotask(() => scheduleReconcile(nativeId));
    }
  }

  function handleObservedFileChange(change: NativeChange): void {
    if (deps.isClosed()) return;
    deps.publish(change);
    scheduleReconcile(change.nativeId);
  }

  function handleSummaryChanged(nativeId: string): void {
    if (deps.isClosed()) return;
    deps.publish({ nativeId, scope: 'session' });
    scheduleReconcile(nativeId);
  }

  function clear(): void {
    inFlight.clear();
    pendingAgain.clear();
    generations.clear();
    baselineSeeded = false;
    lifecycle.clear();
  }

  return {
    hasColdStartBaseline: () => baselineSeeded,
    seedColdStart,
    prepareSendBaseline,
    prepareCreateBaseline,
    pruneKnownSessions,
    notifySubmitted,
    handleObservedFileChange,
    handleSummaryChanged,
    reconcileNow,
    scheduleReconcile,
    clear,
  };
}

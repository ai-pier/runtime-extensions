import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Activity, ActivityWaitItem, NativeChange, NativeTransition } from '@ai-pier/core';
import { emptySnapshot, isNativeSessionRunning } from './app-overlay.ts';
import {
  createAppTurnLifecycle,
  extractWatermarkSeedFromSnapshot,
  hasRangeTerminalEvidence,
  isNativeStatusActive,
  isSessionBlockingTerminal,
  mapTerminalRangeStatus,
  type SessionWatermarkSeed,
} from './app-turn-lifecycle.ts';
import { readNativeErrorSteps } from './native-errors.ts';
import {
  buildSnapshotFromRows,
  mapWithConcurrency,
  readTranscriptSnapshot,
  type ActiveChildSummary,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import type { RawTranscriptRow } from './transcript.ts';

const BASELINE_CONCURRENCY = 16;
const INITIAL_TAIL_WINDOW_BYTES = 64 * 1024;
const TAIL_WINDOW_GROWTH_FACTOR = 4;

function transcriptFilePath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function isUserInputRow(row: RawTranscriptRow): boolean {
  return row.type === 'USER_INPUT' || row.source === 'USER_EXPLICIT';
}

function parseJsonlWindow(
  buffer: Buffer,
  discardLeadingPartialLine: boolean,
  onError?: (stage: string, error: unknown) => void,
): RawTranscriptRow[] {
  const rows: RawTranscriptRow[] = [];
  let start = 0;
  if (discardLeadingPartialLine) {
    const firstNl = buffer.indexOf(0x0a, 0);
    if (firstNl === -1) return rows;
    start = firstNl + 1;
  }
  while (start < buffer.length) {
    const nl = buffer.indexOf(0x0a, start);
    const end = nl === -1 ? buffer.length : nl;
    const trimmedEnd = end > start && buffer[end - 1] === 0x0d ? end - 1 : end;
    const line = buffer.subarray(start, trimmedEnd).toString('utf8').trim();
    if (line) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as RawTranscriptRow);
        }
      } catch (error) {
        // Ignore a torn trailing flush on the final line; report malformed earlier lines.
        if (nl !== -1) {
          onError?.('turn-lifecycle-baseline-parse', error);
        }
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return rows;
}

/**
 * Sample the authoritative cold-start historical turn watermark directly from
 * the tail of `transcript_full.jsonl` (expanding backward only when needed so
 * large histories cost a single 64 KiB pread). Never infers history from byte size.
 */
async function readColdStartTurnWatermark(
  profile: string,
  nativeId: string,
  onError?: (stage: string, error: unknown) => void,
): Promise<SessionWatermarkSeed> {
  const emptySeed: SessionWatermarkSeed = { watermarkTurnNumber: -1, watermarkRangeCount: 0 };
  const filePath = transcriptFilePath(profile, nativeId);
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      onError?.('turn-lifecycle-baseline', error);
    }
    return emptySeed;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return emptySeed;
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
      const rows = parseJsonlWindow(buffer.subarray(0, readTotal), offset > 0, onError);

      if (offset === 0) {
        const snapshot = buildSnapshotFromRows(
          nativeId,
          rows,
          `cold-start:${info.size}`,
          readTotal,
          undefined,
          errors.steps,
        );
        return extractWatermarkSeedFromSnapshot(snapshot, true);
      }

      const userIndices: number[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (isUserInputRow(rows[i])) userIndices.push(i);
      }
      if (userIndices.length > 0) {
        const sliceStart = userIndices[0];
        const tailSnapshot = buildSnapshotFromRows(
          nativeId,
          rows.slice(sliceStart),
          `cold-start-tail:${offset}:${info.size}`,
          readTotal,
          undefined,
          errors.steps,
        );
        const lastRange = tailSnapshot.ranges.at(-1);
        const lastTerminalType = lastRange ? mapTerminalRangeStatus(lastRange.status) : undefined;
        const lastIsTerminal =
          lastRange !== undefined &&
          lastTerminalType !== undefined &&
          hasRangeTerminalEvidence(lastRange, tailSnapshot.messages, lastTerminalType);
        // A single complete trailing turn proves the exact highest finalized turn;
        // if the trailing turn is still active, require at least one preceding turn
        // in the window so its finalized watermark is captured without replaying it.
        if (lastIsTerminal || userIndices.length >= 2) {
          return extractWatermarkSeedFromSnapshot(tailSnapshot, false);
        }
      }

      windowBytes = Math.min(info.size, windowBytes * TAIL_WINDOW_GROWTH_FACTOR);
    }
  } catch (error) {
    onError?.('turn-lifecycle-baseline', error);
    return emptySeed;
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
  checkWriters: (profile: string, nativeIds: readonly string[]) => Promise<Set<string>>;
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
          const rawSnapshot =
            (await readTranscriptSnapshot(deps.profile, nativeId)) ?? emptySnapshot();
          if (deps.isClosed() || !deps.hasListeners()) return;

          const session = await deps.lookupSession(nativeId);
          if (!session || deps.isClosed() || !deps.hasListeners()) continue;
          const writers = await deps.checkWriters(deps.profile, [nativeId]);
          const isRunning = isNativeSessionRunning(session, writers);
          const snapshot = deps.applyOverlay(nativeId, rawSnapshot, { isRunning });
          const waiting = await deps.waitingForSession(session, undefined, isRunning);
          const activity = deps.activityFor(session, writers, waiting);
          const hasPendingTurn = deps.hasActivePendingTurn(nativeId, isRunning);

          if (deps.isClosed() || !deps.hasListeners()) return;
          // Stale sampling gate: discard if a newer trigger invalidated this generation.
          if (generations.get(nativeId) !== gen || pendingAgain.has(nativeId)) {
            pendingAgain.add(nativeId);
            continue;
          }

          // Double-check live session/writer state right before committing a non-blocking
          // snapshot so a concurrent transition into RUNNING/notFullyIdle cannot race.
          const blocking = isSessionBlockingTerminal({
            session,
            writers,
            activity,
            hasPendingTurn,
          });
          if (!blocking) {
            const [freshSession, freshWriters] = await Promise.all([
              deps.lookupSession(nativeId),
              deps.checkWriters(deps.profile, [nativeId]),
            ]);
            if (deps.isClosed() || !deps.hasListeners()) return;
            if (!freshSession) continue;
            if (
              generations.get(nativeId) !== gen ||
              pendingAgain.has(nativeId) ||
              freshSession.notFullyIdle === true ||
              isNativeStatusActive(freshSession.nativeStatus) ||
              isNativeSessionRunning(freshSession, freshWriters)
            ) {
              pendingAgain.add(nativeId);
              continue;
            }
          }

          const transitions = lifecycle.reconcile({
            nativeId,
            session,
            writers,
            activity,
            snapshot,
            hasPendingTurn,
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
    const seeds = await mapWithConcurrency(sessions, BASELINE_CONCURRENCY, (session) =>
      readColdStartTurnWatermark(deps.profile, session.nativeId, deps.onError),
    );
    const entries = new Map<string, SessionWatermarkSeed>();
    for (let i = 0; i < sessions.length; i++) {
      entries.set(sessions[i].nativeId, seeds[i]);
    }
    lifecycle.seedColdStartWatermarks(entries);
    baselineSeeded = true;
  }

  function prepareSendBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ): void {
    bumpGeneration(nativeId);
    // Preserve any authoritative cold-start watermark so desktop turns completed
    // after observe() started are never swallowed by a later adapter.send().
    if (lifecycle.isSeeded(nativeId)) return;
    if (baselineSeeded) {
      lifecycle.seedEmptyBaseline(nativeId);
      return;
    }
    lifecycle.seedSessionBaseline(nativeId, baseSnapshot);
  }

  function prepareCreateBaseline(nativeId: string): void {
    bumpGeneration(nativeId);
    lifecycle.seedEmptyBaseline(nativeId);
  }

  function notifySubmitted(nativeId: string): void {
    if (deps.isClosed()) return;
    deps.publish({ nativeId, scope: 'messages' });
    deps.publish({ nativeId, scope: 'session' });
    // Follow up asynchronously so an ultra-fast turn that already flushed to disk
    // before bridge.send()/create() returned still reconciles in strict native order.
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
    notifySubmitted,
    handleObservedFileChange,
    handleSummaryChanged,
    reconcileNow,
    scheduleReconcile,
    clear,
  };
}

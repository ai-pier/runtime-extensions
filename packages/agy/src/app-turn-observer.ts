import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Activity, ActivityWaitItem, NativeChange, NativeTransition } from '@ai-pier/core';
import { emptySnapshot, isNativeSessionRunning } from './app-overlay.ts';
import {
  createAppTurnLifecycle,
  isNativeStatusActive,
  isSessionBlockingTerminal,
  parseTimestampMs,
  type ColdStartSessionBaseline,
} from './app-turn-lifecycle.ts';
import {
  buildSnapshotFromRows,
  mapWithConcurrency,
  readTranscriptSnapshot,
  type ActiveChildSummary,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import type { RawTranscriptRow } from './transcript.ts';

const STAT_CONCURRENCY = 16;
const BASELINE_READ_CHUNK_BYTES = 256 * 1024;

function transcriptFilePath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

async function statTranscriptBytes(
  profile: string,
  nativeId: string,
  onError?: (stage: string, error: unknown) => void,
): Promise<number> {
  try {
    const info = await stat(transcriptFilePath(profile, nativeId));
    return info.isFile() ? info.size : 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      onError?.('turn-lifecycle-stat', error);
    }
    return 0;
  }
}

/**
 * Parse only the first `byteLimit` bytes of an append-only transcript file to
 * establish the exact historical turn watermark present at cold start, without
 * relying on wall-clock timestamps or replaying newly appended turns.
 */
async function readTranscriptPrefixBaseline(
  profile: string,
  nativeId: string,
  byteLimit: number,
  onError?: (stage: string, error: unknown) => void,
): Promise<Pick<TranscriptSnapshot, 'messages' | 'ranges'> | undefined> {
  if (byteLimit <= 0) return emptySnapshot();
  const filePath = transcriptFilePath(profile, nativeId);
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      onError?.('turn-lifecycle-baseline', error);
    }
    return undefined;
  }
  try {
    const rows: RawTranscriptRow[] = [];
    const chunkSize = Math.min(BASELINE_READ_CHUNK_BYTES, byteLimit);
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    let pending = Buffer.alloc(0);

    const pushLine = (raw: Buffer) => {
      const len = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
      const line = raw.subarray(0, len).toString('utf8').trim();
      if (!line) return;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as RawTranscriptRow);
        }
      } catch (error) {
        onError?.('turn-lifecycle-baseline-parse', error);
      }
    };

    while (offset < byteLimit) {
      const toRead = Math.min(chunkSize, byteLimit - offset);
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      let nl = chunk.indexOf(0x0a, start);
      while (nl !== -1) {
        const lineBuf =
          pending.length > 0
            ? Buffer.concat([pending, chunk.subarray(start, nl)])
            : chunk.subarray(start, nl);
        pending = Buffer.alloc(0);
        pushLine(lineBuf);
        start = nl + 1;
        nl = chunk.indexOf(0x0a, start);
      }
      if (start < chunk.length) {
        pending =
          pending.length > 0
            ? Buffer.concat([pending, chunk.subarray(start)])
            : Buffer.from(chunk.subarray(start));
      }
    }
    if (pending.length > 0) pushLine(pending);
    return buildSnapshotFromRows(nativeId, rows, `baseline:${byteLimit}`, offset);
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
  const lifecycle = createAppTurnLifecycle({ now: deps.now });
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

          const prefixBytes = lifecycle.needsColdStartPrefixBaseline(nativeId, rawSnapshot.bytes);
          if (prefixBytes !== undefined) {
            const baseline = await readTranscriptPrefixBaseline(
              deps.profile,
              nativeId,
              prefixBytes,
              deps.onError,
            );
            if (baseline) lifecycle.seedSessionBaseline(nativeId, baseline);
          }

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
    const startedAtMs = (deps.now ?? Date.now)();
    const entries = new Map<string, ColdStartSessionBaseline>();
    const sizes = await mapWithConcurrency(sessions, STAT_CONCURRENCY, (session) =>
      statTranscriptBytes(deps.profile, session.nativeId, deps.onError),
    );
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      entries.set(session.nativeId, {
        updatedAtMs: parseTimestampMs(session.updatedAt),
        initiallyActive:
          session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          session.notFullyIdle === true ||
          isNativeStatusActive(session.nativeStatus),
        initialBytes: sizes[i] ?? 0,
      });
    }
    lifecycle.seedColdStartBaselines(entries, startedAtMs);
    baselineSeeded = true;
  }

  function prepareSendBaseline(
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ): void {
    bumpGeneration(nativeId);
    lifecycle.seedSessionBaseline(nativeId, baseSnapshot);
  }

  function prepareCreateBaseline(nativeId: string): void {
    bumpGeneration(nativeId);
    lifecycle.seedSessionBaseline(nativeId, emptySnapshot());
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

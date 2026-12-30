import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  PierError,
  type Access,
  type ActivityWaitItem,
  type Adapter,
  type HistoryObservationRequest,
  type HistoryRequest,
  type NativeChange,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeSession,
  type NativeStreamUpdate,
  type NativeToolBody,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type ToolBodyRef,
  type TurnDelivery,
} from '@ai-pier/core';
import {
  createAgyAppBridgeClient,
  createBridgeHealthTracker,
  defaultBridgeSocketPath,
  settleHealthWithin,
  type AgyAppBridge,
} from './app-bridge.ts';
import { type AgyWritersChecker } from './locks.ts';
import { acquirePresenceProfile, queryAppPresenceWriters } from './presence-snapshot.ts';
import {
  buildAgyProseDetail,
  buildHistoryPage,
  listActiveChildSummaries,
  listStoredSessions,
  lookupStoredSession,
  mapWithConcurrency,
  readAgyProseTranscript,
  readStoredImage,
  type ActiveChildSummary,
  type InternalDetailReadOptions,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { groupChildrenByParent, resolveSessionWaitItems } from './wait-tracker.ts';
import {
  attachTailBeforeCursor,
  readRecentOrFullSnapshot,
  withResolvedTailCursor,
} from './transcript-tail-reader.ts';
import {
  resolveDetailProjection,
  resolveFastOrFullToolBody,
  startFastDetailReads,
} from './transcript-observe-reader.ts';
import { observeAgyFiles } from './watch.ts';
import { createAppModelCache, mergeAppModels } from './app-models.ts';
import { type AgyModelReadOptions } from './model-cache.ts';
import { canonicalPath } from './app-input.ts';
import { createAppCreationHandlers } from './app-create.ts';
import { createAppOverlay, isNativeSessionRunning } from './app-overlay.ts';
import {
  APP_READ_ONLY_ACCESS,
  APP_READ_ONLY_REASON,
  appDiagnosticCode,
  buildAgyAppDetail,
  createAppSteerContextStore,
  createSummaryChangeTracker,
  waitSignatureFor,
} from './app-detail.ts';
import { executeAppSend } from './app-send.ts';
import { currentSelection } from './protocol.ts';
import { createAgyAppQuota, type AgyAppQuotaHooks } from './app-quota.ts';
import { createAppTurnObserver } from './app-turn-observer.ts';
import { agyAppQuotaAttribution } from './quota-attribution.ts';
export { resolveAppModelSlug } from './app-models.ts';
const diagnostics = channel('ai-pier.agy-app.observation');
const DETAIL_HEALTH_WAIT_MS = 40;
const diagnosticCode = appDiagnosticCode;

export interface AgyAppOptions extends AgyAppQuotaHooks {
  providers?: import('@ai-pier/core').SessionProviderResolver;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  executable?: string;
  bridge?: AgyAppBridge;
  bridgeSocket?: string;
  sidecarId?: string;
  allowCreate?: boolean;
  listModels?: () => Promise<ReplyModels>;
  checkWriters?: (profile: string, nativeIds: readonly string[]) => Promise<Set<string>>;
  watchFiles?: boolean;
  now?: () => number;
}

export interface AgyAppAdapter extends Adapter {
  readonly boundCwd: string | undefined;
}

export function createAgyAppAdapter(options: AgyAppOptions = {}): AgyAppAdapter {
  const env = options.env ?? process.env;
  const executable = options.executable ?? 'agy';
  const profile = resolve(
    options.profile ?? env.PIER_AGY_APP_HOME ?? join(homedir(), '.gemini', 'antigravity'),
  );
  const socketPath = resolve(
    options.bridgeSocket ??
      env.PIER_AGY_APP_BRIDGE_SOCKET ??
      defaultBridgeSocketPath(profile, options.sidecarId),
  );
  const sidecarUploadDir = join(dirname(socketPath), 'uploads');
  const bridge = options.bridge ?? createAgyAppBridgeClient(socketPath);
  // Always mount dynamic create/createModels unless explicitly disabled via allowCreate: false.
  // Bridge availability is probed live on demand so launching Antigravity App after the
  // daemon/broker starts works immediately without a restart.
  const enableCreate = options.allowCreate ?? true;
  const releasePresence = acquirePresenceProfile(profile);
  const checkWriters: AgyWritersChecker = options.checkWriters
    ? (p, ids) => options.checkWriters!(p, ids)
    : queryAppPresenceWriters;
  const quota = createAgyAppQuota({
    ...options,
    profile,
    executable,
    env,
    resolveModels: async () => {
      if (options.listModels) return (await options.listModels()).models;
      const cached = modelCache.peek();
      void modelCache.read({ refresh: false }).catch((error: unknown) => {
        diagnostics.publish({ stage: 'quota-models', code: diagnosticCode(error) });
      });
      return cached?.models;
    },
  });
  const listeners = new Set<(hint: NativeChange) => void>();
  const fileWatchers = new Set<() => void>();
  let closed = false;
  const {
    enqueuePendingTurn,
    hasActivePendingTurn,
    applyOverlay,
    activityFor,
    snapshotFor,
    clear,
  } = createAppOverlay(profile, { now: options.now });
  const createdSessions = new Map<string, StoredSession>();
  const steerContexts = createAppSteerContextStore();
  const summaryTracker = createSummaryChangeTracker();
  let reconcilingSummary = false;
  let summaryPending = false;
  const healthTracker = createBridgeHealthTracker(bridge, enableCreate, canonicalPath);
  const modelCache = createAppModelCache({
    executable,
    env,
    onError: (error) => diagnostics.publish({ stage: 'models', code: diagnosticCode(error) }),
  });

  const publish = (hint: NativeChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch (error) {
        diagnostics.publish({ stage: 'listener', code: diagnosticCode(error) });
      }
    }
  };

  async function lookupObservedSession(nativeId: string): Promise<StoredSession | undefined> {
    const stored = await lookupStoredSession(profile, nativeId);
    if (stored) {
      createdSessions.delete(nativeId);
      return stored;
    }
    return createdSessions.get(nativeId);
  }

  const turnObserver = createAppTurnObserver({
    profile,
    now: options.now,
    hasListeners: () => listeners.size > 0,
    isClosed: () => closed,
    publish,
    lookupSession: lookupObservedSession,
    checkWriters,
    waitingForSession,
    hasActivePendingTurn,
    applyOverlay,
    activityFor,
    onError: (stage, error) => diagnostics.publish({ stage, code: diagnosticCode(error) }),
  });

  async function loadActiveChildren(): Promise<Map<string, ActiveChildSummary[]>> {
    try {
      return groupChildrenByParent(await listActiveChildSummaries(profile));
    } catch (error) {
      diagnostics.publish({ stage: 'wait-children', code: diagnosticCode(error) });
      return new Map();
    }
  }

  function waitingForSession(
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ): Promise<ActivityWaitItem[]> {
    // Do NOT pass daemon-level `heldAgyAppWriters` as `hasActiveWriter`: while the
    // Antigravity Desktop daemon is alive it marks every session, which would
    // resurrect historical zombie tasks across idle chats. Rely on DB state,
    // overlay pendingTurns, and transcript-newer-than-summary staleness detection.
    return resolveSessionWaitItems(profile, session, {
      hasManagedActiveTurn: hasActivePendingTurn(session.nativeId, isRunning),
      ...(activeChildren !== undefined && { activeChildren }),
      onError: (stage, error) => diagnostics.publish({ stage, code: diagnosticCode(error) }),
    });
  }

  async function reconcileSummaryChanges(): Promise<void> {
    if (reconcilingSummary) {
      summaryPending = true;
      return;
    }
    reconcilingSummary = true;
    try {
      do {
        summaryPending = false;
        const stored = await listStoredSessions(profile);
        if (!stored) continue;
        if (!turnObserver.hasColdStartBaseline()) {
          await turnObserver.seedColdStart(stored);
        } else {
          const liveIds = new Set(stored.map((s) => s.nativeId));
          for (const createdId of createdSessions.keys()) liveIds.add(createdId);
          turnObserver.pruneKnownSessions(liveIds, (id) => existsSync(join(profile, 'brain', id)));
        }
        const children = await loadActiveChildren();
        const waitByParent = new Map(
          [...children].map(([parentId, rows]) => [parentId, waitSignatureFor(rows)]),
        );
        for (const nativeId of summaryTracker.record(stored, waitByParent)) {
          turnObserver.handleSummaryChanged(nativeId);
        }
      } while (summaryPending);
    } finally {
      reconcilingSummary = false;
    }
  }

  async function requireSession(nativeId: string): Promise<StoredSession> {
    const session = await lookupObservedSession(nativeId);
    if (session) return session;
    throw new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }

  async function discoverModels(
    fallbackSlug?: string,
    readOptions?: AgyModelReadOptions,
  ): Promise<ReplyModels> {
    const cliCatalog = options.listModels
      ? await options.listModels()
      : await modelCache.read(readOptions).catch((error) => {
          diagnostics.publish({ stage: 'models', code: diagnosticCode(error) });
          return undefined;
        });
    return quota.annotateCatalog(mergeAppModels(cliCatalog, fallbackSlug));
  }

  async function readDetail(
    nativeId: string,
    selection?: InternalDetailReadOptions | { observe: HistoryObservationRequest },
  ): Promise<NativeObservation> {
    const bypassCache =
      selection && !('observe' in selection) ? selection.bypassCache === true : false;
    const isObserve = Boolean(selection && 'observe' in selection);
    const session = await requireSession(nativeId);
    // Start health probe, writer check, and bounded history/observe reads in parallel
    // so a slow Sidecar health probe never stalls transcript reading.
    const healthPromise = healthTracker.probe();
    const writersPromise = checkWriters(
      profile,
      [nativeId],
      bypassCache ? { fresh: true } : undefined,
    );
    const { tailPromise, observeTailPromise } = startFastDetailReads(
      profile,
      nativeId,
      selection,
      true,
    );
    const writers = await writersPromise;
    const isRunning = isNativeSessionRunning(session, writers);
    const hasPending = hasActivePendingTurn(nativeId, isRunning);
    const [tail, observeTail, waiting] = await Promise.all([
      hasPending ? undefined : tailPromise,
      hasPending ? undefined : observeTailPromise,
      waitingForSession(session, undefined, isRunning),
    ]);
    const {
      snapshot: resolvedSnapshot,
      page,
      observation,
      activity: currentActivity,
      totalTurnCount,
    } = await resolveDetailProjection({
      nativeId,
      selection,
      tail,
      observeTail,
      // Evaluate activity AFTER overlay/snapshot settles flushed pendingTurns.
      resolveActivity: () => activityFor(session, writers, waiting),
      transformSnapshot: (snap) => applyOverlay(nativeId, snap, { isRunning }),
      loadFullSnapshot: () => snapshotFor(nativeId, { isRunning, bypassCache }),
    });
    steerContexts.record(nativeId, resolvedSnapshot, totalTurnCount);

    if (isObserve && listeners.size > 0) await turnObserver.reconcileNow(nativeId);
    const health = await settleHealthWithin(healthPromise, DETAIL_HEALTH_WAIT_MS);
    const access: Access = health?.canSend ? { mode: 'reply' } : APP_READ_ONLY_ACCESS;
    const knownModels = mergeAppModels(modelCache.peek(), resolvedSnapshot.lastReplyModel).models;
    const replySelection = resolvedSnapshot.lastReplyModel
      ? currentSelection(knownModels, resolvedSnapshot.lastReplyModel)
      : undefined;

    const detail = buildAgyAppDetail({
      session,
      access,
      activity: currentActivity,
      page: attachTailBeforeCursor(nativeId, page, tail),
      snapshot: resolvedSnapshot,
      replySelection,
    });
    return { detail, ...(observation && { history: observation }) };
  }

  const adapter: AgyAppAdapter = {
    agent: 'agy-app',
    get boundCwd(): string | undefined {
      return healthTracker.boundCwd;
    },
    quotaCapabilities: quota.quotaCapabilities,
    quotaScope: quota.quotaScope,
    readQuota: quota.readQuota,
    sessionProvider: (nativeId) => options.providers?.assigned(nativeId),
    readQuotaAttribution: async (nativeId) => {
      const assigned = options.providers?.assigned(nativeId);
      if (assigned && assigned !== 'native') {
        return { channel: 'unknown', reason: 'conflict', observedAt: new Date().toISOString() };
      }
      return agyAppQuotaAttribution(quota.verifiedUnifiedScope());
    },
    supportsTurnDelivery: true,
    supportsImageInput: true,
    async list() {
      const [rawStored] = await Promise.all([
        listStoredSessions(profile),
        enableCreate ? healthTracker.probe() : Promise.resolve(undefined),
      ]);
      const stored = rawStored ?? [];
      const childrenByParent = await loadActiveChildren();
      const seen = new Set(stored.map((s) => s.nativeId));
      const merged = [...stored];
      for (const [id, created] of createdSessions) {
        if (seen.has(id)) {
          createdSessions.delete(id);
        } else {
          merged.push(created);
        }
      }
      const writers = await checkWriters(
        profile,
        merged.map((s) => s.nativeId),
      );
      return mapWithConcurrency(merged, 2, async (session): Promise<NativeSession> => {
        const isRunning = isNativeSessionRunning(session, writers);
        if (hasActivePendingTurn(session.nativeId, isRunning)) {
          await snapshotFor(session.nativeId, { isRunning });
        }
        const waiting = await waitingForSession(
          session,
          childrenByParent.get(session.nativeId) ?? [],
          isRunning,
        );
        return {
          nativeId: session.nativeId,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          activity: activityFor(session, writers, waiting),
        };
      });
    },
    async locate(nativeId: string) {
      const session = await requireSession(nativeId);
      return { nativeId: session.nativeId, cwd: session.cwd };
    },
    async lookup(nativeId: string) {
      const session = await requireSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      const isRunning = isNativeSessionRunning(session, writers);
      if (hasActivePendingTurn(session.nativeId, isRunning)) {
        await snapshotFor(session.nativeId, { isRunning });
      }
      const waiting = await waitingForSession(session, undefined, isRunning);
      return {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: activityFor(session, writers, waiting),
      };
    },
    // The App DB/transcript and Sidecar bridge expose no per-session execution
    // permission tier (only model/title/text); do not derive one from a global
    // permission preset, since that could escalate cross-runtime inheritance.
    // replySelection.permissionMode therefore stays undefined for cold app sessions.
    async read(nativeId: string, readOptions?: InternalDetailReadOptions) {
      if (readOptions?.proseOnly && readOptions?.bypassCache) {
        const session = await requireSession(nativeId);
        const healthPromise = healthTracker.probe();
        const writersPromise = checkWriters(profile, [nativeId], { fresh: true });
        const [writers, prose] = await Promise.all([
          writersPromise,
          readAgyProseTranscript(profile, nativeId, { recentTurns: readOptions.recentTurns }),
        ]);
        const isRunning = isNativeSessionRunning(session, writers);
        const [waiting, health] = await Promise.all([
          waitingForSession(session, undefined, isRunning),
          settleHealthWithin(healthPromise, DETAIL_HEALTH_WAIT_MS),
        ]);
        const activity = activityFor(session, writers, waiting);
        const access: Access = health?.canSend ? { mode: 'reply' } : APP_READ_ONLY_ACCESS;
        return buildAgyProseDetail({ session, access, activity, prose });
      }
      return (await readDetail(nativeId, readOptions)).detail;
    },
    async readObserved(nativeId: string, request: HistoryObservationRequest) {
      return readDetail(nativeId, { observe: request });
    },
    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      const session = await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return buildHistoryPage(
        { nativeId: session.nativeId, cwd: session.cwd },
        snapshot,
        withResolvedTailCursor(nativeId, request, snapshot),
      );
    },
    async readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
      const session = await requireSession(nativeId);
      return resolveFastOrFullToolBody({
        profile,
        source: { nativeId: session.nativeId, cwd: session.cwd },
        ref,
        allowFast: true,
        loadFullSnapshot: () => snapshotFor(nativeId),
      });
    },
    async readImage(nativeId: string, key: string): Promise<Uint8Array> {
      await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return readStoredImage(profile, nativeId, snapshot, key, [sidecarUploadDir]);
    },
    async replyModels(nativeId: string, readOptions?: AgyModelReadOptions): Promise<ReplyModels> {
      await requireSession(nativeId);
      const health = await healthTracker.probe(true);
      if (!health?.canSend) {
        throw new PierError('session_read_only', APP_READ_ONLY_REASON, 409);
      }
      const snapshot = await readRecentOrFullSnapshot(profile, nativeId, 2, () =>
        snapshotFor(nativeId),
      );
      return discoverModels(snapshot?.lastReplyModel, readOptions);
    },
    async send(
      nativeId: string,
      text: string,
      images?: readonly ReplyImage[],
      settings?: ReplySettings,
      context?: {
        requestId?: string;
        delivery?: TurnDelivery;
        onStream?: (update: NativeStreamUpdate) => void;
      },
    ): Promise<Receipt> {
      return executeAppSend(
        {
          profile,
          readOnlyReason: APP_READ_ONLY_REASON,
          bridge,
          now: options.now,
          hasListeners: () => listeners.size > 0,
          requireSession,
          probeHealth: (force) => healthTracker.probe(force),
          discoverModels,
          peekSteerContext: steerContexts.peek,
          recordObservedSnapshot: steerContexts.record,
          recordSubmittedModel: steerContexts.recordSubmittedModel,
          enqueuePendingTurn,
          prepareSendBaseline: (id, snap, isFull) =>
            turnObserver.prepareSendBaseline(id, snap, isFull),
          reconcileNow: (id) => turnObserver.reconcileNow(id),
          notifySubmitted: (id) => turnObserver.notifySubmitted(id),
        },
        nativeId,
        text,
        images,
        settings,
        context,
      );
    },
    async observe(listener: (hint: NativeChange) => void) {
      listeners.add(listener);
      if (!summaryTracker.initialized || !turnObserver.hasColdStartBaseline()) {
        const initial = await listStoredSessions(profile).catch((error: unknown) => {
          diagnostics.publish({ stage: 'observe-init', code: diagnosticCode(error) });
          return undefined;
        });
        if (initial !== undefined) {
          if (!summaryTracker.initialized) {
            const children = await loadActiveChildren();
            const waitByParent = new Map(
              [...children].map(([parentId, rows]) => [parentId, waitSignatureFor(rows)]),
            );
            summaryTracker.record(initial, waitByParent);
          }
          if (!turnObserver.hasColdStartBaseline()) {
            await turnObserver.seedColdStart(initial);
          }
        }
      }
      let stopFiles: (() => void) | undefined;
      if (options.watchFiles !== false) {
        try {
          stopFiles = await observeAgyFiles(profile, turnObserver.handleObservedFileChange, {
            onSummaryChange: () => {
              void reconcileSummaryChanges();
            },
          });
          if (stopFiles) fileWatchers.add(stopFiles);
        } catch (error) {
          diagnostics.publish({ stage: 'watch', code: diagnosticCode(error) });
        }
      }
      return () => {
        listeners.delete(listener);
        if (stopFiles) {
          fileWatchers.delete(stopFiles);
          stopFiles();
        }
      };
    },
    async close() {
      closed = true;
      healthTracker.close();
      listeners.clear();
      for (const stop of fileWatchers) {
        try {
          stop();
        } catch (error) {
          diagnostics.publish({ stage: 'watch-close', code: diagnosticCode(error) });
        }
      }
      fileWatchers.clear();
      turnObserver.clear();
      modelCache.clear();
      clear();
      createdSessions.clear();
      steerContexts.clear();
      releasePresence();
    },
  };

  if (enableCreate) {
    const { createModels, create } = createAppCreationHandlers({
      bridge,
      sidecarUploadDir,
      now: options.now,
      probeHealth: (force) => healthTracker.probe(force),
      discoverModels,
      createdSessions,
      enqueuePendingTurn,
      prepareCreateBaseline: (nativeId) => turnObserver.prepareCreateBaseline(nativeId),
      notifySubmitted: (nativeId) => turnObserver.notifySubmitted(nativeId),
      onError: (stage, error) => diagnostics.publish({ stage, code: diagnosticCode(error) }),
    });
    adapter.createModels = createModels;
    adapter.create = create;
  }

  return adapter;
}

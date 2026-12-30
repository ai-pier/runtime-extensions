import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  PierError,
  nativeIdPattern,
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
  type AgyAppBridge,
} from './app-bridge.ts';
import { heldAgyAppWriters } from './locks.ts';
import {
  buildAgyProseDetail,
  buildHistoryPage,
  formatPromptWithImagePaths,
  listActiveChildSummaries,
  listStoredSessions,
  lookupStoredSession,
  mapWithConcurrency,
  readAgyProseTranscript,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  type ActiveChildSummary,
  type InternalDetailReadOptions,
  type StoredSession,
} from './store.ts';
import { groupChildrenByParent, resolveSessionWaitItems } from './wait-tracker.ts';
import { projectAgySnapshot } from './progress.ts';
import {
  attachTailBeforeCursor,
  readRecentOrFullSnapshot,
  tryReadRecentTailWindow,
  withResolvedTailCursor,
} from './transcript-tail-reader.ts';
import { observeAgyFiles } from './watch.ts';

import { createAppModelCache, mergeAppModels, resolveAppModelSlug } from './app-models.ts';
import { type AgyModelReadOptions } from './model-cache.ts';
import {
  canonicalPath,
  cleanupSavedUploads,
  saveUploadedImages,
  type SavedUpload,
} from './app-input.ts';
import { createAppCreationHandlers } from './app-create.ts';
import { createAppOverlay, emptySnapshot, isNativeSessionRunning } from './app-overlay.ts';
import {
  assertSupportedAppDelivery,
  buildAgyAppDetail,
  createSummaryChangeTracker,
  waitSignatureFor,
} from './app-detail.ts';
import { createAgyAppQuota, type AgyAppQuotaHooks } from './app-quota.ts';
import { createAppTurnObserver } from './app-turn-observer.ts';
import { agyAppQuotaAttribution } from './quota-attribution.ts';
export { resolveAppModelSlug } from './app-models.ts';
const diagnostics = channel('ai-pier.agy-app.observation');
const readOnlyReason = '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';
const readOnlyAccess: Access = { mode: 'read-only', reason: readOnlyReason };

function diagnosticCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'unavailable';
}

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
  const checkWriters = options.checkWriters ?? heldAgyAppWriters;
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
    const session = await requireSession(nativeId);
    const [writers, health] = await Promise.all([
      checkWriters(profile, [nativeId]),
      healthTracker.probe(),
    ]);
    const isRunning = isNativeSessionRunning(session, writers);
    const hasPending = hasActivePendingTurn(nativeId, isRunning);
    const tail = await tryReadRecentTailWindow(profile, nativeId, selection, !hasPending);
    const snapshot =
      tail?.snapshot ??
      (hasPending ? await snapshotFor(nativeId, { isRunning, bypassCache }) : undefined);
    const [resolvedSnapshot, waiting] = await Promise.all([
      snapshot ?? snapshotFor(nativeId, { isRunning, bypassCache }),
      waitingForSession(session, undefined, isRunning),
    ]);
    const activity = activityFor(session, writers, waiting);
    if (selection && 'observe' in selection && listeners.size > 0) {
      await turnObserver.reconcileNow(nativeId);
    }
    const access: Access = health?.canSend ? { mode: 'reply' } : readOnlyAccess;
    const {
      page,
      observation,
      activity: currentActivity,
    } = projectAgySnapshot(nativeId, resolvedSnapshot, activity, selection);

    const detail = buildAgyAppDetail({
      session,
      access,
      activity: currentActivity,
      page: attachTailBeforeCursor(nativeId, page, tail),
      snapshot: resolvedSnapshot,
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
        const [writers, health] = await Promise.all([
          checkWriters(profile, [nativeId]),
          healthTracker.probe(),
        ]);
        const isRunning = isNativeSessionRunning(session, writers);
        const [prose, waiting] = await Promise.all([
          readAgyProseTranscript(profile, nativeId, { recentTurns: readOptions.recentTurns }),
          waitingForSession(session, undefined, isRunning),
        ]);
        const activity = activityFor(session, writers, waiting);
        const access: Access = health?.canSend ? { mode: 'reply' } : readOnlyAccess;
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
      const snapshot = await snapshotFor(nativeId);
      return resolveStoredToolBody({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, ref);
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
        throw new PierError('session_read_only', readOnlyReason, 409);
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
      const { isSteer } = assertSupportedAppDelivery(context?.delivery);
      await requireSession(nativeId);
      const health = await healthTracker.probe(true);
      if (!health?.canSend) {
        throw new PierError('session_read_only', readOnlyReason, 409);
      }
      const snapshot =
        (await readRecentOrFullSnapshot(profile, nativeId, 2, () =>
          readTranscriptSnapshot(profile, nativeId),
        )) ?? emptySnapshot();
      const hasImages = Boolean(images?.length);
      let model: string | undefined;
      if (!isSteer && settings && (settings.model || settings.effort || settings.permissionMode)) {
        const catalog = await discoverModels(snapshot.lastReplyModel);
        model = resolveAppModelSlug(catalog, settings, hasImages);
      }
      let saved: SavedUpload[] = [];
      if (hasImages) {
        if (!nativeIdPattern.test(nativeId) || basename(nativeId) !== nativeId) {
          throw new PierError('invalid_request', '目标会话标识无效。', 400);
        }
        saved = await saveUploadedImages(
          join(profile, 'brain', nativeId, '.user_uploaded'),
          images!,
        );
      }
      const payloadText = formatPromptWithImagePaths(
        text,
        saved.map((item) => item.path),
      );
      // Preserve any authoritative cold-start watermark and flush unconsumed prior
      // desktop turns BEFORE calling bridge.send() so S2 -> C2 -> S4 -> C4 stays
      // strictly ordered even if bridge.send() flushes slowly or quickly.
      if (!isSteer) {
        turnObserver.prepareSendBaseline(nativeId, snapshot);
        if (listeners.size > 0) {
          await turnObserver.reconcileNow(nativeId);
        }
      }
      let receipt: { conversationId: string };
      try {
        receipt = await bridge.send({
          conversationId: nativeId,
          text: payloadText,
          ...(model && { model }),
        });
      } catch (error) {
        await cleanupSavedUploads(saved);
        throw error;
      }
      const now = new Date((options.now ?? Date.now)()).toISOString();
      enqueuePendingTurn(nativeId, {
        baseTurnCount: snapshot.ranges.length,
        baseMessageCount: snapshot.messages.length,
        turnId: `pending-${randomUUID().slice(0, 8)}`,
        ...(context?.requestId && { requestId: context.requestId }),
        text,
        uploadedImages: saved,
        startedAt: now,
      });
      turnObserver.notifySubmitted(nativeId);
      return {
        nativeId: receipt.conversationId,
        ...(context?.requestId && { clientMessageId: context.requestId }),
      };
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

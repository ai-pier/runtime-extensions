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
  type DetailReadOptions,
  type HistoryObservationRequest,
  type HistoryRequest,
  type NativeChange,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeSession,
  type NativeToolBody,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type ToolBodyRef,
} from '@ai-pier/core';
import {
  createAgyAppBridgeClient,
  createBridgeHealthTracker,
  defaultBridgeSocketPath,
  type AgyAppBridge,
} from './app-bridge.ts';
import { heldAgyAppWriters } from './locks.ts';
import {
  buildHistoryPage,
  formatPromptWithImagePaths,
  listActiveChildSummaries,
  listStoredSessions,
  lookupStoredSession,
  mapWithConcurrency,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  type ActiveChildSummary,
  type StoredSession,
} from './store.ts';
import { groupChildrenByParent, resolveSessionWaitItems } from './wait-tracker.ts';
import { projectAgySnapshot } from './progress.ts';
import { observeAgyFiles } from './watch.ts';

import { createAppModelCache, mergeAppModels, resolveAppModelSlug } from './app-models.ts';
import { type AgyModelReadOptions } from './model-cache.ts';
import {
  assertDirectoryWithinProject,
  canonicalPath,
  cleanupSavedUploads,
  saveUploadedImages,
  type SavedUpload,
} from './app-input.ts';
import { createAppOverlay, emptySnapshot } from './app-overlay.ts';
import { createAgyAppQuota, type AgyAppQuotaHooks } from './app-quota.ts';
import { agyAppQuotaAttribution } from './quota-attribution.ts';
export { resolveAppModelSlug } from './app-models.ts';
const diagnostics = channel('ai-pier.agy-app.observation');
const readOnlyReason = '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';
const readOnlyAccess: Access = { mode: 'read-only', reason: readOnlyReason };
const pendingTurnTtlMs = 15_000;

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
  const enableCreate =
    options.allowCreate ??
    (options.bridge !== undefined ||
      options.bridgeSocket !== undefined ||
      env.PIER_AGY_APP_BRIDGE_SOCKET !== undefined ||
      env.PIER_AGY_APP_ALLOW_CREATE === '1' ||
      existsSync(socketPath));
  const checkWriters = options.checkWriters ?? heldAgyAppWriters;
  const quota = createAgyAppQuota({
    ...options,
    profile,
    executable,
    env,
    resolveModels: async () => (await discoverModels(undefined, { refresh: false })).models,
  });
  const listeners = new Set<(hint: NativeChange) => void>();
  const { getOverlay, hasActivePendingTurn, activityFor, snapshotFor, clear } =
    createAppOverlay(profile);
  const createdSessions = new Map<string, StoredSession>();
  const summarySignatures = new Map<string, string>();
  const waitSignatures = new Map<string, string>();
  let summaryInitialized = false;
  let reconcilingSummary = false;
  let summaryPending = false;
  const healthTracker = createBridgeHealthTracker(bridge, enableCreate, canonicalPath);
  const modelCache = createAppModelCache({
    executable,
    env,
    onError: (error) => diagnostics.publish({ stage: 'models', code: diagnosticCode(error) }),
  });

  function summarySignature(session: StoredSession): string {
    return [
      session.nativeStatus ?? '',
      session.notFullyIdle ? '1' : '0',
      session.updatedAt,
      session.title,
    ].join('\0');
  }

  function waitSignatureFor(children: readonly ActiveChildSummary[]): string {
    return children
      .map((child) => `${child.id}:${child.status}:${child.notFullyIdle ? 1 : 0}`)
      .sort()
      .join('|');
  }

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
  ): Promise<ActivityWaitItem[]> {
    // Do NOT pass daemon-level `heldAgyAppWriters` as `hasActiveWriter`: while the
    // Antigravity Desktop daemon is alive it marks every session, which would
    // resurrect historical zombie tasks across idle chats. Rely on DB state,
    // overlay pendingTurn, and transcript-newer-than-summary staleness detection.
    return resolveSessionWaitItems(profile, session, {
      hasManagedActiveTurn: hasActivePendingTurn(session.nativeId),
      ...(activeChildren !== undefined && { activeChildren }),
      onError: (stage, error) => diagnostics.publish({ stage, code: diagnosticCode(error) }),
    });
  }

  function recordSummarySnapshot(
    sessions: readonly StoredSession[],
    waitByParent?: ReadonlyMap<string, string>,
  ): string[] {
    const changed: string[] = [];
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.nativeId);
      const next = summarySignature(session);
      const prev = summarySignatures.get(session.nativeId);
      const nextWait = waitByParent?.get(session.nativeId) ?? '';
      const prevWait = waitSignatures.get(session.nativeId) ?? '';
      if (summaryInitialized && (prev !== next || (waitByParent && prevWait !== nextWait))) {
        changed.push(session.nativeId);
      }
      summarySignatures.set(session.nativeId, next);
      waitSignatures.set(session.nativeId, nextWait);
    }
    for (const id of [...summarySignatures.keys()]) {
      if (!seen.has(id)) {
        summarySignatures.delete(id);
        waitSignatures.delete(id);
        if (summaryInitialized) changed.push(id);
      }
    }
    summaryInitialized = true;
    return changed;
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
        const children = await loadActiveChildren();
        const waitByParent = new Map(
          [...children].map(([parentId, rows]) => [parentId, waitSignatureFor(rows)]),
        );
        for (const nativeId of recordSummarySnapshot(stored, waitByParent)) {
          publish({ nativeId, scope: 'session' });
        }
      } while (summaryPending);
    } finally {
      reconcilingSummary = false;
    }
  }

  const publish = (hint: NativeChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch {
        // Ignore observer listener errors.
      }
    }
  };

  async function requireSession(nativeId: string): Promise<StoredSession> {
    const stored = await lookupStoredSession(profile, nativeId);
    if (stored) {
      createdSessions.delete(nativeId);
      return stored;
    }
    const created = createdSessions.get(nativeId);
    if (created) return created;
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
    selection?: DetailReadOptions | { observe: HistoryObservationRequest },
  ): Promise<NativeObservation> {
    const session = await requireSession(nativeId);
    const [snapshot, writers, health, waiting] = await Promise.all([
      snapshotFor(nativeId),
      checkWriters(profile, [nativeId]),
      healthTracker.probe(),
      waitingForSession(session),
    ]);
    const activity = activityFor(session, writers, waiting);
    const access: Access = health?.canSend ? { mode: 'reply' } : readOnlyAccess;
    const {
      page,
      observation,
      activity: currentActivity,
    } = projectAgySnapshot(nativeId, snapshot, activity, selection);

    const detail: NativeDetail = {
      session: {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: currentActivity,
      },
      access,
      ...(access.mode === 'reply' && { canConfigureReply: true }),
      ...page,
      ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
    };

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
    supportsImageInput: true,
    async list() {
      const [rawStored] = await Promise.all([
        listStoredSessions(profile),
        enableCreate ? healthTracker.probe() : Promise.resolve(undefined),
      ]);
      const stored = rawStored ?? [];
      const childrenByParent = await loadActiveChildren();
      const waitByParent = new Map(
        [...childrenByParent].map(([parentId, rows]) => [parentId, waitSignatureFor(rows)]),
      );
      recordSummarySnapshot(stored, waitByParent);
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
        const waiting = await waitingForSession(
          session,
          childrenByParent.get(session.nativeId) ?? [],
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
      const [writers, waiting] = await Promise.all([
        checkWriters(profile, [nativeId]),
        waitingForSession(session),
      ]);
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
    async read(nativeId: string, readOptions?: DetailReadOptions) {
      return (await readDetail(nativeId, readOptions)).detail;
    },
    async readObserved(nativeId: string, request: HistoryObservationRequest) {
      return readDetail(nativeId, { observe: request });
    },
    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      const session = await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return buildHistoryPage({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, request);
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
      const snapshot = await snapshotFor(nativeId);
      return discoverModels(snapshot.lastReplyModel, readOptions);
    },
    async send(
      nativeId: string,
      text: string,
      images?: readonly ReplyImage[],
      settings?: ReplySettings,
      context?: { requestId?: string },
    ): Promise<Receipt> {
      await requireSession(nativeId);
      const health = await healthTracker.probe(true);
      if (!health?.canSend) {
        throw new PierError('session_read_only', readOnlyReason, 409);
      }
      const snapshot = (await readTranscriptSnapshot(profile, nativeId)) ?? emptySnapshot();
      const hasImages = Boolean(images?.length);
      let model: string | undefined;
      if (settings && (settings.model || settings.effort || settings.permissionMode)) {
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
      const now = new Date().toISOString();
      const overlay = getOverlay(nativeId);
      const baseTurnCount = snapshot.ranges.length;
      if (context?.requestId) {
        overlay.submittedRequests.set(baseTurnCount, context.requestId);
      }
      overlay.pendingTurn = {
        baseTurnCount,
        turnId: `pending-${randomUUID().slice(0, 8)}`,
        ...(context?.requestId && { requestId: context.requestId }),
        text,
        uploadedImages: saved,
        startedAt: now,
        expiresAt: Date.now() + pendingTurnTtlMs,
      };
      publish({ nativeId, scope: 'messages' });
      publish({ nativeId, scope: 'session' });
      return {
        nativeId: receipt.conversationId,
        ...(context?.requestId && { clientMessageId: context.requestId }),
      };
    },
    async observe(listener: (hint: NativeChange) => void) {
      listeners.add(listener);
      if (!summaryInitialized) {
        const initial = await listStoredSessions(profile).catch(() => undefined);
        if (initial) recordSummarySnapshot(initial);
      }
      let stopFiles: (() => void) | undefined;
      if (options.watchFiles !== false) {
        try {
          stopFiles = await observeAgyFiles(profile, publish, {
            onSummaryChange: () => {
              void reconcileSummaryChanges();
            },
          });
        } catch (error) {
          diagnostics.publish({ stage: 'watch', code: diagnosticCode(error) });
        }
      }
      return () => {
        listeners.delete(listener);
        stopFiles?.();
      };
    },
    async close() {
      healthTracker.close();
      listeners.clear();
      modelCache.clear();
      clear();
      createdSessions.clear();
    },
  };

  if (enableCreate) {
    void healthTracker.probe().catch(() => {});
    adapter.createModels = async (_cwd: string, readOptions?: AgyModelReadOptions) => {
      const health = await healthTracker.probe(true);
      if (!health?.canCreate) {
        throw new PierError(
          'create_unavailable',
          'Antigravity App Sidecar 未就绪或未绑定 projectId，无法新建会话。',
          409,
        );
      }
      return discoverModels(undefined, readOptions);
    };

    adapter.create = async (
      cwd: string,
      text: string,
      images?: readonly ReplyImage[],
      settings?: ReplySettings,
      creation?: { requestId?: string },
    ): Promise<Receipt> => {
      const health = await healthTracker.probe(true);
      if (!health) {
        throw new PierError(
          'create_unavailable',
          'Antigravity App Sidecar 桥接未运行，无法新建会话。',
          409,
        );
      }
      if (!health.canCreate) {
        throw new PierError(
          'create_unavailable',
          'Antigravity App Sidecar 尚未绑定 projectId，请在 ~/.gemini/config/config.json 中配置。',
          409,
        );
      }
      const projectCwd = typeof health.projectCwd === 'string' ? health.projectCwd.trim() : '';
      const sessionCwd = projectCwd
        ? await assertDirectoryWithinProject(cwd, projectCwd)
        : await canonicalPath(cwd).catch(() => resolve(cwd));
      const hasImages = Boolean(images?.length);
      let model: string | undefined;
      if (settings && (settings.model || settings.effort || settings.permissionMode)) {
        const catalog = await discoverModels();
        model = resolveAppModelSlug(catalog, settings, hasImages);
      }
      const saved = hasImages ? await saveUploadedImages(sidecarUploadDir, images!) : [];
      const payloadText = formatPromptWithImagePaths(
        text,
        saved.map((item) => item.path),
      );
      let conversationId: string;
      try {
        ({ conversationId } = await bridge.create({
          text: payloadText,
          ...(model && { model }),
        }));
      } catch (error) {
        await cleanupSavedUploads(saved);
        throw error;
      }
      const now = new Date().toISOString();
      createdSessions.set(conversationId, {
        nativeId: conversationId,
        title: '',
        cwd: sessionCwd,
        updatedAt: now,
      });
      const overlay = getOverlay(conversationId);
      if (creation?.requestId) {
        overlay.submittedRequests.set(0, creation.requestId);
      }
      overlay.pendingTurn = {
        baseTurnCount: 0,
        turnId: `pending-${randomUUID().slice(0, 8)}`,
        ...(creation?.requestId && { requestId: creation.requestId }),
        text,
        uploadedImages: saved,
        startedAt: now,
        expiresAt: Date.now() + pendingTurnTtlMs,
      };
      publish({ nativeId: conversationId, scope: 'session' });
      publish({ nativeId: conversationId, scope: 'messages' });
      return {
        nativeId: conversationId,
        ...(creation?.requestId && { clientMessageId: creation.requestId }),
      };
    };
  }

  return adapter;
}

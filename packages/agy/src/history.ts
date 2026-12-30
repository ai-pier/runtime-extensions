import { LRUCache } from 'lru-cache';
import {
  PierError,
  normalizeWaiting,
  type Access,
  type Activity,
  type ActivityWaitItem,
  type Adapter,
  type CatalogScan,
  type HistoryObservationRequest,
  type HistoryRequest,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeSession,
  type NativeToolBody,
  type ReplyModels,
  type ToolBodyRef,
} from '@ai-pier/core';
import { agyFullAccessModeId, currentSelection, type AcpSessionUpdate } from './protocol.ts';
import { projectAgySnapshot } from './progress.ts';
import {
  attachTailBeforeCursor,
  tryReadRecentTailWindow,
  withResolvedTailCursor,
} from './transcript-tail-reader.ts';
import {
  buildAgyProseDetail,
  buildHistoryPage,
  listActiveChildSummaries,
  listStoredSessions,
  lookupStoredSession,
  mapWithConcurrency,
  mergeSnapshots,
  readAgyProseTranscript,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  slicePrefixSnapshot,
  type ActiveChildSummary,
  type InternalDetailReadOptions,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { createHistoryRpc } from './history-rpc.ts';
import { groupChildrenByParent, resolveSessionWaitItems } from './wait-tracker.ts';
import { agyExecutablePresent } from './cli-presence.ts';
import { type AgyWritersChecker } from './locks.ts';
import { resolveAgySessionAccess, type ForkCapability } from './fork-capability.ts';
import { type AgyRpc } from './transport.ts';
import type { AgyModelReadOptions } from './model-cache.ts';
import {
  type ManagedSession,
  type AgyOptions,
  type RunReadOnlyRpc,
  type RecordAcpModels,
  type ChangePublisher,
  diagnostics,
  reconcilePendingApprovals,
} from './session.ts';
import { applySubmittedRequestIds } from './turns.ts';

interface HistoryContext {
  options: AgyOptions;
  profile: string;
  checkWriters: AgyWritersChecker;
  managed: ReadonlyMap<string, ManagedSession>;
  replayCaptures: Map<string, AcpSessionUpdate[]>;
  isClosed: () => boolean;
  runReadOnlyRpc: RunReadOnlyRpc;
  tryLeaseRpc: (rpc: AgyRpc) => (() => void) | undefined;
  recordSessionOpen: (rpc: AgyRpc) => void;
  unloadSession: (entry: ManagedSession) => Promise<void>;
  recordAcpModels: RecordAcpModels;
  discoverModels: (model?: string, readOptions?: AgyModelReadOptions) => Promise<ReplyModels>;
  currentModels: () => ReplyModels | undefined;
  publish: ChangePublisher;
  forkCapability: ForkCapability;
}

export function createHistory({
  options,
  profile,
  checkWriters,
  managed,
  replayCaptures,
  isClosed,
  runReadOnlyRpc,
  tryLeaseRpc,
  recordSessionOpen,
  unloadSession,
  recordAcpModels,
  discoverModels,
  currentModels,
  publish,
  forkCapability,
}: HistoryContext) {
  const { mcp } = options;
  const inheritedPrefixes = new LRUCache<string, TranscriptSnapshot>({ max: 32 });
  const { listFromRpc, loadReplaySnapshot } = createHistoryRpc({
    mcp,
    managed,
    replayCaptures,
    runReadOnlyRpc,
    tryLeaseRpc,
    recordSessionOpen,
    unloadSession,
    recordAcpModels,
  });

  // Single convergence point for the approval projection: a request whose owning
  // transport is gone can never be answered, so drop it before any state is derived.
  function pruneStaleApprovals(entry?: ManagedSession) {
    if (!entry) return;
    const staleAt = reconcilePendingApprovals(entry);
    if (staleAt) publish({ nativeId: entry.nativeId, scope: 'session' });
  }

  async function resolveStoredOrRpcSession(nativeId: string): Promise<StoredSession> {
    const live = managed.get(nativeId);
    const stored = await lookupStoredSession(profile, nativeId);
    if (stored) {
      if (live) {
        return {
          ...stored,
          title: live.title || stored.title,
          cwd: stored.cwd || live.cwd,
          updatedAt: live.updatedAt > stored.updatedAt ? live.updatedAt : stored.updatedAt,
        };
      }
      return stored;
    }
    if (live) {
      return {
        nativeId: live.nativeId,
        title: live.title,
        cwd: live.cwd,
        updatedAt: live.updatedAt,
      };
    }
    if (options.rpc) {
      const list = await listFromRpc();
      const found = list.find((item) => item.nativeId === nativeId);
      if (found) return found;
    } else {
      // Fallback for un-indexed sessions (e.g. brand-new DB or un-imported legacy ACP sessions).
      try {
        const list = await listFromRpc();
        const found = list.find((item) => item.nativeId === nativeId);
        if (found) return found;
      } catch (error) {
        if (error instanceof PierError && error.code === 'session_not_found') throw error;
      }
    }
    throw new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }

  async function activityFor(
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ): Promise<Activity> {
    const waits = normalizeWaiting(waiting);
    const entry = managed.get(session.nativeId);
    pruneStaleApprovals(entry);
    if (entry?.pendingApprovals.size) {
      const oldest = [...entry.pendingApprovals.values()][0];
      return {
        state: 'waiting-approval',
        since: oldest.createdAt,
        ...(waits && { waiting: waits }),
      };
    }
    if (entry?.activeTurn) {
      if (entry.activeTurn.questions.size)
        return { state: 'waiting-input', ...(waits && { waiting: waits }) };
      return {
        state: 'running',
        since: entry.activeTurn.startedAt,
        ...(waits && { waiting: waits }),
      };
    }
    const mainRunning = session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING';
    if (writers.has(session.nativeId) && mainRunning) {
      return { state: 'running', ...(waits && { waiting: waits }) };
    }
    if (waits) return { state: 'idle', waiting: waits };
    // Ambiguous flag without concrete wait facts: an external writer may be
    // between intermediate replies. Preserve the running turn alignment.
    if (writers.has(session.nativeId) && session.notFullyIdle === true) {
      return { state: 'running' };
    }
    return { state: 'idle' };
  }

  function waitingForSession(
    session: StoredSession,
    hasActiveWriter: boolean,
    activeChildren?: readonly ActiveChildSummary[],
  ): Promise<ActivityWaitItem[]> {
    return resolveSessionWaitItems(profile, session, {
      hasActiveWriter,
      hasManagedActiveTurn: Boolean(managed.get(session.nativeId)?.activeTurn),
      ...(activeChildren !== undefined && { activeChildren }),
      onError: (stage, error) =>
        diagnostics.publish({
          stage,
          code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
        }),
    });
  }

  async function allChildGroups(): Promise<Map<string, ActiveChildSummary[]>> {
    try {
      return groupChildrenByParent(await listActiveChildSummaries(profile));
    } catch (error) {
      diagnostics.publish({
        stage: 'wait-children',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      return new Map();
    }
  }

  function steerTarget(entry?: ManagedSession) {
    if (isClosed() || !entry?.loaded || entry.pendingApprovals.size || !entry.rpc) return;
    const turn = entry.activeTurn;
    if (turn?.rpc === entry.rpc && !turn.questions.size) return turn;
  }

  async function accessFor(session: StoredSession, writers: ReadonlySet<string>): Promise<Access> {
    const entry = managed.get(session.nativeId);
    pruneStaleApprovals(entry);
    return resolveAgySessionAccess(session, writers, entry, Boolean(steerTarget(entry)));
  }

  async function hydrateInheritedPrefix(
    session: StoredSession,
    local: TranscriptSnapshot,
    bypassCache?: boolean,
  ): Promise<TranscriptSnapshot | undefined> {
    const firstStep = local.firstStepIndex;
    if (!firstStep || firstStep <= 0) return undefined;
    const key = `${profile}\0${session.nativeId}\0${firstStep}`;
    const cached = bypassCache ? inheritedPrefixes.peek(key) : inheritedPrefixes.get(key);
    if (cached) return cached;
    const entry = managed.get(session.nativeId);
    if (entry?.preForkReplay) {
      const prefix = slicePrefixSnapshot(entry.preForkReplay, entry.preForkReplay.ranges.length);
      if (!bypassCache) inheritedPrefixes.set(key, prefix);
      return prefix;
    }
    // Never run session/load while a turn is active on this session (would intercept live updates).
    if (entry?.activeTurn) return undefined;
    try {
      const replayed = await loadReplaySnapshot(session.nativeId, session.cwd || profile);
      const prefixTurns = Math.max(0, replayed.ranges.length - local.ranges.length);
      const prefix = slicePrefixSnapshot(replayed, prefixTurns);
      if (!bypassCache) inheritedPrefixes.set(key, prefix);
      return prefix;
    } catch (error) {
      diagnostics.publish({
        stage: 'fork-prefix',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      return undefined;
    }
  }

  async function snapshotFor(
    session: StoredSession,
    bypassCache?: boolean,
  ): Promise<TranscriptSnapshot> {
    const entry = managed.get(session.nativeId);
    const local = await readTranscriptSnapshot(profile, session.nativeId, {
      ...(bypassCache && { bypassCache: true }),
    });
    if (local) {
      const withSubmitted = applySubmittedRequestIds(entry, session.nativeId, local);
      const prefix = await hydrateInheritedPrefix(session, local, bypassCache);
      return prefix ? mergeSnapshots(prefix, withSubmitted) : withSubmitted;
    }

    // Brand-new or freshly forked session currently running its first post-fork turn before
    // transcript_full.jsonl is created:
    if (entry?.activeTurn) {
      const liveOnly = applySubmittedRequestIds(entry, session.nativeId, {
        revision: 'empty',
        bytes: 0,
        messages: [],
        ranges: [],
        toolBodies: new Map(),
        images: new Map(),
      });
      if (entry.preForkReplay) {
        const prefix = slicePrefixSnapshot(entry.preForkReplay, entry.preForkReplay.ranges.length);
        return mergeSnapshots(prefix, liveOnly);
      }
      return liveOnly;
    }

    // Fallback to ACP session/load replay for sessions without transcript_full.jsonl
    // (e.g. zero-turn forked session, failed first turn, or mock RPC).
    const replayed = await loadReplaySnapshot(session.nativeId, session.cwd || profile);
    if (entry?.forked && !entry.preForkReplay) {
      entry.preForkReplay = replayed;
    }
    return applySubmittedRequestIds(entry, session.nativeId, replayed, true);
  }

  async function readDetail(
    nativeId: string,
    selection?: InternalDetailReadOptions | { observe: HistoryObservationRequest },
  ): Promise<NativeObservation> {
    const bypassCache =
      selection && !('observe' in selection) ? selection.bypassCache === true : false;
    const session = await resolveStoredOrRpcSession(nativeId);
    const entry = managed.get(nativeId);
    const tail = await tryReadRecentTailWindow(
      profile,
      nativeId,
      selection,
      !entry?.forked && !entry?.activeTurn,
    );
    const writerOpts = bypassCache ? { fresh: true } : undefined;
    const writersPromise = checkWriters(profile, [nativeId], writerOpts);
    const [snapshot, writers, waiting] = await Promise.all([
      tail ? Promise.resolve(tail.snapshot) : snapshotFor(session, bypassCache),
      writersPromise,
      writersPromise.then((active) => waitingForSession(session, active.has(session.nativeId))),
    ]);
    pruneStaleApprovals(entry);
    const hasHistory =
      snapshot.messages.length > 0 ||
      snapshot.ranges.length > 0 ||
      Boolean(entry?.forked || entry?.activeTurn);
    const [activity, access, canFork] = await Promise.all([
      activityFor(session, writers, waiting),
      accessFor(session, writers),
      forkCapability.canForkSession({ cwd: session.cwd, hasHistory, entry }),
    ]);
    const approvals = entry
      ? [...entry.pendingApprovals.values()].map((pending) => pending.card)
      : [];

    const {
      page,
      observation,
      activity: currentActivity,
    } = projectAgySnapshot(nativeId, snapshot, activity, selection);

    const transcriptSelection = snapshot.lastReplyModel
      ? currentSelection(currentModels()?.models ?? [], snapshot.lastReplyModel)
      : undefined;
    const baseSelection =
      entry?.currentSettings?.model || entry?.currentSettings?.effort
        ? entry.currentSettings
        : transcriptSelection || entry?.currentSettings
          ? { ...transcriptSelection, ...entry?.currentSettings }
          : undefined;
    const effectivePermissionMode = entry?.skipPermissions
      ? agyFullAccessModeId
      : entry?.loaded
        ? (baseSelection?.permissionMode ?? entry?.preferredMode)
        : (entry?.preferredMode ?? baseSelection?.permissionMode);
    const replySelection =
      baseSelection || effectivePermissionMode
        ? {
            ...baseSelection,
            ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
          }
        : undefined;

    const steer = access.mode === 'reply' && steerTarget(entry);
    const detail: NativeDetail = {
      session: {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: currentActivity,
      },
      access,
      canFork,
      ...attachTailBeforeCursor(nativeId, page, tail),
      ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
      ...(replySelection && { replySelection }),
      canReview: approvals.length > 0,
      ...(approvals.length && { approvals }),
      ...(entry?.staleApprovalAt && { staleApproval: { at: entry.staleApprovalAt } }),
      ...(entry?.activeTurn?.questions.size && {
        pendingQuestions: [...entry.activeTurn.questions.values()].map((q) => q.card),
      }),
      ...(access.mode === 'reply' && { canConfigureReply: true }),
      ...(access.mode === 'reply' && !entry?.loaded && { resumesOnSend: true }),
      ...(entry?.activeTurn && { interruptibleTurnId: entry.activeTurn.turnId }),
      ...(steer && { steerableTurnId: steer.turnId }),
    };

    return { detail, ...(observation && { history: observation }) };
  }

  const methods: Pick<
    Adapter,
    | 'createModels'
    | 'replyModels'
    | 'list'
    | 'locate'
    | 'lookup'
    | 'read'
    | 'readObserved'
    | 'readHistory'
    | 'readToolBody'
    | 'readImage'
  > = {
    async createModels(_cwd: string, readOptions?: AgyModelReadOptions) {
      return discoverModels(undefined, readOptions);
    },
    async replyModels(nativeId: string, readOptions?: AgyModelReadOptions) {
      const session = await resolveStoredOrRpcSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      const access = await accessFor(session, writers);
      if (access.mode === 'read-only') {
        throw new PierError('session_read_only', access.reason, 409);
      }
      const entry = managed.get(nativeId);
      const local = await readTranscriptSnapshot(profile, nativeId).catch(() => undefined);
      const catalog = await discoverModels(
        entry?.currentSettings?.model ?? local?.lastReplyModel,
        readOptions,
      );
      const effectivePermissionMode = entry?.skipPermissions
        ? agyFullAccessModeId
        : entry?.loaded
          ? (entry?.currentSettings?.permissionMode ?? entry?.preferredMode)
          : (entry?.preferredMode ?? entry?.currentSettings?.permissionMode);
      if (entry?.currentSettings || effectivePermissionMode) {
        return {
          ...catalog,
          current: {
            ...catalog.current,
            ...entry?.currentSettings,
            ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
          },
        };
      }
      return catalog;
    },
    async list(reportIssue?: (error: PierError) => void, scan?: CatalogScan) {
      let stored = await listStoredSessions(profile);
      let missingCliReported = false;
      if (!stored) {
        if (options.rpc || scan === 'reconcile') {
          try {
            stored = await listFromRpc();
          } catch (error) {
            const err =
              error instanceof PierError
                ? error
                : new PierError('agy_unavailable', '无法读取 Agy CLI 会话列表。', 503);
            if (err.code === 'cli_not_installed') missingCliReported = true;
            if (!reportIssue) throw err;
            reportIssue(err);
            stored = [];
          }
        } else {
          stored = [];
        }
      }
      // The default local-DB path never spawns the CLI, so probe presence to
      // surface the canonical optional-capability warning (history stays visible).
      // Injected connectors own availability in tests and alternate deployments.
      const connectorInjected = Boolean(options.connectRpc || options.rpc);
      if (!missingCliReported && !connectorInjected) {
        const executable = options.executable ?? 'agy';
        const present = await agyExecutablePresent(executable, options.env ?? process.env);
        if (!present) {
          reportIssue?.(
            new PierError(
              'cli_not_installed',
              '未检测到本机 Agy CLI，安装后即可使用（或检查 PATH）。',
              503,
              'warning',
            ),
          );
        }
      }

      const byId = new Map<string, StoredSession>();
      for (const item of stored) byId.set(item.nativeId, item);
      for (const entry of managed.values()) {
        const existing = byId.get(entry.nativeId);
        if (!existing) {
          byId.set(entry.nativeId, {
            nativeId: entry.nativeId,
            title: entry.title,
            cwd: entry.cwd,
            updatedAt: entry.updatedAt,
          });
        } else {
          byId.set(entry.nativeId, {
            ...existing,
            title: entry.title || existing.title,
            cwd: existing.cwd || entry.cwd,
            updatedAt: entry.updatedAt > existing.updatedAt ? entry.updatedAt : existing.updatedAt,
          });
        }
      }

      const all = [...byId.values()];
      const [writers, childrenByParent] = await Promise.all([
        checkWriters(
          profile,
          all.map((s) => s.nativeId),
        ),
        allChildGroups(),
      ]);
      return mapWithConcurrency(all, 2, async (session): Promise<NativeSession> => {
        const waiting = await waitingForSession(
          session,
          writers.has(session.nativeId),
          childrenByParent.get(session.nativeId) ?? [],
        );
        return {
          nativeId: session.nativeId,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          activity: await activityFor(session, writers, waiting),
        };
      });
    },
    async locate(nativeId: string) {
      const session = await resolveStoredOrRpcSession(nativeId);
      return { nativeId: session.nativeId, cwd: session.cwd };
    },
    async lookup(nativeId: string) {
      const session = await resolveStoredOrRpcSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      const waiting = await waitingForSession(session, writers.has(session.nativeId));
      return {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: await activityFor(session, writers, waiting),
      };
    },
    async read(nativeId: string, readOptions?: InternalDetailReadOptions) {
      if (readOptions?.proseOnly && readOptions?.bypassCache) {
        const session = await resolveStoredOrRpcSession(nativeId);
        const writersPromise = checkWriters(profile, [nativeId], { fresh: true });
        const [prose, writers, waiting] = await Promise.all([
          readAgyProseTranscript(profile, nativeId, { recentTurns: readOptions.recentTurns }),
          writersPromise,
          writersPromise.then((active) => waitingForSession(session, active.has(session.nativeId))),
        ]);
        if (!prose && options.rpc) return (await readDetail(nativeId, readOptions)).detail;
        const [activity, access] = await Promise.all([
          activityFor(session, writers, waiting),
          accessFor(session, writers),
        ]);
        return buildAgyProseDetail({ session, access, activity, prose });
      }
      return (await readDetail(nativeId, readOptions)).detail;
    },
    async readObserved(nativeId: string, request: HistoryObservationRequest) {
      return readDetail(nativeId, { observe: request });
    },
    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return buildHistoryPage(
        { nativeId: session.nativeId, cwd: session.cwd },
        snapshot,
        withResolvedTailCursor(nativeId, request, snapshot),
      );
    },
    async readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return resolveStoredToolBody({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, ref);
    },
    async readImage(nativeId: string, key: string): Promise<Uint8Array> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return readStoredImage(profile, nativeId, snapshot, key);
    },
  };
  return {
    methods,
    resolveStoredOrRpcSession,
    accessFor,
    steerTarget,
    clear: () => inheritedPrefixes.clear(),
  };
}

export type AgyHistory = ReturnType<typeof createHistory>;

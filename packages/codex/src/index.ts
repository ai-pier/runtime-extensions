import { createCodexQuota } from './quota.ts';
import { codexQuotaAttribution } from './quota-attribution.ts';
import { canonicalStoragePath } from './canonical-path.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { PierError, nativeProviderId } from '@ai-pier/core';
import type {
  Access,
  Adapter,
  HistoryObservation,
  HistoryObservationRequest,
  HistoryRequest,
  LocalQuotaScope,
  NativeChange,
  ProviderProfile,
  QuestionResponse,
  ReplySettings,
  ResolvedProvider,
  SessionMcpProvider,
  SessionProviderResolver,
  TranscriptPage,
  TurnSummary,
} from '@ai-pier/core';
import {
  changes,
  observeFirstInput,
  type ChangesCallbacks,
  type LivePlanUpdate,
} from './notifications.ts';
import { isUpdatePlanTool, planExplanation, planFingerprint, planSteps } from './plan.ts';
import { readVisualization } from './visualization.ts';
import { readNativeImage } from './images.ts';
import { LegacyHistory } from './legacy.ts';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';
import { readCodexRolloutProseDetail } from './rollout-prose-reader.ts';
import { history, liveInputs, readToolBody } from './messages.ts';
import { mergeReconciledThreads, reconcileListedThreads } from './threads.ts';
import { RolloutReconcileIndex } from './rollout-reconcile-index.ts';
import { ActivityReader } from './activity.ts';
import {
  resolveNativeRoute,
  unavailableNativeRoute,
  type NativeContextOptions,
  type NativeRoute,
} from './native-context.ts';
import { connectCodex, controlSocketEndpoint } from './transport.ts';
import type { CodexRpc } from './transport.ts';
import {
  attachProxyCurrent,
  buildCodexProxyFallbackCatalog,
  createCodexModelCache,
  projectCodexDetailSelection,
  resolveCodexProxyEffort,
  type CodexCurrentSelectionSource,
  type CodexModelReadOptions,
} from './model-cache.ts';
import {
  hasRawServiceTier,
  normalizeCodexServiceTierId,
  resolveAuthoritativeCodexServiceTier,
  resolveCodexReplySettings,
  shouldClearStaleCodexServiceTier,
  type PendingServiceTierRecord,
} from './service-tier.ts';
import { createCodexProxyPool, type ProxyPoolEntry } from './proxy-pool.ts';
import { decode, fullThread, item, summary, thread, turn } from './protocol.ts';
import type { FullThread, Thread as CodexThreadHeader } from './protocol.ts';
import {
  hasOutstandingApprovals,
  hasOutstandingApprovalsForThread,
  liveApproval,
  observeApprovals,
  reportApprovalDiagnostic,
  resolveLiveApprovals,
  waitingForApproval,
} from './approvals.ts';
import {
  acceptsDirectInput,
  canForkThread,
  originalDirectory,
  replyRoute as resolveReplyRoute,
  resolveCodexNativeRoute,
  resolveInterruptibleTurn,
  writableDirectory,
  type ReplyRoute,
} from './escape-state.ts';
import {
  codexLiveSwitchUnsupportedError,
  codexPermissionModes,
  codexPermissionSettings,
  codexThreadPermissionSettings,
} from './permissions.ts';
import {
  answerAsync,
  asyncCards,
  hasOutstandingInputs,
  hasOutstandingInputsForThread,
  liveQuestions,
  observeInputs,
} from './questions.ts';
import { prepareForkRollout, runWithForkRolloutCleanup } from './fork-rollout.ts';
import { createThreadIdleReaper } from './thread-idle-reaper.ts';

export type { CodexRpc } from './transport.ts';
export type { CodexThreadHeader, NativeContextOptions, NativeRoute };
export { resolveNativeRoute, unavailableNativeRoute };
export interface CodexOptions {
  quotaScope?: (accountIdentity?: string) => LocalQuotaScope;
  peekQuotaScope?: (accountIdentity?: string) => LocalQuotaScope | undefined;
  home?: string;
  executable?: string;
  endpoint?: string;
  rpc?: CodexRpc;
  proxyRpc?(resolved: ResolvedProvider): Promise<CodexRpc> | CodexRpc;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  /** Optional route resolver for protocol-compatible adapters with custom native provider semantics. */
  resolveRoute?(
    rpc: CodexRpc,
    thread: CodexThreadHeader,
    options: NativeContextOptions,
  ): Promise<NativeRoute> | NativeRoute;
  /** Maximum time to wait for the filesystem disk walk during reconcile before falling back to state-DB (default 8000ms). Set 0 to skip disk walks. */
  diskReconcileBudgetMs?: number;
  /** Cooldown before retrying a slow filesystem disk walk during reconcile (default 600000ms). */
  diskReconcileCooldownMs?: number;
  /**
   * Reconcile disk scan strategy: `'local'` uses the incremental directory/file LRU index
   * under `home/sessions`, while `'rpc'` delegates to `thread/list` without `useStateDbOnly`.
   * Defaults to `'local'` for real adapters and `'rpc'` when a custom test `rpc` is injected.
   */
  reconcileMode?: 'local' | 'rpc';
  /** Cooldown before probing whether `app-server-control.sock` has recovered while on fallback `stdio://` (default 5000ms). */
  controlSocketProbeCooldownMs?: number;
  /** Interval for polling whether retired proxy app-servers have drained to idle before closing (default 1000ms). */
  proxyDrainIntervalMs?: number;
  /** Idle delay before unsubscribing an idle managed Codex thread to release its MCP subprocesses (default 240000ms). Set <= 0 to disable. */
  idleThreadUnsubscribeMs?: number;
}

const DEFAULT_DISK_RECONCILE_BUDGET_MS = 8_000;
const DEFAULT_DISK_RECONCILE_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_CONTROL_SOCKET_PROBE_COOLDOWN_MS = 5_000;

type ThreadHeader = z.infer<typeof thread>;
type ThreadHistory = FullThread &
  Pick<TranscriptPage, 'history'> & { observation?: HistoryObservation };

async function readPage<T>(
  rpc: CodexRpc,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  limit: number,
  cursor?: string | null,
) {
  return decode(
    z.object({ data: z.array(schema), nextCursor: z.string().nullish() }),
    await rpc.request(method, { ...params, limit, ...(cursor != null && { cursor }) }),
    method,
  );
}

async function pageAll<T>(
  rpc: CodexRpc,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  limit = 100,
  shouldStop?: () => boolean,
) {
  const entries: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    if (shouldStop?.()) break;
    const page: { data: T[]; nextCursor?: string | null } = await readPage(
      rpc,
      method,
      params,
      schema,
      limit,
      cursor,
    );
    entries.push(...page.data);
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (cursors.has(cursor))
        throw new PierError('codex_protocol', 'Codex returned a repeated pagination cursor.', 502);
      cursors.add(cursor);
    }
  } while (cursor !== null && !shouldStop?.());
  return entries;
}

async function readThread<T extends ThreadHeader>(
  rpc: CodexRpc,
  nativeId: string,
  schema: z.ZodType<T>,
  includeTurns: boolean,
) {
  const method = 'thread/read';
  const result = decode(
    z.object({ thread: schema }),
    await rpc.request(method, { threadId: nativeId, includeTurns }),
    method,
  );
  if (result.thread.id !== nativeId)
    throw new PierError('codex_identity', 'Codex 返回了其他会话。', 502);
  return result.thread;
}

const turnItem = z.object({
  turnId: z.string(),
  item,
  startedAtMs: z.number().nullish(),
  completedAtMs: z.number().nullish(),
});
function planObservation(
  turns: FullThread['turns'],
  request: HistoryObservationRequest,
): HistoryObservation {
  const inventory = turns.map(({ items: _items, itemsView: _view, ...header }) => ({
    id: header.id,
    revision: createHash('sha256').update(JSON.stringify(header)).digest('hex'),
  }));
  if (new Set(inventory.map(({ id }) => id)).size !== inventory.length)
    throw new PierError('codex_protocol', 'Codex 返回了重复的轮次。', 502);
  const checkpoint = request.checkpoint ?? [];
  const reshaped = inventory.some(
    ({ id }, index) => checkpoint[index] && checkpoint[index].id !== id,
  );
  if (request.rewritten || reshaped)
    return { turns: inventory, readTurns: inventory.map(({ id }) => id) };
  const dirty = new Set(request.changedTurns);
  const readTurns = inventory.flatMap(({ id, revision }, index) =>
    checkpoint[index]?.revision !== revision ||
    index === inventory.length - 1 ||
    turns[index].status === 'inProgress' ||
    dirty.has(id)
      ? [id]
      : [],
  );
  return { turns: inventory, readTurns };
}

async function readTurns(
  rpc: CodexRpc,
  nativeId: string,
  request:
    | 'full'
    | 'media'
    | 'control'
    | 'approval'
    | (Omit<HistoryRequest, 'before'> & { before?: string })
    | { observe: HistoryObservationRequest },
  onMetadata?: (metadata: ThreadHeader) => void,
): Promise<ThreadHistory> {
  const metadata = await readThread(rpc, nativeId, thread, false);
  onMetadata?.(metadata);
  if (
    request === 'control' &&
    (metadata.status.type === 'idle' ||
      metadata.status.type === 'systemError' ||
      (metadata.status.type === 'notLoaded' && metadata.path))
  ) {
    // Starting an idle turn needs only native ownership and the thread header.
    // Steering still reads the active turn ID from the source.
    return { ...metadata, turns: [] };
  }
  if (metadata.historyMode === undefined) {
    // Older app-servers did not advertise history modes or the corresponding read API.
    if (typeof request === 'object' && 'before' in request && request.before)
      throw new PierError('history_unavailable', '此会话不提供历史分页。', 409);
    return readThread(rpc, nativeId, fullThread, true);
  }

  const legacyMode = metadata.historyMode === 'legacy';
  const entireHistory = request === 'full' || (typeof request === 'object' && 'observe' in request);

  const method = 'thread/turns/list';
  const params = {
    threadId: nativeId,
    itemsView: legacyMode && request !== 'control' ? 'full' : 'notLoaded',
  };
  let history: TranscriptPage['history'];
  let observation: HistoryObservation | undefined;
  let turns: FullThread['turns'];
  if (entireHistory || request === 'media') {
    // Legacy turn pages carry full items (including live imageView). Always
    // paginate via thread/turns/list so large legacy histories never exceed the
    // WS message limit and drop unrelated RPCs on the shared connection.
    turns = await pageAll(
      rpc,
      method,
      { ...params, sortDirection: 'asc' },
      turn,
      legacyMode ? 4 : undefined,
    );
    // Legacy returns full items in every turn page and lacks per-turn item
    // lookup or item-aware turn headers, so observation stays full-projection.
    if (!legacyMode && typeof request === 'object' && 'observe' in request) {
      observation = planObservation(turns, request.observe);
    }
  } else {
    const latestOnly = request === 'control' || request === 'approval';
    const prefix = nativeId + '.';
    const before = latestOnly ? undefined : request.before;
    if (before && (!before.startsWith(prefix) || before.length === prefix.length))
      throw new PierError('invalid_request', '历史游标不属于这段会话。', 400);
    const cursor = before?.slice(prefix.length);
    const page = await readPage(
      rpc,
      method,
      { ...params, sortDirection: 'desc' },
      turn,
      latestOnly ? 1 : request.turns,
      cursor,
    );
    turns = page.data.reverse();
    if (!latestOnly) {
      if (page.nextCursor && (page.nextCursor === cursor || !turns.length))
        throw new PierError('codex_protocol', 'Codex 返回了无效的历史游标。', 502);
      history = page.nextCursor ? { before: prefix + page.nextCursor } : {};
    }
  }
  if (new Set(turns.map(({ id }) => id)).size !== turns.length) {
    throw new PierError('codex_protocol', 'Codex 返回了重复的轮次。', 502);
  }
  if (params.itemsView === 'full' && turns.some((current) => current.itemsView !== 'full')) {
    throw new PierError('codex_protocol', 'Codex 返回了未加载完整的历史轮次。', 502);
  }
  if (!legacyMode && request !== 'control') {
    const read = observation && new Set(observation.readTurns);
    const targetTurns = read ? turns.filter(({ id }) => read.has(id)) : turns;
    const itemConcurrency = 4;
    for (let i = 0; i < targetTurns.length; i += itemConcurrency) {
      await Promise.all(
        targetTurns.slice(i, i + itemConcurrency).map(async (current) => {
          const items = await pageAll(
            rpc,
            'thread/items/list',
            { threadId: nativeId, turnId: current.id, sortDirection: 'asc' },
            turnItem,
            10,
          );
          if (items.some((row) => row.turnId !== current.id))
            throw new PierError('codex_identity', 'Codex 返回了其他轮次的记录。', 502);
          current.items = items.map((row) => ({
            ...row.item,
            ...(row.startedAtMs != null && { startedAtMs: row.startedAtMs }),
            ...(row.completedAtMs != null && { completedAtMs: row.completedAtMs }),
          }));
          current.itemsView = 'full';
        }),
      );
    }
  }
  return { ...metadata, turns, history, observation };
}

function summarizeTurns(t: FullThread): TurnSummary[] {
  return t.turns.map((turn) => ({
    id: turn.id,
    liveInputs: liveInputs(turn),
    status:
      turn.status === 'inProgress'
        ? 'running'
        : turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted'
          ? turn.status
          : 'unknown',
    ...(turn.startedAt != null && { startedAt: new Date(turn.startedAt * 1000).toISOString() }),
    ...(turn.completedAt != null && {
      completedAt: new Date(turn.completedAt * 1000).toISOString(),
    }),
    ...(turn.durationMs != null && { durationMs: turn.durationMs }),
  }));
}

function projectObservedTurn<T extends FullThread>(t: T, activeTurnId?: string): T {
  if (!activeTurnId) return t;
  // A reader outside the writer can infer interruption from an unfinished rollout. The
  // writer lock and an open native event for this exact turn provide the current state.
  const turns = t.turns.map((turn) =>
    turn.id === activeTurnId && turn.status === 'interrupted' && turn.completedAt == null
      ? { ...turn, status: 'inProgress', error: undefined }
      : turn,
  );
  return { ...t, turns };
}

async function owned(rpc: CodexRpc, nativeId: string) {
  const loaded = await pageAll(rpc, 'thread/loaded/list', {}, z.string());
  return loaded.includes(nativeId);
}

const queuedSubmission = z.object({
  id: z.string().min(1),
  clientUserMessageId: z.string().min(1),
  input: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

async function readQueue(rpc: CodexRpc, threadId: string) {
  if (!rpc.experimentalApi) return;
  try {
    const entries = await pageAll(rpc, 'thread/queue/list', { threadId }, queuedSubmission);
    return entries.map(({ id, input, clientUserMessageId }) => ({
      id,
      text:
        input
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n') || '附件',
      clientMessageId: clientUserMessageId,
    }));
  } catch (error) {
    if (error instanceof PierError && error.code === 'queue_unavailable') return;
    throw error;
  }
}

function replyRoute(rpc: CodexRpc, t: FullThread, activity: ActivityReader, writerHeld?: boolean) {
  return resolveReplyRoute(rpc, t, activity, owned, writerHeld);
}

export function createCodexAdapter(options: CodexOptions = {}): Adapter {
  const mcp = options.mcp;
  const providers = options.providers;
  const modelCache = createCodexModelCache();
  const config = {
    home: resolve(options.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')),
    endpoint: options.endpoint ?? process.env.PIER_CODEX_ENDPOINT,
    executable: options.executable ?? 'codex',
    experimentalApi: true,
  };
  const rolloutIndex = new RolloutReconcileIndex(config.home);
  const activity = new ActivityReader(config.home, rolloutIndex);
  const legacy = new LegacyHistory(config.home);
  const reconcileMode = options.reconcileMode ?? (options.rpc ? 'rpc' : 'local');
  const rememberedPermissions = new LRUCache<string, string>({ max: 512 });
  const rememberedServiceTiers = new LRUCache<string, PendingServiceTierRecord>({ max: 512 });
  const rememberThreadServiceTier = (
    nativeId: string,
    requested: string | undefined,
    responseTier: string | null | undefined,
    rolloutRevision?: string,
  ) => {
    const effective = requested ?? normalizeCodexServiceTierId(responseTier);
    if (effective) rememberedServiceTiers.set(nativeId, { tier: effective, rolloutRevision });
    else if (responseTier === null) rememberedServiceTiers.delete(nativeId);
  };
  const listeners = new Set<(hint: NativeChange) => void>();
  let adapterClosed = false;
  const diskReconcileBudgetMs = options.diskReconcileBudgetMs ?? DEFAULT_DISK_RECONCILE_BUDGET_MS;
  const diskReconcileCooldownMs = Math.max(
    0,
    options.diskReconcileCooldownMs ?? DEFAULT_DISK_RECONCILE_COOLDOWN_MS,
  );
  const controlSocketProbeCooldownMs = Math.max(
    0,
    options.controlSocketProbeCooldownMs ?? DEFAULT_CONTROL_SOCKET_PROBE_COOLDOWN_MS,
  );
  let diskReconcileCooldownUntil = 0;
  let nextControlSocketProbeAt = 0;
  let reattach: Promise<void> | undefined;
  type BorrowScope = { rpcs: Set<CodexRpc>; released: boolean };
  const operationBorrows = new AsyncLocalStorage<BorrowScope>();
  const activeBorrows = new WeakMap<CodexRpc, number>();
  const closingFallbacks = new Set<Promise<void>>();
  const IDLE_THREAD_STATUSES = new Set(['idle', 'notLoaded', 'systemError']);
  function borrowRpc(rpc: CodexRpc) {
    const scope = operationBorrows.getStore();
    if (!scope || scope.released || scope.rpcs.has(rpc)) return;
    scope.rpcs.add(rpc);
    activeBorrows.set(rpc, (activeBorrows.get(rpc) ?? 0) + 1);
    threadIdleReaper.bumpRpcGeneration(rpc);
  }
  function hasActiveBorrows(rpc: CodexRpc) {
    return (activeBorrows.get(rpc) ?? 0) > 0;
  }
  function withBorrowScope<T>(fn: () => Promise<T>, isolate = false): Promise<T> {
    const current = operationBorrows.getStore();
    if (!isolate && current && !current.released) return fn();
    const scope: BorrowScope = { rpcs: new Set<CodexRpc>(), released: false };
    return operationBorrows.run(scope, async () => {
      try {
        return await fn();
      } finally {
        scope.released = true;
        for (const rpc of scope.rpcs) {
          const next = (activeBorrows.get(rpc) ?? 1) - 1;
          if (next <= 0) activeBorrows.delete(rpc);
          else activeBorrows.set(rpc, next);
        }
        scope.rpcs.clear();
      }
    });
  }
  let inFlightDiskWalk:
    | { rpc: CodexRpc; promise: Promise<ThreadHeader[]>; abandoned: boolean }
    | undefined;

  async function readReconcileDiskThreads(
    rpc: CodexRpc,
    baseListParams: Record<string, unknown>,
  ): Promise<{ threads: ThreadHeader[]; partial: boolean }> {
    if (diskReconcileBudgetMs <= 0) return { threads: [], partial: true };
    if (Date.now() < diskReconcileCooldownUntil) return { threads: [], partial: true };

    let entry = inFlightDiskWalk?.rpc === rpc ? inFlightDiskWalk : undefined;
    if (entry?.abandoned) return { threads: [], partial: true };
    if (!entry) {
      const created: { rpc: CodexRpc; promise: Promise<ThreadHeader[]>; abandoned: boolean } = {
        rpc,
        abandoned: false,
        promise: Promise.resolve([]),
      };
      const pending = pageAll(
        rpc,
        'thread/list',
        baseListParams,
        thread,
        100,
        () => created.abandoned || adapterClosed,
      );
      created.promise = pending;
      inFlightDiskWalk = created;
      void pending.then(
        () => {
          if (inFlightDiskWalk === created) inFlightDiskWalk = undefined;
        },
        () => {
          if (inFlightDiskWalk === created) inFlightDiskWalk = undefined;
        },
      );
      entry = created;
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(undefined);
      }, diskReconcileBudgetMs);
      timer.unref?.();
    });
    try {
      const diskThreads = await Promise.race([entry.promise, budget]);
      if (!timedOut && diskThreads && !entry.abandoned) {
        return { threads: diskThreads, partial: false };
      }
    } finally {
      clearTimeout(timer);
    }
    entry.abandoned = true;
    diskReconcileCooldownUntil = Date.now() + diskReconcileCooldownMs;
    return { threads: [], partial: true };
  }
  let connection: Promise<CodexRpc> | undefined;
  let observedRpc: CodexRpc | undefined;
  let stopObserving: (() => void) | undefined;
  let peer: Promise<CodexRpc> | undefined;
  let stopPeer: (() => void) | undefined;
  const controlSubscriptions = new Set<string>();
  const joined = new Map<string, symbol>();
  // Codex acknowledges steers before they enter history. Share that receipt across readers
  // of this adapter until the original turn finishes, without retaining any answer text.
  const queuedAnswers = new LRUCache<string, Set<string>>({ max: 512 });
  const threadIdleReaper = createThreadIdleReaper({
    idleMs: options.idleThreadUnsubscribeMs,
    isLocallySafeToUnsubscribe(threadId, rpc) {
      return (
        !adapterClosed &&
        !hasActiveBorrows(rpc) &&
        !hasOutstandingApprovalsForThread(rpc, threadId) &&
        !hasOutstandingInputsForThread(rpc, threadId) &&
        !joined.has(threadId) &&
        !mediaReads.has(threadId)
      );
    },
    async checkBeforeUnsubscribe(threadId, rpc) {
      try {
        const header = await readThread(rpc, threadId, thread, false);
        if (header.status.type === 'notLoaded') return 'already-unloaded';
        if (
          !IDLE_THREAD_STATUSES.has(header.status.type) ||
          (header.status.activeFlags?.length ?? 0) > 0
        ) {
          return 'defer';
        }
        return 'unsubscribe';
      } catch (error) {
        if (error instanceof PierError && error.code === 'session_not_found') {
          return 'already-unloaded';
        }
        throw error;
      }
    },
    onUnsubscribed(threadId) {
      controlSubscriptions.delete(threadId);
      joined.delete(threadId);
    },
  });
  const livePlans = new Map<string, LivePlanUpdate & { ended: boolean }>();
  const livePlanKey = (threadId: string, turnId: string) => `${threadId}\0${turnId}`;
  const planCallbacks: ChangesCallbacks = {
    onPlanUpdated(update) {
      const key = livePlanKey(update.threadId, update.turnId);
      livePlans.delete(key);
      if (livePlans.size >= 128) livePlans.delete(livePlans.keys().next().value!);
      livePlans.set(key, { ...update, ended: false });
    },
    onTurnStarted(threadId, turnId) {
      threadIdleReaper.markActive(threadId);
      for (const [key, entry] of livePlans) {
        if (entry.threadId === threadId && entry.ended && entry.turnId !== turnId) {
          livePlans.delete(key);
        }
      }
    },
    onTurnEnded(threadId, turnId) {
      const entry = livePlans.get(livePlanKey(threadId, turnId));
      if (entry) entry.ended = true;
      threadIdleReaper.markIdle(threadId);
    },
    onThreadReset(threadId) {
      threadIdleReaper.forget(threadId);
      for (const [key, entry] of livePlans) {
        if (entry.threadId === threadId) livePlans.delete(key);
      }
    },
  };
  function mergeLivePlans(t: FullThread): FullThread {
    if (!livePlans.size || !t.turns.length) return t;
    let changed = false;
    const turns = t.turns.map((turn) => {
      const key = livePlanKey(t.id, turn.id);
      const live = livePlans.get(key);
      if (!live) return turn;
      if (live.ended || turn.status !== 'inProgress') {
        livePlans.delete(key);
        return turn;
      }
      const liveFp = planFingerprint(live.steps, live.explanation);
      const existingPlans: Array<{ fp: string; atMs?: number }> = [];
      for (const entry of turn.items) {
        if (
          entry.type !== 'dynamicToolCall' ||
          !isUpdatePlanTool(entry.tool) ||
          entry.success === false ||
          entry.status === 'failed' ||
          entry.status === 'error' ||
          entry.status === 'declined' ||
          entry.status === 'interrupted' ||
          entry.status === 'cancelled' ||
          entry.status === 'canceled'
        )
          continue;
        const steps = planSteps(entry.arguments);
        if (!steps?.length) continue;
        existingPlans.push({
          fp: planFingerprint(steps, planExplanation(entry.arguments)),
          atMs: typeof entry.startedAtMs === 'number' ? entry.startedAtMs : undefined,
        });
      }
      const lastExisting = existingPlans.at(-1);
      const rolloutSynced =
        lastExisting?.fp === liveFp ||
        (lastExisting?.atMs !== undefined && lastExisting.atMs > live.updatedAtMs);
      if (rolloutSynced) return turn;
      changed = true;
      const liveItem: FullThread['turns'][number]['items'][number] = {
        id: 'live-plan',
        type: 'dynamicToolCall',
        tool: 'update_plan',
        status: 'inProgress',
        arguments: {
          ...(live.explanation && { explanation: live.explanation }),
          plan: live.steps.map((s) => ({ step: s.text, status: s.status })),
        },
        startedAtMs: live.updatedAtMs,
      };
      // Keep the live plan before any trailing closing answer so exchanges and mention digests never lose the reply.
      let insertAt = turn.items.length;
      while (
        insertAt > 0 &&
        turn.items[insertAt - 1].type === 'agentMessage' &&
        turn.items[insertAt - 1].phase === 'final_answer'
      ) {
        insertAt--;
      }
      const items = [...turn.items];
      items.splice(insertAt, 0, liveItem);
      return { ...turn, items };
    });
    return changed ? { ...t, turns } : t;
  }
  const canonicalHome = existsSync(config.home) ? realpathSync(config.home) : config.home;
  function nativeRoute(rpc: CodexRpc, t: ThreadHeader): Promise<NativeRoute> {
    const assigned = providers?.assigned(t.id);
    const pooled = assigned
      ? (proxyPool.entryForRpc(assigned, rpc) ?? proxyPool.entryForThread(t.id, assigned))
      : undefined;
    return resolveCodexNativeRoute(rpc, t, {
      canonicalHome,
      providers,
      pooledRpc: pooled?.rpc,
      resolveRoute: options.resolveRoute,
    });
  }
  async function requireContext(rpc: CodexRpc, t: ThreadHeader) {
    const route = await nativeRoute(rpc, t);
    if (route.mode === 'read-only') throw new PierError(route.reasonCode, route.reason, 409);
  }
  const publish = (hint: NativeChange) => {
    const event = hint.transition;
    if (event?.type.startsWith('turn.') && event.type !== 'turn.started') {
      queuedAnswers.delete(event.turnId);
      threadIdleReaper.markIdle(hint.nativeId);
    }
    for (const listener of listeners) listener(hint);
  };
  function closePeer() {
    const active = peer;
    peer = undefined;
    stopPeer?.();
    stopPeer = undefined;
    joined.clear();
    return active?.then((link) => link.close?.()).catch(() => {});
  }
  async function isFallbackRpcIdle(rpc: CodexRpc): Promise<boolean> {
    if (
      hasActiveBorrows(rpc) ||
      (rpc.pendingRequestCount?.() ?? 0) > 0 ||
      hasOutstandingApprovals(rpc) ||
      hasOutstandingInputs(rpc)
    ) {
      return false;
    }
    try {
      const loaded = await pageAll(rpc, 'thread/loaded/list', {}, z.string());
      for (const threadId of loaded) {
        const header = await readThread(rpc, threadId, thread, false);
        if (
          !IDLE_THREAD_STATUSES.has(header.status.type) ||
          (header.status.activeFlags?.length ?? 0) > 0
        ) {
          return false;
        }
      }
    } catch {
      return false;
    }
    return (
      !hasActiveBorrows(rpc) &&
      (rpc.pendingRequestCount?.() ?? 0) === 0 &&
      !hasOutstandingApprovals(rpc) &&
      !hasOutstandingInputs(rpc)
    );
  }

  async function tryReattachControlSocket(oldConn: Promise<CodexRpc>, oldRpc: CodexRpc) {
    let swapped = false;
    try {
      let recoveredEndpoint: string | undefined;
      try {
        recoveredEndpoint = await controlSocketEndpoint(config.home);
      } catch {
        return;
      }
      if (!recoveredEndpoint || adapterClosed || connection !== oldConn) return;
      if (!(await isFallbackRpcIdle(oldRpc))) return;
      if (adapterClosed || connection !== oldConn) return;
      const countBeforeConnect = oldRpc.requestCount?.();
      let disconnectedBeforeSwap = false;
      let nextConn: Promise<CodexRpc> | undefined;
      let nextRpc: CodexRpc;
      try {
        nextRpc = await connectCodex({ ...config, endpoint: recoveredEndpoint }, () => {
          disconnectedBeforeSwap = true;
          if (nextConn && connection === nextConn) connection = undefined;
        });
      } catch {
        return;
      }
      if (
        disconnectedBeforeSwap ||
        adapterClosed ||
        connection !== oldConn ||
        hasActiveBorrows(oldRpc) ||
        (oldRpc.pendingRequestCount?.() ?? 0) > 0 ||
        oldRpc.requestCount?.() !== countBeforeConnect ||
        hasOutstandingApprovals(oldRpc) ||
        hasOutstandingInputs(oldRpc)
      ) {
        await nextRpc.close?.().catch(() => {});
        return;
      }
      swapped = true;
      threadIdleReaper.forgetRpc(oldRpc);
      nextConn = Promise.resolve(nextRpc);
      connection = nextConn;
      const closing = Promise.resolve()
        .then(() => oldRpc.close?.())
        .catch(() => {})
        .finally(() => {
          closingFallbacks.delete(closing);
        });
      closingFallbacks.add(closing);
    } finally {
      if (!swapped) {
        nextControlSocketProbeAt = Date.now() + controlSocketProbeCooldownMs;
      }
    }
  }

  const open = async (): Promise<CodexRpc> => {
    let probed = false;
    while (true) {
      if (adapterClosed) {
        throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
      }
      if (reattach) {
        await reattach;
        continue;
      }
      if (!connection) {
        let next: Promise<CodexRpc> | undefined;
        next = (
          options.rpc
            ? Promise.resolve(options.rpc)
            : connectCodex(config, () => {
                if (connection === next) connection = undefined;
              }).then((connected) => {
                if (connected.fallbackStdio) {
                  nextControlSocketProbeAt = Date.now() + controlSocketProbeCooldownMs;
                }
                return connected;
              })
        ).catch((error) => {
          if (connection === next) connection = undefined;
          throw error;
        });
        connection = next;
      }
      const currentConn = connection;
      const rpc = await currentConn;
      if (adapterClosed) {
        if (!options.rpc) await rpc.close?.().catch(() => {});
        throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
      }
      if (reattach || connection !== currentConn) {
        continue;
      }
      if (
        !options.rpc &&
        rpc.fallbackStdio &&
        !probed &&
        !hasActiveBorrows(rpc) &&
        Date.now() >= nextControlSocketProbeAt
      ) {
        probed = true;
        const probe = tryReattachControlSocket(currentConn, rpc).finally(() => {
          if (reattach === probe) reattach = undefined;
        });
        reattach = probe;
        await probe;
        continue;
      }
      borrowRpc(rpc);
      observeInputs(rpc);
      observeApprovals(rpc);
      quota.attach(rpc);
      if (listeners.size && observedRpc !== rpc) {
        stopObserving?.();
        observedRpc = rpc;
        controlSubscriptions.clear();
        void closePeer();
        stopObserving = changes(rpc, publish, planCallbacks);
      }
      return rpc;
    }
  };
  const quota = createCodexQuota(open, options.quotaScope, { peekScope: options.peekQuotaScope });
  const proxyPool = createCodexProxyPool({
    home: config.home,
    executable: config.executable,
    experimentalApi: config.experimentalApi,
    providers,
    injectedRpc: options.rpc,
    proxyRpc: options.proxyRpc,
    isRpcIdle: isFallbackRpcIdle,
    onConnected(rpc) {
      observeInputs(rpc);
      observeApprovals(rpc);
    },
    hasListeners: () => listeners.size > 0,
    attachObserver: (rpc) => changes(rpc, publish, planCallbacks),
    drainCheckIntervalMs: options.proxyDrainIntervalMs,
  });
  async function openForProvider(
    providerId?: string,
    requestedModel?: string,
  ): Promise<{
    rpc: CodexRpc;
    providerId: string;
    isProxy: boolean;
    profile?: ProviderProfile;
    proxyEntry?: ProxyPoolEntry;
    contextWindows?: ReadonlyMap<string, number>;
    contextWindowPolluted?: boolean;
  }> {
    if (adapterClosed) {
      throw new PierError('codex_disconnected', 'Codex adapter is closed.', 503);
    }
    const requested = providerId ?? nativeProviderId;
    if (requested === nativeProviderId) {
      return { rpc: await open(), providerId: nativeProviderId, isProxy: false };
    }
    const opened = await proxyPool.open(requested, requestedModel);
    if (!opened) {
      return { rpc: await open(), providerId: nativeProviderId, isProxy: false };
    }
    borrowRpc(opened.rpc);
    return {
      rpc: opened.rpc,
      providerId: opened.providerId,
      isProxy: true,
      profile: opened.profile,
      proxyEntry: opened.entry,
      contextWindows: opened.contextWindows,
      contextWindowPolluted: opened.contextWindowPolluted,
    };
  }
  async function readRpcFor(nativeId: string): Promise<CodexRpc> {
    const assigned = providers?.assigned(nativeId);
    if (assigned && assigned !== nativeProviderId) {
      const pooled = proxyPool.entryForThread(nativeId, assigned);
      if (pooled) {
        try {
          const rpc = await pooled.rpc;
          borrowRpc(rpc);
          return rpc;
        } catch {
          /* Fall back to native read if pooled proxy restarted. */
        }
      }
    }
    return open();
  }
  function observeLoaded(control: CodexRpc, metadata: ThreadHeader) {
    if (adapterClosed || observedRpc !== control || !control.openObserver) return;
    if (metadata.status.type === 'notLoaded') {
      joined.delete(metadata.id);
      controlSubscriptions.delete(metadata.id);
    }
    if (
      metadata.status.type !== 'active' ||
      joined.has(metadata.id) ||
      controlSubscriptions.has(metadata.id)
    )
      return;
    const { id, cwd } = metadata;
    const join = Symbol();
    joined.set(id, join);
    void (async () => {
      await requireContext(control, metadata);
      if (adapterClosed) return;
      if (!peer) {
        const opening = control.openObserver!(() => {
          if (peer !== opening) return;
          stopPeer?.();
          stopPeer = undefined;
          peer = undefined;
          joined.clear();
        }).then((link) => {
          if (peer === opening) stopPeer = changes(link, publish, planCallbacks);
          return link;
        });
        peer = opening;
      }
      const current = peer;
      const rpc = await current;
      const loaded = await owned(rpc, id);
      if (peer !== current || joined.get(id) !== join || !loaded) return;
      const { thread: joinedThread } = decode(
        z.object({ thread }),
        await rpc.request('thread/resume', { threadId: id, excludeTurns: true }),
        'thread/resume',
      );
      if (
        joinedThread.id !== id ||
        joinedThread.cwd !== cwd ||
        joinedThread.status.type !== 'active'
      ) {
        // The native turn can finish between the loaded check and resume.
        // Release this observation subscription independently of the control connection.
        await rpc.request('thread/unsubscribe', { threadId: joinedThread.id });
        if (joined.get(id) === join) joined.delete(id);
        if (joinedThread.id === id && joinedThread.cwd === cwd) return;
        throw new PierError('codex_identity', '观察端返回了其他会话。', 502);
      }
    })().catch((error) => {
      if (joined.get(id) === join) joined.delete(id);
      channel('ai-pier.codex.observation').publish({
        stage: 'join-loaded',
        threadId: id,
        code: error instanceof PierError ? error.code : 'codex_unavailable',
      });
    });
  }
  // One native snapshot for simultaneous image/HTML requests. Nothing survives a completed read or native edit.
  const mediaReads = new Map<string, Promise<FullThread>>();
  const mediaThread = (nativeId: string) => {
    let snapshot = mediaReads.get(nativeId);
    if (!snapshot) {
      const load = withBorrowScope(async () => {
        const rpc = await readRpcFor(nativeId);
        const source = await readTurns(rpc, nativeId, 'media');
        const [observed, projected] = await Promise.all([
          activity.observe(source),
          legacy.project(source),
        ]);
        return projectObservedTurn(projected, observed.activeTurnId);
      }, true);
      snapshot = load.finally(() => {
        if (mediaReads.get(nativeId) === snapshot) mediaReads.delete(nativeId);
      });
      mediaReads.set(nativeId, snapshot);
    }
    return snapshot;
  };
  const review = async (id: string, decision?: { key: string; choice: 'accept' | 'decline' }) => {
    const assigned = providers?.assigned(id);
    if (assigned && assigned !== nativeProviderId) {
      const pooled = proxyPool.entryForThread(id, assigned);
      if (!pooled) {
        reportApprovalDiagnostic({
          stage: decision ? 'decide' : 'inspect',
          outcome: 'missing_proxy_owner',
          threadId: id,
          providerId: assigned,
        });
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      const rpc = await pooled.rpc;
      borrowRpc(rpc);
      const t = await readTurns(rpc, id, 'approval');
      await requireContext(rpc, t);
      if (!waitingForApproval(t) || !(await owned(rpc, id))) {
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      return await liveApproval(rpc, t, decision, assigned);
    }
    // Only the original stdio process owns its pending requests. Socket observers can rejoin.
    while (reattach) await reattach;
    const control = connection ? await connection : options.rpc;
    if (control) borrowRpc(control);
    const rpc = control
      ? ((await control.openObserver?.(() => {})) ?? control)
      : await connectCodex(config, () => {});
    try {
      const t = await readTurns(rpc, id, 'approval');
      await requireContext(rpc, t);
      if (!waitingForApproval(t) || !(await owned(rpc, id))) {
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      return await liveApproval(rpc, t, decision, nativeProviderId);
    } finally {
      if (rpc !== control) await rpc.close?.();
    }
  };
  async function activeOwner(rpc: CodexRpc, t: FullThread) {
    const assigned = providers?.assigned(t.id);
    return (
      t.status.type === 'active' &&
      (!assigned || assigned === nativeProviderId || (await proxyPool.ownsRpc(assigned, rpc)))
    );
  }

  function interruptibleTurn(rpc: CodexRpc, t: FullThread, route: ReplyRoute) {
    return resolveInterruptibleTurn(rpc, t, route, activeOwner, owned);
  }

  async function deliveryTurn(rpc: CodexRpc, t: FullThread, route: ReplyRoute) {
    if (!(await activeOwner(rpc, t))) return;
    if (route.mode === 'steer') return route.turnId;
    // A pending user-input RPC can coexist with independent messages. Do not loosen
    // the ordinary reply route or authorize a pending approval through this path.
    const flags = t.status.activeFlags;
    if (
      acceptsDirectInput(t) &&
      flags?.length === 1 &&
      flags[0] === 'waitingOnUserInput' &&
      (await owned(rpc, t.id))
    ) {
      return t.turns.findLast((turn) => turn.status === 'inProgress')?.id;
    }
  }

  async function questionsFor(
    rpc: CodexRpc,
    t: FullThread,
    route: ReplyRoute,
    submission?: { response: QuestionResponse; requestId: string },
  ) {
    if (await activeOwner(rpc, t)) {
      if (route.mode === 'steer') {
        const sent = queuedAnswers.get(route.turnId);
        const cards = asyncCards(t, route.turnId).filter((card) => !sent?.has(card.key));
        if (!submission) return cards;
        const { response, requestId } = submission;
        const pending = cards.find((card) => card.key === response.key);
        await answerAsync(rpc, t.id, route.turnId, pending, response, requestId);
        queuedAnswers.set(route.turnId, (sent ?? new Set()).add(response.key));
        publish({ nativeId: t.id, scope: 'session' });
        return [];
      }
      if (
        acceptsDirectInput(t) &&
        t.status.activeFlags?.includes('waitingOnUserInput') &&
        t.turns.some((turn) => turn.status === 'inProgress') &&
        rpc.observe &&
        rpc.respond
      ) {
        // Observe only this already-loaded owner. A separate replay avoids feeding back into
        // the regular notification stream, and stdio owners must reuse their original channel.
        const link = (await rpc.openObserver?.(() => {})) ?? rpc;
        try {
          if (await owned(link, t.id)) return await liveQuestions(link, t, submission?.response);
        } finally {
          if (link !== rpc) await link.close?.();
        }
      }
    }
    if (submission) throw new PierError('question_stale', '该问题已失效或会话已变更。', 409);
    return [];
  }
  function resolveSelectionSource(
    thread: Pick<FullThread, 'id' | 'model' | 'reasoningEffort' | 'serviceTier'>,
    turnContext: {
      permissionMode?: string;
      serviceTierSeen?: boolean;
      serviceTier?: string;
      revision?: string;
    },
  ): CodexCurrentSelectionSource {
    const permissionMode = rememberedPermissions.get(thread.id) ?? turnContext.permissionMode;
    const serviceTier = resolveAuthoritativeCodexServiceTier({
      threadServiceTier: thread.serviceTier,
      rollout: turnContext,
      remembered: rememberedServiceTiers.get(thread.id),
      onStaleRemembered: () => rememberedServiceTiers.delete(thread.id),
    });
    return {
      model: thread.model,
      reasoningEffort: thread.reasoningEffort,
      serviceTier,
      permissionMode,
    };
  }

  async function detail(
    rpc: CodexRpc,
    source: ThreadHistory,
    toolBodies?: 'on-demand',
    bypassCache = false,
  ) {
    const read = source.observation && new Set(source.observation.readTurns);
    const projectTarget = read
      ? { ...source, turns: source.turns.filter(({ id }) => read.has(id)) }
      : source;
    const [observed, legacyProjected, context, turnContext, nativeGroups] = await Promise.all([
      activity.observe(source),
      legacy.project(projectTarget, bypassCache),
      nativeRoute(rpc, source),
      legacy.readTurnContext(source, bypassCache),
      activity.resolveNativeGroups(source),
    ]);
    const t = projectObservedTurn(source, observed.activeTurnId);
    const selectionSource = resolveSelectionSource(t, turnContext);
    const projected = mergeLivePlans(projectObservedTurn(legacyProjected, observed.activeTurnId));
    const messages = history(projected, toolBodies);
    const route =
      context.mode === 'read-only'
        ? context
        : await replyRoute(rpc, t, activity, observed.writerHeld);
    const access: Access = route.mode === 'read-only' ? route : { mode: 'reply' };
    const assigned = providers?.assigned(t.id);
    const replySelection = await projectCodexDetailSelection({
      source: selectionSource,
      assignedProviderId: assigned,
      providers,
      loadNativeCatalog: () =>
        modelCache.readForThread(rpc, undefined, { providerId: nativeProviderId }),
    });
    if (
      waitingForApproval(t) &&
      assigned &&
      assigned !== nativeProviderId &&
      !proxyPool.entryForThread(t.id, assigned)
    ) {
      reportApprovalDiagnostic({
        stage: 'detail',
        outcome: 'missing_proxy_owner',
        threadId: t.id,
        providerId: assigned,
      });
    }
    const [
      canFork,
      approvals,
      pendingQuestions,
      interruptibleTurnId,
      { steerableTurnId, queuedMessages },
    ] = await Promise.all([
      canForkThread(t, context),
      (async () =>
        context.mode === 'available' &&
        waitingForApproval(t) &&
        (await activeOwner(rpc, t)) &&
        (await owned(rpc, t.id))
          ? resolveLiveApprovals(rpc, t, assigned ?? nativeProviderId)
          : [])(),
      context.mode === 'available' ? questionsFor(rpc, projected, route) : [],
      context.mode === 'available' ? interruptibleTurn(rpc, t, route) : undefined,
      (async () => {
        const turnId = context.mode === 'available' ? await deliveryTurn(rpc, t, route) : undefined;
        const queued = turnId ? await readQueue(rpc, t.id) : undefined;
        return { steerableTurnId: turnId, queuedMessages: queued };
      })(),
    ]);
    const canReview = approvals.length > 0;
    return {
      session: {
        ...summary(t, observed, nativeGroups),
        activity: observed.activity,
      },
      access,
      canFork,
      messages,
      turns: summarizeTurns(t),
      ...(t.history && { history: t.history }),
      canReview,
      ...(approvals.length > 0 && { approvals }),
      ...(steerableTurnId && { steerableTurnId }),
      ...(queuedMessages && { queueableTurnId: steerableTurnId, queuedMessages }),
      ...(pendingQuestions.length && { pendingQuestions }),
      ...(replySelection && { replySelection }),
      ...((route.mode === 'start' || route.mode === 'resume' || route.mode === 'steer') && {
        canConfigureReply: true,
      }),
      ...(route.mode === 'resume' && { resumesOnSend: true }),
      ...(interruptibleTurnId && { interruptibleTurnId }),
    };
  }
  const adapter: Adapter = {
    agent: 'codex',
    async nativeSessionRef(nativeId) {
      return { family: 'codex', storage: await canonicalStoragePath(config.home), nativeId };
    },
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
    readQuotaAttribution: (nativeId) =>
      codexQuotaAttribution(nativeId, providers?.assigned(nativeId), open, () => {
        const launch = providers?.scope?.(nativeId),
          current = quota.scope();
        return launch &&
          current &&
          launch.quotaScopeId === current.quotaScopeId &&
          launch.accountGeneration === current.accountGeneration
          ? launch
          : undefined;
      }),
    supportsTurnDelivery: true,
    supportsImageInput: true,
    supportedWireApis: ['openai-responses'],
    forkRequiresPrompt: false,
    sessionProvider: (nativeId) => providers?.assigned(nativeId),
    async locate(nativeId) {
      const assigned = providers?.assigned(nativeId);
      const { rpc } = await openForProvider(assigned);
      const { id, cwd } = await readThread(rpc, nativeId, thread, false);
      return { nativeId: id, cwd };
    },
    async permissionModes() {
      return codexPermissionModes;
    },
    async setPermissionMode(nativeId, mode) {
      codexPermissionSettings(mode);
      const rpc = await readRpcFor(nativeId);
      const t = await readTurns(rpc, nativeId, 'control');
      await requireContext(rpc, t);
      if (t.status.type === 'active') throw codexLiveSwitchUnsupportedError();
      const route = await replyRoute(rpc, t, activity);
      if (route.mode === 'steer') throw codexLiveSwitchUnsupportedError();
      if (route.mode === 'read-only') throw new PierError('session_read_only', route.reason, 409);
      rememberedPermissions.set(nativeId, mode);
      publish({ nativeId, scope: 'session' });
      return { permissionMode: mode };
    },
    async createModels(_cwd?: string, readOptions?: CodexModelReadOptions) {
      return modelCache.readForThread(await open(), undefined, readOptions);
    },
    supportsPierMcp: !!mcp,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    async create(cwd, text, images = [], settings, creation) {
      const access = creation?.pierMcp;
      if (access && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前 Codex 来源未配置 Pier MCP。', 409);
      const servers = access && mcp?.servers(access, { requestId: creation?.requestId });
      const permission = codexPermissionSettings(settings?.permissionMode);
      const threadPermission = codexThreadPermissionSettings(settings?.permissionMode);
      const target = await openForProvider(settings?.provider, settings?.model);
      const effectiveModel =
        settings?.model ?? (target.isProxy ? target.profile?.defaultModel : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(target.rpc, undefined, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const effectiveContextWindow =
        target.isProxy && target.contextWindowPolluted && effectiveModel?.trim()
          ? target.contextWindows?.get(effectiveModel.trim())
          : undefined;
      const startConfig =
        servers || effectiveEffort || effectiveServiceTier || effectiveContextWindow
          ? {
              ...(servers && { mcp_servers: servers }),
              ...(effectiveEffort && { model_reasoning_effort: effectiveEffort }),
              ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
              ...(effectiveContextWindow && { model_context_window: effectiveContextWindow }),
            }
          : undefined;
      const rpc = target.rpc;
      const started = decode(
        z.object({ thread, serviceTier: z.string().nullish() }),
        await rpc.request('thread/start', {
          cwd,
          historyMode: 'legacy',
          ...threadPermission,
          ...(target.isProxy && { modelProvider: target.providerId }),
          ...(effectiveModel && { model: effectiveModel }),
          ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
          ...(startConfig && { config: startConfig }),
        }),
        'thread/start',
      );
      if ((await originalDirectory(started.thread.cwd)) !== cwd)
        throw new PierError('codex_identity', '新会话的工作目录与请求不一致。', 502);
      const nativeId = started.thread.id;
      rememberThreadServiceTier(
        nativeId,
        effectiveServiceTier,
        started.serviceTier,
        (await legacy.readTurnContext(started.thread)).revision,
      );
      if (target.proxyEntry) proxyPool.rememberThread(nativeId, target.proxyEntry);
      if (access) mcp!.remember(nativeId, access, { requestId: creation?.requestId });
      await providers?.remember(
        nativeId,
        target.providerId,
        target.isProxy ? undefined : quota.scope(),
      );
      if (observedRpc === rpc) controlSubscriptions.add(nativeId);
      threadIdleReaper.track(nativeId, rpc, { active: true });
      const firstInput = observeFirstInput(rpc, nativeId);
      const imageUrls = images.map((i) => 'data:' + i.mediaType + ';base64,' + i.data);
      let acceptedTurn: string | undefined;
      try {
        const result = decode(
          z.object({
            threadId: z.literal(nativeId).optional(),
            turn: z.object({
              id: z.string().regex(/\S/),
              threadId: z.literal(nativeId).optional(),
            }),
          }),
          await rpc.request('turn/start', {
            threadId: nativeId,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            input: [
              ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
              ...imageUrls.map((url) => ({ type: 'image', url })),
            ],
          }),
          'turn/start',
        );
        acceptedTurn = result.turn.id;
        await firstInput.confirm(
          acceptedTurn,
          { ...(text && { text }), ...(imageUrls.length && { imageUrls }) },
          () => readThread(rpc, nativeId, fullThread, true),
        );
        if (settings?.permissionMode) rememberedPermissions.set(nativeId, settings.permissionMode);
        return { nativeId, turnId: acceptedTurn };
      } catch (error) {
        if (acceptedTurn) {
          channel('ai-pier.codex.observation').publish({
            stage: 'creation-history',
            threadId: nativeId,
            turnId: acceptedTurn,
            code:
              error instanceof PierError
                ? error.code
                : error instanceof Error
                  ? error.name
                  : 'unknown',
          });
          throw new PierError(
            'delivery_unknown',
            `Codex 已接收首条消息，但新会话 ${nativeId} 的历史暂未能确认。请核对原会话，避免重复发送。`,
            502,
          );
        }
        throw new PierError(
          'delivery_unknown',
          `已创建 Codex 会话 ${nativeId}，首条消息的投递状态未确认，请在会话列表中核对。`,
          502,
        );
      } finally {
        if (!acceptedTurn) threadIdleReaper.markIdle(nativeId);
        firstInput.close();
      }
    },
    async fork(nativeId, forkOptions) {
      const sourceRpc = await readRpcFor(nativeId);
      const sourceThread = await readThread(sourceRpc, nativeId, thread, false);
      if (!forkOptions.settings?.provider) {
        await requireContext(sourceRpc, sourceThread);
      }
      const readOnlyFork = forkOptions.settings?.permissionMode === 'read-only';
      const cwd = readOnlyFork
        ? await originalDirectory(sourceThread.cwd)
        : await writableDirectory(sourceThread.cwd);
      if (!cwd)
        throw new PierError(
          'invalid_directory',
          readOnlyFork
            ? '原会话的工作目录不可访问，无法 Fork。'
            : '原会话的工作目录不可访问或不可写，无法执行可写 Fork。',
          409,
        );
      const { text, images = [], settings, pierMcp, requestId } = forkOptions;
      const permission = codexPermissionSettings(settings?.permissionMode);
      const threadPermission = codexThreadPermissionSettings(settings?.permissionMode);
      const assignedProviderId = providers?.assigned(nativeId);
      const sourceProviderId = assignedProviderId ?? nativeProviderId;
      const targetProviderId = settings?.provider ?? sourceProviderId;
      const sameProvider = targetProviderId === sourceProviderId;
      const requestedForkModel =
        settings?.model ?? (sameProvider ? (sourceThread.model ?? undefined) : undefined);
      const target = await openForProvider(targetProviderId, requestedForkModel);
      const effectiveModel =
        settings?.model ??
        (target.isProxy
          ? sameProvider
            ? (sourceThread.model ?? target.profile?.defaultModel)
            : target.profile?.defaultModel
          : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(target.rpc, undefined, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前 Codex 来源未配置 Pier MCP。', 409);
      const servers = inheritedMcp ? mcp!.servers(inheritedMcp, { requestId }) : undefined;
      const effectiveContextWindow =
        target.isProxy && target.contextWindowPolluted && effectiveModel?.trim()
          ? target.contextWindows?.get(effectiveModel.trim())
          : undefined;
      const forkConfig =
        servers || effectiveEffort || effectiveServiceTier || effectiveContextWindow
          ? {
              ...(servers && { mcp_servers: servers }),
              ...(effectiveEffort && { model_reasoning_effort: effectiveEffort }),
              ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
              ...(effectiveContextWindow && { model_context_window: effectiveContextWindow }),
            }
          : undefined;
      const preparedRollout = await prepareForkRollout({
        home: config.home,
        sourceThread,
        sourceRpc,
        sourceProviderId,
        sourceHasExplicitProviderBinding: assignedProviderId !== undefined,
        target,
      });
      const forkedId = await runWithForkRolloutCleanup(preparedRollout, nativeId, async () => {
        const forked = decode(
          z.object({ thread, serviceTier: z.string().nullish() }),
          await target.rpc.request('thread/fork', {
            threadId: nativeId,
            ...(preparedRollout.path && { path: preparedRollout.path }),
            cwd,
            excludeTurns: true,
            ...threadPermission,
            ...(target.isProxy && { modelProvider: target.providerId }),
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            ...(forkConfig && { config: forkConfig }),
          }),
          'thread/fork',
        );
        if (forked.thread.id === nativeId)
          throw new PierError('codex_identity', 'Codex Fork 未生成独立的新会话标识。', 502);
        const nextId = forked.thread.id;
        rememberThreadServiceTier(
          nextId,
          effectiveServiceTier,
          forked.serviceTier,
          (await legacy.readTurnContext(forked.thread)).revision,
        );
        if (target.proxyEntry) proxyPool.rememberThread(nextId, target.proxyEntry);
        if (inheritedMcp) mcp!.remember(nextId, inheritedMcp, { requestId });
        await providers?.remember(
          nextId,
          target.providerId,
          target.isProxy ? undefined : quota.scope(),
        );
        if (observedRpc === target.rpc) controlSubscriptions.add(nextId);
        threadIdleReaper.track(nextId, target.rpc, {
          active: Boolean(text?.trim() || images.length),
        });
        return nextId;
      });

      if (!text?.trim() && !images.length) {
        if (settings?.permissionMode) rememberedPermissions.set(forkedId, settings.permissionMode);
        return { nativeId: forkedId };
      }
      const identity = requestId ? { clientMessageId: requestId } : {};
      let result: { turn: { id: string } };
      try {
        result = decode(
          z.object({ turn: z.object({ id: z.string() }) }),
          await target.rpc.request('turn/start', {
            threadId: forkedId,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...(effectiveServiceTier && { serviceTier: effectiveServiceTier }),
            ...(requestId && { clientUserMessageId: requestId }),
            input: [
              ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
              ...images.map((i) => ({
                type: 'image',
                url: 'data:' + i.mediaType + ';base64,' + i.data,
              })),
            ],
          }),
          'turn/start',
        );
      } catch (error) {
        threadIdleReaper.markIdle(forkedId);
        throw error;
      }
      if (settings?.permissionMode) rememberedPermissions.set(forkedId, settings.permissionMode);
      return { nativeId: forkedId, turnId: result.turn.id, ...identity };
    },
    async observe(listener) {
      listeners.add(listener);
      proxyPool.attachObservers();
      try {
        await open();
      } catch (error) {
        // The subscription belongs to this adapter. A later independent catalog/read can establish
        // the transport after the native owner starts. No native call is replayed.
        channel('ai-pier.codex.observation').publish({
          stage: 'connect',
          code: error instanceof PierError ? error.code : 'codex_unavailable',
        });
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stopObserving?.();
          stopObserving = undefined;
          observedRpc = undefined;
          proxyPool.detachObservers();
          void closePeer();
        }
      };
    },
    async lookup(nativeId) {
      return (
        await activity.sessions([
          await readThread(await readRpcFor(nativeId), nativeId, thread, false),
        ])
      )[0];
    },
    inspectApprovals: (id) => review(id),
    async answerQuestion(nativeId, response, requestId) {
      const rpc = await readRpcFor(nativeId);
      const t = await legacy.project(await readTurns(rpc, nativeId, { turns: 1 }));
      await requireContext(rpc, t);
      await questionsFor(rpc, t, await replyRoute(rpc, t, activity), { response, requestId });
    },
    async decideApproval(id, key, decision) {
      // Codex's review protocol only carries once accept/decline; its cards never
      // project `always`. Reject it explicitly instead of collapsing it to accept.
      if (decision === 'always') {
        throw new PierError(
          'approval_choice_unsupported',
          '当前 Codex 来源不支持“始终允许此会话”，请选择“允许这一次”或“拒绝”。',
          409,
        );
      }
      await review(id, { key, choice: decision });
    },
    async list(reportIssue, scan) {
      let rpc: Awaited<ReturnType<typeof open>>;
      try {
        rpc = await open();
      } catch (error) {
        // Codex list is RPC-only: without the CLI there is no local catalog to
        // fall back to, so degrade to an empty list and surface a gentle warning.
        if (error instanceof PierError && error.code === 'cli_not_installed') {
          reportIssue?.(error);
          return [];
        }
        throw error;
      }
      const resolveAuthoritative = async (nativeId: string) => {
        try {
          return await readThread(rpc, nativeId, thread, false);
        } catch (error) {
          if (error instanceof PierError && error.code === 'session_not_found') return undefined;
          throw error;
        }
      };
      const baseListParams = {
        sortKey: 'updated_at',
        modelProviders: [],
        // Omit sourceKinds so Codex applies its native interactive-source default,
        // matching Codex Desktop/CLI and excluding background `codex exec` runs.
      };
      const uniqueThreads =
        scan === 'reconcile'
          ? await (async () => {
              // Run the bounded disk walk before the fast state-DB snapshot so any thread
              // updated or loaded during the disk walk reflects the freshest state-DB view,
              // while huge session directories fall back cleanly to state-DB instead of
              // timing out the entire catalog source.
              const diskResult =
                reconcileMode === 'local' && diskReconcileBudgetMs > 0
                  ? { threads: await rolloutIndex.scanSessions(), partial: false }
                  : await readReconcileDiskThreads(rpc, baseListParams);
              if (diskResult.partial) {
                reportIssue?.(
                  new PierError(
                    'catalog_partial',
                    '磁盘目录扫描耗时较长，本次对账已回退为索引库结果，未入库历史会话将保持保留。',
                    504,
                    'warning',
                  ),
                );
              }
              const indexedThreads = await pageAll(
                rpc,
                'thread/list',
                { ...baseListParams, useStateDbOnly: true },
                thread,
              );
              return mergeReconciledThreads(
                indexedThreads,
                diskResult.threads,
                resolveAuthoritative,
              );
            })()
          : await reconcileListedThreads(
              await pageAll(
                rpc,
                'thread/list',
                { ...baseListParams, ...(scan === 'indexed' && { useStateDbOnly: true }) },
                thread,
              ),
              resolveAuthoritative,
            );
      const proxyEntries = proxyPool.allEntries();
      if (proxyEntries.length > 0) {
        const byId = new Map(uniqueThreads.map((item) => [item.id, item]));
        for (const entry of proxyEntries) {
          if (entry.closing) continue;
          const proxyRpc = await entry.rpc;
          borrowRpc(proxyRpc);
          const loadedIds = await pageAll(proxyRpc, 'thread/loaded/list', {}, z.string());
          for (const loadedId of loadedIds) {
            try {
              const live = await readThread(proxyRpc, loadedId, thread, false);
              if (live.ephemeral) continue;
              proxyPool.rememberThread(live.id, entry);
              byId.set(live.id, live);
            } catch (error) {
              if (error instanceof PierError && error.code === 'session_not_found') continue;
              throw error;
            }
          }
        }
        return activity.sessions([...byId.values()]);
      }
      return activity.sessions(uniqueThreads);
    },
    async read(nativeId, options?: InternalDetailReadOptions) {
      const rpc = await readRpcFor(nativeId);
      if (options?.proseOnly && options?.bypassCache) {
        const rawMetadata = await readThread(rpc, nativeId, thread, false);
        const metadata = rawMetadata.path
          ? rawMetadata
          : {
              ...rawMetadata,
              path: (await rolloutIndex.findPathById(nativeId)) ?? rawMetadata.path,
            };
        const fast = await readCodexRolloutProseDetail({
          home: config.home,
          metadata,
          resolveContext: () => nativeRoute(rpc, metadata),
          resolveNativeGroups: () => activity.resolveNativeGroups(metadata),
          recentTurns: options.recentTurns,
        });
        if (fast) return fast;
      }
      const t = await readTurns(
        rpc,
        nativeId,
        options?.recentTurns !== undefined ? { turns: options.recentTurns } : 'full',
        (metadata) => observeLoaded(rpc, metadata),
      );
      return detail(rpc, t, options?.toolBodies, options?.bypassCache === true);
    },
    async readObserved(nativeId, request) {
      const rpc = await readRpcFor(nativeId);
      const t = await readTurns(rpc, nativeId, { observe: request }, (metadata) =>
        observeLoaded(rpc, metadata),
      );
      return { detail: await detail(rpc, t), history: t.observation };
    },
    async readHistory(nativeId, request) {
      const source = await readTurns(await readRpcFor(nativeId), nativeId, request);
      const [observed, legacyProjected] = await Promise.all([
        activity.observe(source),
        legacy.project(source),
      ]);
      const t = projectObservedTurn(source, observed.activeTurnId);
      const projected = mergeLivePlans(projectObservedTurn(legacyProjected, observed.activeTurnId));
      return {
        source: { nativeId: t.id, cwd: t.cwd },
        messages: history(projected, request.toolBodies),
        turns: summarizeTurns(t),
        history: t.history,
      };
    },
    async readToolBody(nativeId, ref) {
      const rpc = await readRpcFor(nativeId);
      const source = await readThread(rpc, nativeId, thread, false);
      if (source.historyMode === 'legacy') {
        const item = await legacy.readItem(source, ref.turnId, ref.itemId);
        if (!item) throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
        return {
          source: { nativeId: source.id, cwd: source.cwd },
          body: readToolBody(item, ref, nativeId),
        };
      }
      if (source.historyMode !== 'paginated')
        throw new PierError('tool_body_unavailable', '此会话没有可加载的工具详情。', 404);
      const method = 'thread/items/read';
      const { data } = decode(
        z.object({ data: z.array(turnItem).max(1) }),
        await rpc.request(method, {
          threadId: nativeId,
          turnId: ref.turnId,
          itemIds: [ref.itemId],
        }),
        method,
      );
      const [entry] = data;
      if (!entry) throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
      if (entry.turnId !== ref.turnId || entry.item.id !== ref.itemId)
        throw new PierError('codex_identity', 'Codex 返回了其他工具记录。', 502);
      return {
        source: { nativeId: source.id, cwd: source.cwd },
        body: readToolBody(entry.item, ref, nativeId),
      };
    },
    async interrupt(nativeId, turnId) {
      const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
      const ownedEntry =
        assigned !== nativeProviderId ? proxyPool.entryForThread(nativeId, assigned) : undefined;
      const rpc = ownedEntry
        ? await ownedEntry.rpc.then((connected) => {
            borrowRpc(connected);
            return connected;
          })
        : (await openForProvider(assigned)).rpc;
      const t = await readTurns(rpc, nativeId, 'control');
      await requireContext(rpc, t);
      const route = await replyRoute(rpc, t, activity);
      const activeTurnId = await interruptibleTurn(rpc, t, route);
      if (!activeTurnId || activeTurnId !== turnId)
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      const result = await rpc.request('turn/interrupt', { threadId: nativeId, turnId });
      if (!z.object({}).safeParse(result).success)
        throw new PierError('delivery_unknown', 'Codex 中断回执无效，请核对原轮次。', 502);
    },
    async readImage(nativeId, key) {
      return readNativeImage(await mediaThread(nativeId), key);
    },
    async readHtml(nativeId, key) {
      return readVisualization(config.home, await mediaThread(nativeId), key);
    },
    async replyModels(nativeId, readOptions?: CodexModelReadOptions) {
      const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
      const rpc = await readRpcFor(nativeId);
      const t = await readTurns(rpc, nativeId, 'control');
      await requireContext(rpc, t);
      const route = await replyRoute(rpc, t, activity);
      if (route.mode !== 'start' && route.mode !== 'resume' && route.mode !== 'steer') {
        throw new PierError(
          'reply_settings_unavailable',
          '模型和思考深度可在开始新一轮时设置。',
          409,
        );
      }
      const turnContext = await legacy.readTurnContext(t);
      const selectionSource = resolveSelectionSource(t, turnContext);
      if (assigned !== nativeProviderId) {
        if (providers?.models) {
          const catalog = await providers.models(assigned, {
            refresh: readOptions?.refresh,
            currentModel: t.model ?? undefined,
            currentEffort: t.reasoningEffort ?? undefined,
          });
          return attachProxyCurrent(catalog, selectionSource);
        }
        const profile = providers?.list().find((item) => item.id === assigned);
        if (profile && profile.mode === 'proxy') {
          return buildCodexProxyFallbackCatalog(profile, selectionSource);
        }
      }
      return modelCache.readForThread(rpc, selectionSource, {
        ...readOptions,
        providerId: assigned,
      });
    },
    async send(nativeId, text, images = [], settings, context) {
      const assigned = providers?.assigned(nativeId) ?? nativeProviderId;
      const delivery = context?.delivery;
      if (delivery && settings)
        throw new PierError('reply_settings_unavailable', '引导和排队沿用当前会话设置。', 409);
      if (settings?.provider && settings.provider !== assigned) {
        throw new PierError(
          'fork_required',
          '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
          409,
        );
      }
      const retiredOwner =
        !delivery && !settings?.model && assigned !== nativeProviderId
          ? proxyPool.entryForThread(nativeId, assigned)
          : undefined;
      const target = delivery
        ? {
            rpc: await readRpcFor(nativeId),
            providerId: assigned,
            isProxy: assigned !== nativeProviderId,
            profile: undefined,
            proxyEntry: undefined,
            contextWindows: undefined,
            contextWindowPolluted: false,
          }
        : retiredOwner?.retired
          ? await retiredOwner.rpc.then((connected) => {
              borrowRpc(connected);
              return {
                rpc: connected,
                providerId: assigned,
                isProxy: true,
                profile: providers?.list().find((item) => item.id === assigned),
                proxyEntry: retiredOwner,
                contextWindows: retiredOwner.contextWindows,
                contextWindowPolluted: retiredOwner.contextWindowPolluted,
              };
            })
          : await openForProvider(assigned, settings?.model);
      const rpc = target.rpc;
      const t = await readTurns(rpc, nativeId, 'control');
      await requireContext(rpc, t);
      let route = await replyRoute(rpc, t, activity);
      if (delivery) {
        const turnId = await deliveryTurn(rpc, t, route);
        if (!turnId || turnId !== delivery.turnId)
          throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
        route = { mode: 'steer', turnId };
      }
      if (route.mode === 'read-only') throw new PierError('session_read_only', route.reason, 409);
      const input = [
        ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
        ...images.map((i) => ({ type: 'image', url: 'data:' + i.mediaType + ';base64,' + i.data })),
      ];
      const clientMessageId = context?.requestId;
      const identity = clientMessageId ? { clientMessageId } : {};
      const params = {
        threadId: nativeId,
        input,
        ...(clientMessageId && { clientUserMessageId: clientMessageId }),
      };
      if (delivery?.mode === 'queue') {
        if (!rpc.experimentalApi)
          throw new PierError('queue_unavailable', '当前 Codex 实例不支持原生排队。', 409);
        if (!clientMessageId) throw new PierError('invalid_request', '排队消息缺少请求标识。', 400);
        const method = 'thread/queue/add';
        const { queuedSubmission: queued } = decode(
          z.object({
            queuedSubmission: queuedSubmission.extend({
              clientUserMessageId: z.literal(clientMessageId),
            }),
          }),
          await rpc.request(method, params),
          method,
        );
        publish({ nativeId, scope: 'session' });
        return { nativeId, queuedId: queued.id, clientMessageId };
      }
      if (route.mode === 'steer') {
        const currentPermission =
          rememberedPermissions.get(nativeId) ?? (await legacy.readPermissionMode(t));
        const changesSettings = Boolean(
          settings &&
          (settings.model ||
            settings.effort ||
            hasRawServiceTier(settings) ||
            settings.provider ||
            (settings.permissionMode && settings.permissionMode !== currentPermission)),
        );
        if (changesSettings)
          throw new PierError(
            'reply_settings_unavailable',
            '本轮正在执行，请在下一轮更换模型或思考深度。',
            409,
          );
        const method = 'turn/steer';
        threadIdleReaper.markActive(nativeId, rpc);
        const result = decode(
          z.object({ turnId: z.literal(route.turnId) }),
          await rpc.request(method, { ...params, expectedTurnId: route.turnId }),
          method,
        );
        return { nativeId, turnId: result.turnId, ...identity };
      }
      const effectivePermissionMode =
        settings?.permissionMode ?? rememberedPermissions.get(nativeId);
      const permission = codexPermissionSettings(effectivePermissionMode);
      const threadPermission = codexThreadPermissionSettings(effectivePermissionMode);
      const effectiveModel =
        settings?.model ?? (target.isProxy ? target.profile?.defaultModel : undefined);
      const { effectiveEffort, effectiveServiceTier } = await resolveCodexReplySettings({
        isProxy: target.isProxy,
        providerId: target.providerId,
        settings,
        hasImages: images.length > 0,
        effectiveModel,
        fallbackModel: t.model ?? undefined,
        providers,
        loadNativeCatalog: () =>
          modelCache.readForThread(rpc, t, { providerId: target.providerId }),
        resolveProxyEffort: resolveCodexProxyEffort,
      });
      const preTurnContext = await legacy.readTurnContext(t);
      const preTurnRolloutRevision = preTurnContext.revision;
      const priorServiceTier = resolveAuthoritativeCodexServiceTier({
        threadServiceTier: t.serviceTier,
        rollout: preTurnContext,
        remembered: rememberedServiceTiers.get(nativeId),
      });
      const clearStaleServiceTier =
        !effectiveServiceTier &&
        (await shouldClearStaleCodexServiceTier({
          isProxy: target.isProxy,
          providerId: target.providerId,
          targetModel: effectiveModel ?? t.model ?? undefined,
          priorServiceTier,
          providers,
          loadNativeCatalog: () =>
            modelCache.readForThread(rpc, t, { providerId: target.providerId }),
        }));
      const serviceTierParam = effectiveServiceTier
        ? { serviceTier: effectiveServiceTier }
        : clearStaleServiceTier
          ? { serviceTier: null }
          : {};
      if (route.mode === 'resume') {
        // The native server acquires the original thread's writer lock. Only an explicit send can claim it.
        const access = mcp?.access(nativeId);
        const resumeModel = (effectiveModel ?? t.model ?? undefined)?.trim();
        const resumeContextWindow =
          target.isProxy && target.contextWindowPolluted && resumeModel
            ? target.contextWindows?.get(resumeModel)
            : undefined;
        const resumeConfig =
          access || effectiveServiceTier || clearStaleServiceTier || resumeContextWindow
            ? {
                ...(access && { mcp_servers: mcp!.servers(access, { nativeId }) }),
                ...(effectiveServiceTier && { service_tier: effectiveServiceTier }),
                ...(clearStaleServiceTier && { service_tier: null }),
                ...(resumeContextWindow && { model_context_window: resumeContextWindow }),
              }
            : undefined;
        const resumedPayload = decode(
          z.object({ thread, serviceTier: z.string().nullish() }),
          await rpc.request('thread/resume', {
            threadId: nativeId,
            excludeTurns: true,
            ...threadPermission,
            ...(target.isProxy && { modelProvider: target.providerId }),
            ...(effectiveModel && { model: effectiveModel }),
            ...serviceTierParam,
            ...(resumeConfig && { config: resumeConfig }),
          }),
          'thread/resume',
        );
        const { thread: resumed } = resumedPayload;
        if (resumed.id !== nativeId || (await originalDirectory(resumed.cwd)) !== route.cwd)
          throw new PierError('codex_identity', '恢复结果与原会话的身份或目录不一致。', 502);
        if (
          resumed.status.type !== 'idle' ||
          resumed.status.activeFlags?.length ||
          resumed.canAcceptDirectInput === false
        )
          throw new PierError('session_read_only', '恢复后的会话当前无法开始下一轮。', 409);
        rememberThreadServiceTier(
          nativeId,
          effectiveServiceTier,
          clearStaleServiceTier ? null : resumedPayload.serviceTier,
          preTurnRolloutRevision,
        );
        if (target.proxyEntry) proxyPool.rememberThread(nativeId, target.proxyEntry);
        if (observedRpc === rpc) controlSubscriptions.add(nativeId);
        threadIdleReaper.track(nativeId, rpc, { active: true });
      }
      const method = 'turn/start';
      threadIdleReaper.markActive(nativeId, rpc);
      let result: { turn: { id: string } };
      try {
        result = decode(
          z.object({ turn: z.object({ id: z.string() }) }),
          await rpc.request(method, {
            ...params,
            ...permission,
            ...(effectiveModel && { model: effectiveModel }),
            ...(effectiveEffort && { effort: effectiveEffort }),
            ...serviceTierParam,
          }),
          method,
        );
      } catch (error) {
        threadIdleReaper.markIdle(nativeId);
        throw error;
      }
      if (effectiveServiceTier) {
        rememberedServiceTiers.set(nativeId, {
          tier: effectiveServiceTier,
          rolloutRevision: preTurnRolloutRevision,
        });
      } else if (clearStaleServiceTier) {
        rememberedServiceTiers.set(nativeId, {
          tier: undefined,
          rolloutRevision: preTurnRolloutRevision,
        });
      } else if (settings?.model && settings.model !== t.model) {
        rememberedServiceTiers.delete(nativeId);
      }
      if (settings?.permissionMode) rememberedPermissions.set(nativeId, settings.permissionMode);
      return { nativeId, turnId: result.turn.id, ...identity };
    },
    async close() {
      adapterClosed = true;
      threadIdleReaper.clear();
      rememberedPermissions.clear();
      rememberedServiceTiers.clear();
      queuedAnswers.clear();
      inFlightDiskWalk = undefined;
      diskReconcileCooldownUntil = 0;
      nextControlSocketProbeAt = 0;
      stopObserving?.();
      listeners.clear();
      livePlans.clear();
      modelCache.clear();
      quota.close();
      await closePeer();
      await proxyPool.close();
      const active = connection;
      connection = undefined;
      const rpc = options.rpc ?? (active ? await active.catch(() => undefined) : undefined);
      await Promise.all([
        Promise.resolve()
          .then(() => rpc?.close?.())
          .catch(() => undefined),
        reattach?.catch(() => undefined),
        ...closingFallbacks,
      ]);
    },
  };
  const wrap = <Args extends unknown[], Result>(
    fn: ((...args: Args) => Promise<Result>) | undefined,
  ): ((...args: Args) => Promise<Result>) | undefined =>
    fn ? (...args: Args) => withBorrowScope(() => fn(...args)) : undefined;
  return {
    ...adapter,
    readQuota: wrap(adapter.readQuota),
    readQuotaAttribution: wrap(adapter.readQuotaAttribution),
    locate: wrap(adapter.locate),
    setPermissionMode: wrap(adapter.setPermissionMode),
    createModels: wrap(adapter.createModels),
    create: wrap(adapter.create),
    fork: wrap(adapter.fork),
    observe: wrap(adapter.observe),
    lookup: wrap(adapter.lookup)!,
    inspectApprovals: wrap(adapter.inspectApprovals),
    answerQuestion: wrap(adapter.answerQuestion),
    decideApproval: wrap(adapter.decideApproval),
    list: wrap(adapter.list)!,
    read: wrap(adapter.read)!,
    readObserved: wrap(adapter.readObserved),
    readHistory: wrap(adapter.readHistory),
    readToolBody: wrap(adapter.readToolBody),
    interrupt: wrap(adapter.interrupt),
    readImage: wrap(adapter.readImage),
    readHtml: wrap(adapter.readHtml),
    replyModels: wrap(adapter.replyModels),
    send: wrap(adapter.send)!,
  };
}

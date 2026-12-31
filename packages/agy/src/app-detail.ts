import {
  PierError,
  type Access,
  type Activity,
  type ActivityWaitItem,
  type HistoryObservationRequest,
  type NativeDetail,
  type NativeObservation,
  type ReplyModels,
  type ReplySettings,
  type TranscriptPage,
  type TurnDelivery,
} from '@ai-pier/core';
import type { BridgeHealth, BridgeHealthReadResolution, SidecarHealthState } from './app-bridge.ts';
import { mergeAppModels } from './app-models.ts';
import { capturePendingTurnAnchor, isNativeSessionRunning } from './app-overlay.ts';
import type { AppSteerContext } from './app-send.ts';
import { currentSelection } from './protocol.ts';
import {
  buildAgyProseDetail,
  readAgyProseTranscript,
  type ActiveChildSummary,
  type InternalDetailReadOptions,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { resolveDetailProjection, startFastDetailReads } from './transcript-observe-reader.ts';
import { attachTailBeforeCursor } from './transcript-tail-reader.ts';

export const APP_READ_ONLY_REASON =
  '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';
export const APP_READ_ONLY_ACCESS: Access = { mode: 'read-only', reason: APP_READ_ONLY_REASON };
export const APP_DISCONNECTED_READ_ONLY_REASON =
  'Antigravity App Sidecar 连接已断开，当前仅可查看，恢复后将自动解锁续聊。';
export const APP_DISCONNECTED_READ_ONLY_ACCESS: Access = {
  mode: 'read-only',
  reason: APP_DISCONNECTED_READ_ONLY_REASON,
};
export const APP_BRIDGE_BUSY_REASON = 'Antigravity App Sidecar 暂时繁忙，请稍后重试。';

export function resolveAppReadAccess(resolution: BridgeHealthReadResolution): Access {
  if (resolution.health?.canSend) {
    return { mode: 'reply' };
  }
  return resolution.state === 'disconnected'
    ? APP_DISCONNECTED_READ_ONLY_ACCESS
    : APP_READ_ONLY_ACCESS;
}

export function createAppBridgeUnavailableError(
  state: SidecarHealthState,
  action: 'send' | 'create',
): PierError {
  if (state === 'degraded') {
    return new PierError('agy_app_bridge_error', APP_BRIDGE_BUSY_REASON, 503);
  }
  if (action === 'create') {
    return new PierError(
      'create_unavailable',
      state === 'disconnected'
        ? 'Antigravity App Sidecar 连接已断开，请确认 Antigravity App 及 Pier Sidecar 正常运行后再试。'
        : 'Antigravity App Sidecar 桥接未运行，请先打开 Antigravity App 并启用 Pier Sidecar 后再试。',
      409,
    );
  }
  return new PierError(
    'session_read_only',
    state === 'disconnected' ? APP_DISCONNECTED_READ_ONLY_REASON : APP_READ_ONLY_REASON,
    409,
  );
}

export function appDiagnosticCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'unavailable';
}

export function resolveSteerableTurnId(
  access: Access,
  activity: Activity,
  page: Pick<TranscriptPage, 'turns'>,
  snapshot: Pick<TranscriptSnapshot, 'ranges'>,
): string | undefined {
  if (access.mode !== 'reply' || activity.state !== 'running') {
    return undefined;
  }
  return page.turns?.at(-1)?.id?.trim() || snapshot.ranges.at(-1)?.id?.trim() || 'active';
}

export interface BuildAgyAppDetailInput {
  session: StoredSession;
  access: Access;
  activity: Activity;
  page: TranscriptPage;
  snapshot: TranscriptSnapshot;
  replySelection?: ReplySettings;
}

export function buildAgyAppDetail({
  session,
  access,
  activity,
  page,
  snapshot,
  replySelection,
}: BuildAgyAppDetailInput): NativeDetail {
  const steerableTurnId = resolveSteerableTurnId(access, activity, page, snapshot);
  return {
    session: {
      nativeId: session.nativeId,
      title: session.title,
      cwd: session.cwd,
      updatedAt: session.updatedAt,
      activity,
    },
    access,
    // Agy App allows pre-configuring next-turn/queued model settings while running;
    // Web/React clients withhold `settings` during live steer to align with Core's 409 guard.
    ...(access.mode === 'reply' && { canConfigureReply: true }),
    ...page,
    ...(steerableTurnId && { steerableTurnId }),
    ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
    ...(replySelection && { replySelection }),
  };
}

export function assertSupportedAppDelivery(delivery?: TurnDelivery): { isSteer: boolean } {
  if (!delivery) return { isSteer: false };
  if (delivery.mode !== 'steer') {
    throw new PierError(
      'delivery_unavailable',
      'Agy App 运行中仅支持直接插话（steer）或由 Pier 排队发送。',
      409,
    );
  }
  if (!delivery.turnId?.trim()) {
    throw new PierError('delivery_unavailable', '缺少有效的活跃轮次标识，无法直接插话。', 409);
  }
  return { isSteer: true };
}

export function waitSignatureFor(children: readonly ActiveChildSummary[]): string {
  return children
    .map((child) => `${child.id}:${child.status}:${child.notFullyIdle ? 1 : 0}`)
    .sort()
    .join('|');
}

function summarySignature(session: StoredSession): string {
  return [
    session.nativeStatus ?? '',
    session.notFullyIdle ? '1' : '0',
    session.updatedAt,
    session.title,
  ].join('\0');
}

export interface SummaryChangeTracker {
  readonly initialized: boolean;
  record(sessions: readonly StoredSession[], waitByParent?: ReadonlyMap<string, string>): string[];
}

export function createAppSteerContextStore(maxEntries = 64) {
  const contexts = new Map<string, AppSteerContext>();
  return {
    peek: (nativeId: string) => contexts.get(nativeId),
    record(
      nativeId: string,
      snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges' | 'lastReplyModel'>,
      baseTurnCountOverride?: number,
    ) {
      const baseAnchor = capturePendingTurnAnchor(snapshot);
      contexts.delete(nativeId);
      contexts.set(nativeId, {
        ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
        baseTurnCount: baseTurnCountOverride ?? snapshot.ranges.length,
        baseMessageCount: snapshot.messages.length,
        ...(baseAnchor && { baseAnchor }),
      });
      if (contexts.size > maxEntries) {
        const oldest = contexts.keys().next().value;
        if (oldest !== undefined) contexts.delete(oldest);
      }
    },
    recordSubmittedModel(nativeId: string, model: string | undefined) {
      if (!model) return;
      const prev = contexts.get(nativeId);
      if (prev) contexts.set(nativeId, { ...prev, lastReplyModel: model });
    },
    clear: () => contexts.clear(),
  };
}

export function createSummaryChangeTracker(): SummaryChangeTracker {
  const summarySignatures = new Map<string, string>();
  const waitSignatures = new Map<string, string>();
  let initialized = false;

  return {
    get initialized(): boolean {
      return initialized;
    },
    record(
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
        if (initialized && (prev !== next || (waitByParent && prevWait !== nextWait))) {
          changed.push(session.nativeId);
        }
        summarySignatures.set(session.nativeId, next);
        waitSignatures.set(session.nativeId, nextWait);
      }
      for (const id of [...summarySignatures.keys()]) {
        if (!seen.has(id)) {
          summarySignatures.delete(id);
          waitSignatures.delete(id);
          if (initialized) changed.push(id);
        }
      }
      initialized = true;
      return changed;
    },
  };
}

export interface ReadAgyAppProseDetailDeps {
  profile: string;
  detailHealthWaitMs: number;
  requireSession: (nativeId: string) => Promise<StoredSession>;
  probeHealth: () => Promise<BridgeHealth | undefined>;
  resolveReadHealth: (
    probePromise: Promise<BridgeHealth | undefined>,
    waitMs: number,
  ) => Promise<BridgeHealthReadResolution>;
  checkWriters: (
    profile: string,
    nativeIds: readonly string[],
    options?: { fresh?: boolean },
  ) => Promise<Set<string>>;
  waitingForSession: (
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ) => Promise<ActivityWaitItem[]>;
  activityFor: (
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ) => Activity;
}

export async function readAgyAppProseDetail(
  deps: ReadAgyAppProseDetailDeps,
  nativeId: string,
  readOptions: InternalDetailReadOptions,
): Promise<NativeDetail> {
  const bypassCache = readOptions.bypassCache === true;
  const session = await deps.requireSession(nativeId);
  const healthPromise = deps.probeHealth();
  const writersPromise = deps.checkWriters(
    deps.profile,
    [nativeId],
    bypassCache ? { fresh: true } : undefined,
  );
  const [writers, prose] = await Promise.all([
    writersPromise,
    readAgyProseTranscript(deps.profile, nativeId, { recentTurns: readOptions.recentTurns }),
  ]);
  const isRunning = isNativeSessionRunning(session, writers);
  const [waiting, healthResolution] = await Promise.all([
    deps.waitingForSession(session, undefined, isRunning),
    deps.resolveReadHealth(healthPromise, deps.detailHealthWaitMs),
  ]);
  const activity = deps.activityFor(session, writers, waiting);
  const access = resolveAppReadAccess(healthResolution);
  return buildAgyProseDetail({ session, access, activity, prose });
}

export interface ExecuteAppDetailReadDeps {
  profile: string;
  detailHealthWaitMs: number;
  requireSession: (nativeId: string) => Promise<StoredSession>;
  probeHealth: () => Promise<BridgeHealth | undefined>;
  resolveReadHealth: (
    probePromise: Promise<BridgeHealth | undefined>,
    waitMs: number,
  ) => Promise<BridgeHealthReadResolution>;
  checkWriters: (
    profile: string,
    nativeIds: readonly string[],
    options?: { fresh?: boolean },
  ) => Promise<Set<string>>;
  hydrateOverlay: (nativeId: string) => Promise<void>;
  canOverlayOnTail: (nativeId: string, hasEarlier: boolean, firstTailTurnId?: string) => boolean;
  waitingForSession: (
    session: StoredSession,
    activeChildren?: readonly ActiveChildSummary[],
    isRunning?: boolean,
  ) => Promise<ActivityWaitItem[]>;
  activityFor: (
    session: StoredSession,
    writers: ReadonlySet<string>,
    waiting?: readonly ActivityWaitItem[],
  ) => Activity;
  applyOverlay: (
    nativeId: string,
    snapshot: TranscriptSnapshot,
    applyOptions?: { isRunning?: boolean },
  ) => TranscriptSnapshot;
  snapshotFor: (
    nativeId: string,
    applyOptions?: { isRunning?: boolean; bypassCache?: boolean },
  ) => Promise<TranscriptSnapshot>;
  recordSteerContext: (
    nativeId: string,
    snapshot: TranscriptSnapshot,
    totalTurnCount?: number,
  ) => void;
  hasListeners: () => boolean;
  reconcileNow: (nativeId: string) => Promise<void>;
  peekModels: () => ReplyModels | undefined;
}

export async function executeAppDetailRead(
  deps: ExecuteAppDetailReadDeps,
  nativeId: string,
  selection?: InternalDetailReadOptions | { observe: HistoryObservationRequest },
): Promise<NativeObservation> {
  const bypassCache =
    selection && !('observe' in selection) ? selection.bypassCache === true : false;
  const isObserve = Boolean(selection && 'observe' in selection);
  const session = await deps.requireSession(nativeId);
  const healthPromise = deps.probeHealth();
  const writersPromise = deps.checkWriters(
    deps.profile,
    [nativeId],
    bypassCache ? { fresh: true } : undefined,
  );
  const hydratePromise = deps.hydrateOverlay(nativeId);
  const { tailPromise, observeTailPromise } = startFastDetailReads(
    deps.profile,
    nativeId,
    selection,
    true,
  );
  const [writers] = await Promise.all([writersPromise, hydratePromise]);
  const isRunning = isNativeSessionRunning(session, writers);
  const [rawTail, rawObserveTail, waiting] = await Promise.all([
    tailPromise,
    observeTailPromise,
    deps.waitingForSession(session, undefined, isRunning),
  ]);
  const tail =
    rawTail && deps.canOverlayOnTail(nativeId, rawTail.hasEarlier, rawTail.snapshot.ranges[0]?.id)
      ? rawTail
      : undefined;
  const observeTail =
    rawObserveTail &&
    deps.canOverlayOnTail(
      nativeId,
      rawObserveTail.prefixTurns.length > 0,
      rawObserveTail.tailSnapshot.ranges[0]?.id,
    )
      ? rawObserveTail
      : undefined;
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
    resolveActivity: () => deps.activityFor(session, writers, waiting),
    transformSnapshot: (snap) => deps.applyOverlay(nativeId, snap, { isRunning }),
    loadFullSnapshot: () => deps.snapshotFor(nativeId, { isRunning, bypassCache }),
  });
  deps.recordSteerContext(nativeId, resolvedSnapshot, totalTurnCount);

  if (isObserve && deps.hasListeners()) await deps.reconcileNow(nativeId);
  const healthResolution = await deps.resolveReadHealth(healthPromise, deps.detailHealthWaitMs);
  const access = resolveAppReadAccess(healthResolution);
  const knownModels = mergeAppModels(deps.peekModels(), resolvedSnapshot.lastReplyModel).models;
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

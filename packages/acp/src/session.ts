import {
  PierError,
  type Activity,
  type DetailReadOptions,
  type HistoryObservationRequest,
  type NativeObservation,
  type NativeSession,
  type NativeStreamUpdate,
  type ReplyModels,
} from '@ai-pier/core';
import {
  assignTurnInputSourceMessageId,
  buildSnapshotFromAcpUpdates,
  buildTurnRanges,
  mergeSnapshots,
  parsePermissionModesFromAcp,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
  type PendingAcpApproval,
  type TranscriptSnapshot,
} from './core.ts';
import { projectSnapshot } from './snapshot.ts';

export interface Turn {
  id: string;
  startedAt: string;
  requestId?: string;
  cancelling: boolean;
  admitted: boolean;
  admitResolve?: () => void;
  admitReject?: (error: unknown) => void;
  approvals: Map<string, PendingAcpApproval>;
  updates: AcpSessionUpdate[];
  onStream?: (update: NativeStreamUpdate) => void;
  stream?: { id: string; text: string; phase?: 'commentary' | 'final_answer' };
}

export interface ManagedSession {
  rawSessionId: string;
  info: NativeSession;
  additionalDirectories: string[];
  config: AcpSessionInitResult;
  preferredMode?: string;
  snapshot: TranscriptSnapshot;
  historyComplete: boolean;
  rpc?: AcpRpc;
  loading?: Promise<void>;
  replay?: AcpSessionUpdate[];
  configuring?: boolean;
  permissionSwitching?: number;
  turn?: Turn;
}

export const cancelled = { outcome: { outcome: 'cancelled' } };

/** True while a session has in-flight work (running/pending-approval turn, loading, replay, configuring, or permission switching). */
export function isActiveSession(entry: ManagedSession): boolean {
  return Boolean(
    entry.turn ||
    entry.loading ||
    entry.replay ||
    entry.configuring ||
    (entry.permissionSwitching ?? 0) > 0,
  );
}

/**
 * True when evicting `entry` would disrupt in-flight work or permanently destroy
 * unrecoverable in-memory history / live RPC bindings.
 */
export function isProtectedSession(
  entry: ManagedSession,
  capabilities?: { supportsLoadSession?: boolean; supportsResumeSession?: boolean },
): boolean {
  if (isActiveSession(entry)) return true;
  if (!capabilities?.supportsLoadSession) {
    if (entry.historyComplete) return true;
    if (!capabilities?.supportsResumeSession && entry.rpc && entry.rpc.closed !== true) return true;
  }
  return false;
}

/** Evict the oldest evictable idle sessions (LRU tail first) down to `targetSize`, never evicting `protectedKey` or protected entries. */
export function evictIdleSessions(
  managed: {
    readonly size: number;
    rkeys(): IterableIterator<string>;
    peek(key: string): ManagedSession | undefined;
    delete(key: string): boolean;
  },
  protectedKey: string,
  targetSize: number,
  capabilities?: { supportsLoadSession?: boolean; supportsResumeSession?: boolean },
) {
  if (managed.size <= targetSize) return;
  for (const key of managed.rkeys()) {
    if (key === protectedKey) continue;
    const idle = managed.peek(key);
    if (!idle || isProtectedSession(idle, capabilities)) continue;
    managed.delete(key);
    if (managed.size <= targetSize) break;
  }
}

export function applyCurrentModeUpdate(
  config: AcpSessionInitResult,
  currentModeId: string,
): AcpSessionInitResult {
  const hasModeOpt = config.configOptions?.some((o) => o.id === 'mode' || o.category === 'mode');
  if (hasModeOpt) {
    return {
      configOptions: config.configOptions?.map((o) =>
        o.id === 'mode' || o.category === 'mode' ? { ...o, currentValue: currentModeId } : o,
      ),
    };
  }
  return {
    modes: {
      currentModeId,
      availableModes: config.modes?.availableModes ?? [],
    },
  };
}

export function coldSummary(
  nativeId: string,
  cwd: string,
  title: string,
  updatedAt: string,
): NativeSession & { activity: Activity } {
  return {
    nativeId,
    cwd,
    title,
    updatedAt,
    activity: { state: 'idle' },
  };
}

export function summary({ info, turn }: ManagedSession): NativeSession & { activity: Activity } {
  const first = turn?.approvals.values().next().value;
  return {
    ...info,
    activity: first
      ? { state: 'waiting-approval', since: first.createdAt }
      : turn
        ? { state: 'running', since: turn.startedAt }
        : { state: 'idle' },
  };
}

export function identity({ info: { nativeId, cwd } }: ManagedSession) {
  return { nativeId, cwd };
}

export function snapshotFor(
  entry: ManagedSession,
  status: 'running' | 'failed' | 'interrupted' | 'completed' = 'running',
) {
  const { snapshot, turn, info } = entry;
  if (!turn) return snapshot;
  const openStreamId = status === 'running' && turn.onStream ? turn.stream?.id : undefined;
  const updates = openStreamId
    ? turn.updates.filter(
        (update) =>
          !(update.sessionUpdate === 'agent_message_chunk' && update.messageId === openStreamId),
      )
    : turn.updates;
  const live = buildSnapshotFromAcpUpdates(info.nativeId, updates, snapshot.ranges.length, turn.id);
  const firstRange = live.ranges[0];
  if (firstRange) {
    for (let idx = firstRange.start; idx < firstRange.end; idx++) {
      const msg = live.messages[idx];
      if (msg.role !== 'user') break;
      msg.at = turn.startedAt;
    }
    if (turn.requestId) {
      assignTurnInputSourceMessageId(live.messages, firstRange, turn.requestId);
    }
  }
  live.ranges = buildTurnRanges(
    live.messages,
    new Map([
      [
        turn.id,
        {
          status,
          startedAt: turn.startedAt,
          ...(status !== 'running' && { completedAt: info.updatedAt }),
        },
      ],
    ]),
  );
  return mergeSnapshots(snapshot, live);
}

export function settingsUnavailable(): never {
  throw new PierError('reply_settings_unavailable', 'ACP Agent 未提供此模型或思考深度设置。', 409);
}

export function buildDetailObservation(
  entry: ManagedSession,
  label: string,
  catalog: (config: AcpSessionInitResult) => ReplyModels,
  selection?: DetailReadOptions | { observe: HistoryObservationRequest },
): NativeObservation {
  const session = summary(entry);
  const snapshot = snapshotFor(entry);
  const { page, activity, observation } = projectSnapshot(
    session.nativeId,
    snapshot,
    session.activity,
    selection && 'observe' in selection
      ? selection
      : { ...selection, recentTurns: selection?.recentTurns ?? snapshot.ranges.length },
  );
  const { turn } = entry;
  const available = catalog(entry.config);
  const effectivePermission = entry.rpc
    ? available.current?.permissionMode
    : (entry.preferredMode ?? available.current?.permissionMode);
  const replySelection =
    available.current || effectivePermission
      ? {
          ...available.current,
          ...(effectivePermission && { permissionMode: effectivePermission }),
        }
      : undefined;
  return {
    ...(observation && { history: observation }),
    detail: {
      session: { ...session, activity },
      access: turn?.approvals.size
        ? { mode: 'read-only', reason: `${label} 正在等待原生审批。` }
        : turn
          ? { mode: 'read-only', reason: `${label} 正在执行当前轮次。` }
          : { mode: 'reply' },
      ...page,
      canReview: !!turn?.approvals.size,
      canConfigureReply:
        !turn?.approvals.size &&
        (!!available.models.length || !!parsePermissionModesFromAcp(entry.config).length),
      ...(replySelection && { replySelection }),
      ...(turn && { interruptibleTurnId: turn.id }),
    },
  };
}

import {
  PierError,
  type Activity,
  type NativeSession,
  type NativeStreamUpdate,
} from '@ai-pier/core';
import {
  assignTurnInputSourceMessageId,
  buildSnapshotFromAcpUpdates,
  buildTurnRanges,
  mergeSnapshots,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
  type PendingAcpApproval,
  type TranscriptSnapshot,
} from './core.ts';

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
  snapshot: TranscriptSnapshot;
  historyComplete: boolean;
  rpc?: AcpRpc;
  loading?: Promise<void>;
  replay?: AcpSessionUpdate[];
  configuring?: boolean;
  turn?: Turn;
}

export const cancelled = { outcome: { outcome: 'cancelled' } };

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

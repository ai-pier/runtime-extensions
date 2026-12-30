import {
  PierError,
  type Access,
  type Activity,
  type NativeDetail,
  type ReplySettings,
  type TranscriptPage,
  type TurnDelivery,
} from '@ai-pier/core';
import { capturePendingTurnAnchor } from './app-overlay.ts';
import type { AppSteerContext } from './app-send.ts';
import type { ActiveChildSummary, StoredSession, TranscriptSnapshot } from './store.ts';

export const APP_READ_ONLY_REASON =
  '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';
export const APP_READ_ONLY_ACCESS: Access = { mode: 'read-only', reason: APP_READ_ONLY_REASON };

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

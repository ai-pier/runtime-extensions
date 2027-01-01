import { postWriteDeliveryUnknown, preWriteRuntimeUnavailable } from './disconnect-errors.ts';
import { buildPendingApproval, pickAutoApproveOption } from './approvals.ts';
import {
  acpSessionUpdateNotice,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
} from './protocol.ts';
import { recordLiveUpdate } from '@ai-pier/adapter-acp/core';
import { parseAgyQuestion } from './questions.ts';
import {
  AgyRpcFailureError,
  buildAgyRpcFailureNotice,
  parseAgyAcpRpcFailure,
} from './error-metadata.ts';
import { type AgyRpc } from './transport.ts';

import {
  type ActiveTurn,
  type ManagedSession,
  type StreamedAssistantSegment,
  type SessionRegistry,
  type RecordAcpModels,
  type ChangePublisher,
  asObject,
  str,
  clearIdleTimer,
  diagnostics,
} from './session.ts';
import { invalidatePresence } from './presence-snapshot.ts';
import { closeActiveStream, resolvePersistedTurnSpan } from './turns.ts';

interface EventContext {
  profile: string;
  registry: SessionRegistry;
  observerId: string;
  listeners: ReadonlySet<ChangePublisher>;
  publish: ChangePublisher;
  replayCaptures: ReadonlyMap<string, AcpSessionUpdate[]>;
  recordAcpModels: RecordAcpModels;
  onTurnSettled?: (
    rpc: AgyRpc,
    type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
    error?: unknown,
  ) => void;
}

export function createEventHandler({
  profile,
  registry,
  observerId,
  listeners,
  publish,
  replayCaptures,
  recordAcpModels,
  onTurnSettled,
}: EventContext) {
  const { managed, scheduleIdleClose, unloadSession } = registry;
  function flushTurnLiveText(nativeId: string, turn: ActiveTurn) {
    if (turn.liveTimer) {
      clearTimeout(turn.liveTimer);
      turn.liveTimer = undefined;
    }
    if (!turn.liveChanged.size) return;
    const ids = [...turn.liveChanged];
    turn.liveChanged.clear();
    for (const itemId of ids) {
      const text = turn.liveAccumulated.get(itemId);
      if (text) {
        const phase = turn.livePhases.get(itemId);
        publish({
          nativeId,
          scope: 'messages',
          liveText: {
            turnId: turn.turnId,
            itemId,
            observerId,
            fromStart: true,
            text,
            ...(phase && { phase }),
          },
        });
      }
    }
  }

  function closePromptStream(nativeId: string, turn: ActiveTurn) {
    flushTurnLiveText(nativeId, turn);
    closeActiveStream(turn);
  }

  async function finishPromptTurn(
    entry: ManagedSession,
    turn: ActiveTurn,
    type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
    error?: unknown,
  ) {
    // A disconnect also rejects session/prompt. Only the owner may finish this turn.
    if (entry.activeTurn !== turn) return;
    entry.activeTurn = undefined;
    entry.pendingApprovals.clear();
    const admitted = turn.admitted;
    turn.admitted = true;
    closePromptStream(entry.nativeId, turn);
    if (type !== 'turn.failed') entry.updatedAt = new Date().toISOString();

    const span = await resolvePersistedTurnSpan(profile, entry, turn, true);
    if (span) {
      if (type === 'turn.failed' || type === 'turn.interrupted') {
        entry.terminalOverrides.set(
          span.terminalTurnId,
          type === 'turn.failed' ? 'failed' : 'interrupted',
        );
        if (type === 'turn.failed') {
          const failure =
            error instanceof AgyRpcFailureError
              ? error.failure
              : error && typeof error === 'object'
                ? parseAgyAcpRpcFailure(
                    error as { code?: number; message?: string; data?: unknown },
                  )
                : undefined;
          if (failure) {
            entry.terminalFailureNotices.delete(span.terminalTurnId);
            entry.terminalFailureNotices.set(
              span.terminalTurnId,
              buildAgyRpcFailureNotice(failure, span.terminalTurnId),
            );
            while (entry.terminalFailureNotices.size > 8) {
              const oldest = entry.terminalFailureNotices.keys().next().value;
              if (oldest === undefined) break;
              entry.terminalFailureNotices.delete(oldest);
            }
          }
        }
      } else {
        for (const id of span.rangeIds) {
          entry.terminalOverrides.delete(id);
          entry.terminalFailureNotices.delete(id);
        }
      }
    }
    const turnId = span?.terminalTurnId ?? turn.turnId;
    if (!admitted) {
      if (type === 'turn.failed') turn.admitReject?.(error);
      else turn.admitResolve?.(span?.initialTurnId);
    }
    if (type !== 'turn.completed') {
      try {
        turn.onStream?.(
          type === 'turn.failed' ? { type: 'turnFailed', turnId } : { type: 'interrupted' },
        );
      } catch {
        // Ignore stream callback errors.
      }
    }
    invalidatePresence(profile);
    publish({
      nativeId: entry.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type, turnId },
    });
    publish({ nativeId: entry.nativeId, scope: 'session' });
    if (entry.unloadAfterTurn) {
      entry.unloadAfterTurn = false;
      void unloadSession(entry);
    } else {
      scheduleIdleClose(entry);
    }
    onTurnSettled?.(turn.rpc, type, error);
  }

  function handleRpcFrame(sourceRpc: AgyRpc, frame: Record<string, unknown> | null) {
    if (frame === null) {
      // Transport disconnected: fail only sessions owned by this transport.
      for (const entry of managed.values()) {
        const ownsTransport = entry.rpc === sourceRpc;
        let removedApprovals = 0;
        for (const [key, pending] of entry.pendingApprovals) {
          if (ownsTransport || pending.rpc === sourceRpc) {
            entry.pendingApprovals.delete(key);
            removedApprovals += 1;
          }
        }
        if (removedApprovals > 0) entry.staleApprovalAt = new Date().toISOString();
        if (!ownsTransport) {
          if (removedApprovals > 0) publish({ nativeId: entry.nativeId, scope: 'session' });
          continue;
        }
        clearIdleTimer(entry);
        entry.loaded = false;
        entry.rpc = undefined;
        entry.rpcBypass = undefined;
        entry.unloadAfterTurn = false;
        if (removedApprovals > 0) publish({ nativeId: entry.nativeId, scope: 'session' });
        const turn = entry.activeTurn;
        if (turn) {
          const disconnectError = turn.admitted
            ? preWriteRuntimeUnavailable('Agy CLI 连接已断开。')
            : postWriteDeliveryUnknown('Agy CLI 连接已断开，未确认消息是否送达，请核对原会话。');
          void finishPromptTurn(entry, turn, 'turn.failed', disconnectError);
        } else {
          registry.pruneStaleManaged(entry.nativeId);
        }
      }
      return;
    }

    // Forms are independent of permission decisions, even in full-access mode.
    if (frame.method === 'elicitation/create') {
      const { id } = frame;
      if (typeof id !== 'string' && typeof id !== 'number') return;
      const params = asObject(frame.params);
      const sessionId = str(params.sessionId);
      const entry = managed.get(sessionId);
      const turn = entry?.activeTurn;
      if (!sourceRpc.respond) {
        sourceRpc.respondError?.(id, -32601, 'Elicitation unavailable');
        return;
      }
      if (!turn || entry?.rpc !== sourceRpc) {
        sourceRpc.respond(id, { action: 'cancel' });
        return;
      }
      if (turn.questions.has(id)) return;
      const question = parseAgyQuestion(params, turn.turnId);
      if (!question) {
        if (sourceRpc.respondError)
          sourceRpc.respondError(id, -32602, 'Unsupported elicitation form');
        else sourceRpc.respond(id, { action: 'cancel' });
        return;
      }
      turn.questions.set(id, question);
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admitResolve?.();
      }
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    if (frame.method === '$/cancel_request') {
      const id = asObject(frame.params).requestId;
      if (typeof id !== 'string' && typeof id !== 'number') return;
      for (const entry of managed.values()) {
        if (entry.rpc !== sourceRpc || !entry.activeTurn?.questions.delete(id)) continue;
        publish({ nativeId: entry.nativeId, scope: 'session' });
        sourceRpc.respond?.(id, { action: 'cancel' });
        return;
      }
      return;
    }

    // 1. Server-to-client permission requests
    if (frame.method === 'session/request_permission' && 'id' in frame) {
      const sessionId = str(asObject(frame.params).sessionId);
      const entry = sessionId ? managed.get(sessionId) : undefined;
      if (entry?.skipPermissions) {
        const auto = pickAutoApproveOption(frame);
        if (auto) {
          if (entry.activeTurn && !entry.activeTurn.admitted) {
            entry.activeTurn.admitted = true;
            entry.activeTurn.admitResolve?.();
          }
          try {
            sourceRpc.respond?.(auto.requestId, {
              outcome: { outcome: 'selected', optionId: auto.optionId },
            });
          } catch {
            // Ignore response write error if already closed.
          }
          return;
        }
      }
      const pending = buildPendingApproval(frame, entry?.cwd);
      if (!pending || !entry) {
        try {
          sourceRpc.respond?.(frame.id as string | number, {
            outcome: { outcome: 'cancelled' },
          });
        } catch {
          // Ignore response write error if already closed.
        }
        return;
      }
      if (entry.activeTurn && !entry.activeTurn.admitted) {
        entry.activeTurn.admitted = true;
        entry.activeTurn.admitResolve?.();
      }
      entry.pendingApprovals.set(pending.card.key, { ...pending, rpc: sourceRpc });
      entry.staleApprovalAt = undefined;
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    // 2. session/update notifications
    const parsed = acpSessionUpdateNotice.safeParse(frame);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data.params;

    // If a replay capture is active for this sessionId (from session/load), record it!
    const capture = replayCaptures.get(sessionId);
    if (capture) {
      capture.push(update);
      return;
    }

    const entry = managed.get(sessionId);
    if (!entry) return;
    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      const title = str(update.title);
      if (title) {
        entry.title = title;
        entry.updatedAt = new Date().toISOString();
        publish({ nativeId: sessionId, scope: 'session' });
      }
      return;
    }

    if (kind === 'config_option_update') {
      if (!Array.isArray(update.configOptions)) return;
      const configOptions = update.configOptions as AcpSessionInitResult['configOptions'];
      entry.lastConfigOptions = configOptions;
      recordAcpModels({ configOptions }, entry);
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    if (kind === 'current_mode_update') {
      const modeId = str(update.currentModeId);
      if (modeId && !entry.skipPermissions) {
        entry.currentSettings = { ...entry.currentSettings, permissionMode: modeId };
        publish({ nativeId: sessionId, scope: 'session' });
      }
      return;
    }

    const turn = entry.activeTurn;
    if (!turn) return;
    const handoff = turn.handoff;
    if (!handoff) return applyTurnUpdate(entry, turn, update);

    // A preceding detach in the same stdout batch settles in a promise microtask.
    queueMicrotask(() => {
      if (entry.activeTurn !== turn || entry.rpc !== turn.rpc || turn.rpc.closed) return;
      if (turn.handoff === handoff && handoff.finishPrevious) handoff.bufferedUpdates.push(update);
      else replayUpdate(entry, turn, update);
    });
  }

  function replayUpdate(entry: ManagedSession, turn: ActiveTurn, update: AcpSessionUpdate) {
    try {
      applyTurnUpdate(entry, turn, update);
    } catch (error) {
      diagnostics.publish({
        stage: 'observer',
        method: 'session/update',
        code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  function applyTurnUpdate(entry: ManagedSession, turn: ActiveTurn, update: AcpSessionUpdate) {
    const sessionId = entry.nativeId;
    const kind = update.sessionUpdate;
    if (!turn.admitted) {
      turn.admitted = true;
      turn.admitResolve?.();
    }

    entry.updatedAt = new Date().toISOString();
    turn.liveUpdates.push(recordLiveUpdate(update, entry.updatedAt));

    if (kind === 'agent_message_chunk') {
      const content = asObject(update.content);
      const chunk = content.type === 'text' ? str(content.text) : '';
      if (!chunk) return;
      const explicitMessageId = str(update.messageId);
      if (turn.onStream) {
        let messageId: string;
        if (turn.activeStream && turn.activeStream.rawKey === explicitMessageId) {
          messageId = turn.activeStream.messageId;
        } else {
          closeActiveStream(turn);
          if (explicitMessageId) {
            const candidate = turn.closedStreams.has(explicitMessageId)
              ? `${explicitMessageId}-${turn.liveSegmentIndex}`
              : explicitMessageId;
            if (candidate.length <= 256 && !turn.closedStreams.has(candidate)) {
              messageId = candidate;
            } else {
              do {
                messageId = `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
                if (!turn.closedStreams.has(messageId)) break;
                turn.liveSegmentIndex++;
              } while (true);
            }
          } else {
            messageId =
              turn.liveSegmentIndex === 0
                ? `${turn.turnId}-msg`
                : `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
            while (turn.closedStreams.has(messageId)) {
              turn.liveSegmentIndex++;
              messageId = `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
            }
          }
          const sourceMessageId = `${turn.turnId}:s${turn.streamSegmentSeq++}`;
          turn.activeStream = { rawKey: explicitMessageId, messageId, sourceMessageId };
          if (!turn.streamedById.has(messageId)) {
            const seg: StreamedAssistantSegment = { messageId, sourceMessageId, text: '' };
            turn.streamedById.set(messageId, seg);
            turn.submittedTurn?.segments.push(seg);
          }
          try {
            turn.onStream({ type: 'start', messageId });
          } catch {
            // Ignore consumer errors.
          }
        }
        const seg = turn.streamedById.get(messageId);
        if (seg && seg.text.length + chunk.length <= 4_000_000) {
          seg.text += chunk;
        }
        try {
          turn.onStream({ type: 'delta', messageId, text: chunk });
        } catch {
          // Ignore consumer errors.
        }
      } else if (listeners.size > 0) {
        const rawId =
          explicitMessageId ||
          (turn.liveSegmentIndex === 0
            ? `${turn.turnId}-msg`
            : `${turn.turnId}-msg-${turn.liveSegmentIndex}`);
        // ACP may reuse the same message ID on both sides of a steer.
        const messageId = turn.steers.length ? `${turn.steers.length}:${rawId}` : rawId;
        if (update.phase === 'commentary' || update.phase === 'final_answer') {
          turn.livePhases.set(messageId, update.phase);
        }
        const prev = turn.liveAccumulated.get(messageId) ?? '';
        if (prev.length + chunk.length <= 4_000_000) {
          turn.liveAccumulated.set(messageId, prev + chunk);
          turn.liveChanged.add(messageId);
          turn.liveTimer ??= setTimeout(() => flushTurnLiveText(sessionId, turn), 60).unref();
        }
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const itemId = str(update.toolCallId) || str(update.name) || 'tool';
      const isNewToolCall = kind === 'tool_call' || !turn.seenToolCallIds.has(itemId);
      turn.seenToolCallIds.add(itemId);
      if (isNewToolCall) {
        if (turn.liveChanged.size > 0) {
          for (const id of turn.liveChanged) {
            turn.livePhases.set(id, 'commentary');
          }
          flushTurnLiveText(sessionId, turn);
        }
        if (!turn.onStream && turn.liveAccumulated.size > 0) {
          turn.liveSegmentIndex++;
        }
        closeActiveStream(turn);
      }
      const status = str(update.status).toLowerCase();
      const transitionType =
        status === 'completed' ||
        status === 'failed' ||
        status === 'error' ||
        status === 'cancelled' ||
        status === 'canceled'
          ? 'item.completed'
          : 'item.started';
      publish({
        nativeId: sessionId,
        scope: 'messages',
        changedTurn: turn.turnId,
        transition: {
          type: transitionType,
          turnId: turn.turnId,
          itemId,
          nativeType: 'toolCall',
        },
      });
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'plan') {
      if (kind === 'agent_thought_chunk' || Array.isArray(update.entries)) {
        closeActiveStream(turn);
      }
      publish({
        nativeId: sessionId,
        scope: 'messages',
        changedTurn: turn.turnId,
      });
    }
  }

  return { handleRpcFrame, replayUpdate, closePromptStream, finishPromptTurn };
}

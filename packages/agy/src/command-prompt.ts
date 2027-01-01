import { type NativeStreamUpdate, type Receipt, type ReplyImage } from '@ai-pier/core';
import { createActiveTurn, promptTransition, trackSubmission } from './command-helpers.ts';
import {
  normalizePostWriteAdmissionError,
  postWriteDeliveryUnknown,
  preWriteRuntimeUnavailable,
} from './disconnect-errors.ts';
import { invalidatePresence } from './presence-snapshot.ts';
import { buildAcpPromptParams } from './protocol.ts';
import {
  asObject,
  clearIdleTimer,
  type ActiveTurn,
  type ChangePublisher,
  type ManagedSession,
} from './session.ts';
import { type AgyRpc } from './transport.ts';
import { resolvePersistedTurnSpan } from './turns.ts';

export type FinishPromptTurn = (
  entry: ManagedSession,
  turn: ActiveTurn,
  type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
  error?: unknown,
) => Promise<void>;

export interface PromptTurnDeps {
  profile: string;
  admissionMs: number;
  isClosed: () => boolean;
  publish: ChangePublisher;
  finishPromptTurn: FinishPromptTurn;
}

export function watchPromptTurn(
  finishPromptTurn: FinishPromptTurn,
  entry: ManagedSession,
  turn: ActiveTurn,
  prompt: Promise<unknown>,
  onFailure?: (error: unknown) => void,
) {
  const owner = turn.promptOwner;
  function settle(type: 'turn.completed' | 'turn.interrupted' | 'turn.failed', error?: unknown) {
    if (entry.activeTurn !== turn || turn.promptOwner !== owner) return;
    if (type === 'turn.failed') onFailure?.(error);
    const finish = () => finishPromptTurn(entry, turn, type, error);
    // Agy detaches the previous prompt before we know whether the steer was admitted.
    if (turn.handoff) {
      turn.handoff.finishPrevious = finish;
      return;
    }
    return finish();
  }
  prompt.then(
    (raw) => settle(promptTransition(asObject(raw).stopReason)),
    (error) => settle('turn.failed', error),
  );
}

/**
 * Dispatches `session/prompt` to ACP stdin and waits for admission confirmation.
 *
 * Pre-write boundary: if the adapter or transport is already closed/detached
 * before writing `session/prompt`, fails immediately with `503 runtime_unavailable`.
 * Post-write boundary: once `session/prompt` has been invoked on an open
 * transport, any disconnect or adapter close within the `admissionMs` window
 * fails closed with `502 delivery_unknown`.
 */
export async function launchPromptTurn(
  deps: PromptTurnDeps,
  rpc: AgyRpc,
  entry: ManagedSession,
  text: string,
  images: readonly ReplyImage[],
  baseTurnCount: number,
  localBaseAnchored: boolean,
  requestId?: string,
  onStream?: (update: NativeStreamUpdate) => void,
): Promise<Receipt> {
  if (deps.isClosed() || rpc.closed || !entry.loaded || entry.rpc !== rpc) {
    throw preWriteRuntimeUnavailable('Agy CLI 连接已断开。');
  }

  clearIdleTimer(entry);
  const turn = createActiveTurn({
    rpc,
    text,
    images,
    baseTurnCount,
    localBaseAnchored,
    requestId,
    onStream,
  });
  const { turnId } = turn;
  entry.activeTurn = turn;
  entry.updatedAt = turn.startedAt;
  if (requestId || onStream) trackSubmission(entry, turn);

  invalidatePresence(deps.profile);
  deps.publish({
    nativeId: entry.nativeId,
    scope: 'messages',
    changedTurn: turnId,
    transition: { type: 'turn.started', turnId },
  });

  const admission = new Promise<string | undefined>((resolveAdmit, rejectAdmit) => {
    turn.admitResolve = resolveAdmit;
    turn.admitReject = rejectAdmit;
  });

  let immediateFailure: unknown;
  let prompt: Promise<unknown>;
  try {
    prompt = rpc.request('session/prompt', buildAcpPromptParams(entry.nativeId, text, images));
  } catch (error) {
    const normalized = normalizePostWriteAdmissionError(error);
    await deps.finishPromptTurn(entry, turn, 'turn.failed', normalized);
    throw normalized;
  }
  // Listen to the raw promise so a following update in the same batch cannot mask rejection.
  watchPromptTurn(deps.finishPromptTurn, entry, turn, prompt, (error) => {
    immediateFailure = error;
  });

  // Wait briefly for first ACP event, immediate completion/rejection, or settle window.
  const settleTimer = setTimeout(() => {
    if (!turn.admitted) {
      turn.admitted = true;
      if (entry.activeTurn !== turn || rpc.closed || deps.isClosed() || entry.rpc !== rpc) {
        turn.admitReject?.(postWriteDeliveryUnknown());
      } else {
        turn.admitResolve?.();
      }
    }
  }, deps.admissionMs);
  settleTimer.unref();

  try {
    const admittedTurnId = await admission;
    if (immediateFailure) throw normalizePostWriteAdmissionError(immediateFailure);
    const persistedTurnId =
      admittedTurnId ?? (await resolvePersistedTurnSpan(deps.profile, entry, turn))?.initialTurnId;
    if (immediateFailure) throw normalizePostWriteAdmissionError(immediateFailure);
    return {
      nativeId: entry.nativeId,
      ...(persistedTurnId && { turnId: persistedTurnId }),
      ...(requestId && { clientMessageId: requestId }),
    };
  } catch (error) {
    throw normalizePostWriteAdmissionError(error);
  } finally {
    clearTimeout(settleTimer);
  }
}

import { PierError, type Receipt, type ReplyImage } from '@ai-pier/core';
import { buildAcpPromptParams, type AcpSessionUpdate } from './protocol.ts';
import { promptTransition, trackSubmission } from './command-helpers.ts';
import { isAgyTransportDisconnectError, postWriteDeliveryUnknown } from './disconnect-errors.ts';
import type { AgyWritersChecker } from './locks.ts';
import { asObject, type ActiveTurn, type ChangePublisher, type ManagedSession } from './session.ts';
import type { AgyHistory } from './history.ts';

export interface SteerPromptDeps {
  profile: string;
  admissionMs: number;
  checkWriters: AgyWritersChecker;
  accessFor: AgyHistory['accessFor'];
  steerTarget: AgyHistory['steerTarget'];
  isClosed: () => boolean;
  publish: ChangePublisher;
  replayUpdate: (entry: ManagedSession, turn: ActiveTurn, update: AcpSessionUpdate) => void;
  closePromptStream: (nativeId: string, turn: ActiveTurn) => void;
  finishPromptTurn: (
    entry: ManagedSession,
    turn: ActiveTurn,
    type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
    error?: unknown,
  ) => Promise<void>;
  watchPrompt: (
    entry: ManagedSession,
    turn: ActiveTurn,
    prompt: Promise<unknown>,
    onFailure?: (error: unknown) => void,
  ) => void;
}

export async function executeSteerPrompt(
  deps: SteerPromptDeps,
  entry: ManagedSession,
  turn: ActiveTurn,
  text: string,
  images: readonly ReplyImage[],
  requestId: string,
): Promise<Receipt> {
  const { nativeId } = entry;
  const writers = await deps.checkWriters(deps.profile, [nativeId], {
    fresh: true,
    strict: true,
  });
  const access = await deps.accessFor(entry, writers);
  if (entry.activeTurn !== turn || deps.isClosed()) {
    throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
  }
  if (access.mode === 'read-only') {
    throw new PierError('session_read_only', access.reason, 409);
  }
  if (deps.steerTarget(entry) !== turn) {
    throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
  }

  const handoff: NonNullable<ActiveTurn['handoff']> = { bufferedUpdates: [] };
  turn.handoff = handoff;
  function replayUpdates() {
    turn.handoff = undefined;
    for (const update of handoff.bufferedUpdates) deps.replayUpdate(entry, turn, update);
  }

  let timer: NodeJS.Timeout | undefined;
  let prompt: Promise<unknown>;
  let result: ReturnType<typeof promptTransition> | undefined;
  try {
    prompt = turn.rpc.request('session/prompt', buildAcpPromptParams(nativeId, text, images));
    // Only this prompt's response or the settle window can admit a steer.
    const response = await Promise.race([
      prompt.then((raw) => ({ raw })),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deps.admissionMs).unref();
      }),
    ]);
    if (entry.activeTurn !== turn || turn.rpc.closed || deps.isClosed()) {
      throw postWriteDeliveryUnknown('未确认引导消息是否送达，请核对原会话。');
    }
    if (response) {
      const { stopReason } = asObject(response.raw);
      if (typeof stopReason !== 'string' || !stopReason.length) {
        throw new PierError('delivery_unknown', 'Agy CLI 未确认引导消息，请核对原会话。', 502);
      }
      result = promptTransition(stopReason);
    }
  } catch (error) {
    if (
      turn.rpc.closed ||
      entry.rpc !== turn.rpc ||
      deps.isClosed() ||
      isAgyTransportDisconnectError(error)
    ) {
      turn.handoff = undefined;
      await deps.finishPromptTurn(entry, turn, 'turn.failed', error);
      throw postWriteDeliveryUnknown('未确认引导消息是否送达，请核对原会话。');
    }
    replayUpdates();
    if (handoff.finishPrevious) await handoff.finishPrevious();
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const updateOffset = turn.liveUpdates.length;
  turn.promptOwner++;
  deps.closePromptStream(nativeId, turn);
  if (requestId && !turn.submittedTurn) trackSubmission(entry, turn);
  turn.steers.push({ requestId, text, hasImages: images.length > 0, updateOffset });
  replayUpdates();
  deps.publish({ nativeId, scope: 'messages', changedTurn: turn.turnId });
  if (result) {
    await deps.finishPromptTurn(entry, turn, result);
  } else {
    if (!turn.admitted) {
      turn.admitted = true;
      turn.admitResolve?.();
    }
    deps.watchPrompt(entry, turn, prompt);
  }
  return { nativeId, turnId: turn.turnId, ...(requestId && { clientMessageId: requestId }) };
}

import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  PierError,
  type NativeChange,
  type NativeStreamUpdate,
  type StepStatus,
} from '@ai-pier/core';
import type { PiRpc } from './rpc.ts';
import { PiQuestions } from './questions.ts';

const entriesSchema = z.object({
  entries: z.array(
    z
      .object({
        id: z.string().min(1),
        type: z.string(),
        message: z.object({ role: z.string() }).passthrough().optional(),
      })
      .passthrough(),
  ),
  leafId: z.string().nullable(),
});
export type Settled = { status: StepStatus; error?: PierError };
export interface PiTurn {
  id?: string;
  baseline: Set<string>;
  completion: Promise<Settled>;
  userObserved: Promise<boolean>;
  observeUser(value: boolean): void;
  finish(result: Settled): void;
  terminal?: Settled;
  stopReason?: string;
  lastError?: string;
  timer: NodeJS.Timeout;
  onStream?: (update: NativeStreamUpdate) => void;
  item: number;
  text: string;
  started: boolean;
}

export class PiEvents {
  readonly questions: PiQuestions;
  turn?: PiTurn;
  status: StepStatus = 'unknown';
  disconnected = false;
  private readonly observerId = randomUUID();
  private unsubscribe: () => void;
  readonly rpc: PiRpc;
  nativeId: string;
  private readonly publish: (hint: NativeChange) => void;
  constructor(rpc: PiRpc, nativeId: string, publish: (hint: NativeChange) => void) {
    this.rpc = rpc;
    this.nativeId = nativeId;
    this.publish = publish;
    this.questions = new PiQuestions(rpc);
    this.unsubscribe = rpc.observe((event) => this.receive(event));
  }
  async begin(timeoutMs: number, onStream?: PiTurn['onStream']): Promise<PiTurn> {
    if (this.turn)
      throw new PierError('session_in_use', 'An owned Pi turn is already active.', 409);
    if (this.disconnected) throw new PierError('pi_disconnected', 'Owned Pi process exited.', 503);
    // Reserve admission before the first awaited request, not after it.
    let finish!: (result: Settled) => void;
    const completion = new Promise<Settled>((resolve) => {
      finish = resolve;
    });
    let observeUser!: (value: boolean) => void;
    const userObserved = new Promise<boolean>((resolve) => {
      observeUser = resolve;
    });
    const timer = setTimeout(
      () =>
        this.settle({
          status: 'failed',
          error: new PierError('pi_timeout', 'Pi did not settle; delivery is unknown.', 504),
        }),
      timeoutMs,
    );
    const turn: PiTurn = {
      baseline: new Set(),
      completion,
      finish,
      userObserved,
      observeUser,
      timer,
      onStream,
      item: 0,
      text: '',
      started: false,
    };
    this.turn = turn;
    this.status = 'running';
    try {
      const parsed = entriesSchema.safeParse(await this.rpc.request('get_entries'));
      if (!parsed.success)
        throw new PierError('pi_protocol', 'Invalid native entry inventory.', 502);
      turn.baseline = new Set(parsed.data.entries.map(({ id }) => id));
      if (turn.terminal)
        throw turn.terminal.error ?? new PierError('pi_timeout', 'Pi admission expired.', 504);
      return turn;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
  async bind(turn: PiTurn) {
    if (turn.id) return;
    // The ACK precedes agent.prompt. Only native user message_end proves append ordering.
    if (!(await turn.userObserved))
      throw (
        turn.terminal?.error ??
        new PierError('pi_turn_identity', 'Run ended before the native user entry.', 409)
      );
    const parsed = entriesSchema.safeParse(await this.rpc.request('get_entries'));
    if (!parsed.success) throw new PierError('pi_protocol', 'Invalid native entry inventory.', 502);
    const users = parsed.data.entries.filter(
      (entry) =>
        !turn.baseline.has(entry.id) && entry.type === 'message' && entry.message?.role === 'user',
    );
    if (users.length !== 1)
      throw new PierError(
        'pi_turn_identity',
        'Prompt has no unique persisted native user entry.',
        409,
      );
    turn.id = users[0]!.id;
    this.publish({
      nativeId: this.nativeId,
      scope: 'messages',
      changedTurn: turn.id,
      transition: { type: 'turn.started', turnId: turn.id },
    });
    if (turn.text) this.live(turn);
  }
  private live(turn: PiTurn) {
    if (!turn.id) return;
    this.publish({
      nativeId: this.nativeId,
      scope: 'messages',
      liveText: {
        turnId: turn.id,
        itemId: `${turn.id}-assistant-${turn.item}`,
        observerId: this.observerId,
        fromStart: true,
        text: turn.text,
      },
    });
  }
  private receive(event: Record<string, unknown> | null) {
    if (event === null) {
      this.disconnected = true;
      this.settle({
        status: 'failed',
        error: new PierError(
          'pi_disconnected',
          'Pi exited before a confirmed terminal state.',
          503,
        ),
      });
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    if (event.type === 'agent_start') turn.started = true;
    if (event.type === 'extension_ui_request') {
      if (!turn.id) {
        // Dialog may precede the prompt ACK; keep its native request until bind completes.
        this.deferredDialogs.push({ event, receivedAt: Date.now() });
      } else if (this.questions.receive(event, turn.id))
        this.publish({ nativeId: this.nativeId, scope: 'session' });
    }
    if (event.type === 'message_start') {
      const message = z.object({ role: z.string() }).passthrough().safeParse(event.message);
      if (message.success && message.data.role === 'assistant') {
        turn.item++;
        turn.text = '';
        turn.onStream?.({ type: 'start', messageId: `assistant-${turn.item}` });
      }
    }
    if (event.type === 'message_update') {
      const update = z
        .object({ type: z.string(), delta: z.string().optional() })
        .passthrough()
        .safeParse(event.assistantMessageEvent);
      if (update.success && update.data.type === 'text_delta' && update.data.delta !== undefined) {
        if (turn.text.length + update.data.delta.length > 4 * 1024 * 1024)
          throw new PierError('pi_stream_limit', 'Native live text exceeds budget.', 413);
        turn.text += update.data.delta;
        turn.onStream?.({
          type: 'delta',
          messageId: `assistant-${turn.item}`,
          text: update.data.delta,
        });
        this.live(turn);
      }
    }
    if (event.type === 'message_end' || event.type === 'turn_end') {
      const message = z
        .object({
          role: z.string(),
          stopReason: z.string().optional(),
          errorMessage: z.string().optional(),
        })
        .passthrough()
        .safeParse(event.message);
      if (message.success && message.data.role === 'user' && event.type === 'message_end')
        turn.observeUser(true);
      if (message.success && message.data.role === 'assistant') {
        const content = z
          .object({
            content: z.union([
              z.string(),
              z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
            ]),
          })
          .passthrough()
          .safeParse(event.message);
        if (content.success) {
          const final =
            typeof content.data.content === 'string'
              ? content.data.content
              : content.data.content
                  .filter((part) => part.type === 'text')
                  .map((part) => part.text ?? '')
                  .join('');
          if (final.length > 4 * 1024 * 1024)
            throw new PierError('pi_stream_limit', 'Native final text exceeds budget.', 413);
          turn.text = final;
          this.live(turn);
        }
        turn.stopReason = message.data.stopReason;
        turn.lastError = message.data.errorMessage;
      }
    }
    if (event.type === 'agent_settled') {
      const settled = z
        .object({ aborted: z.boolean(), error: z.unknown().optional() })
        .passthrough()
        .safeParse(event);
      if (!settled.success)
        this.settle({
          status: 'failed',
          error: new PierError('pi_protocol', 'Invalid agent_settled event.', 502),
        });
      else if (
        !settled.data.aborted &&
        !settled.data.error &&
        !turn.lastError &&
        !['stop', 'length', 'toolUse', 'error', 'aborted'].includes(turn.stopReason ?? '')
      )
        this.settle({
          status: 'failed',
          error: new PierError(
            'pi_protocol',
            'Settled run has no authoritative terminal assistant stopReason.',
            502,
          ),
        });
      else
        this.settle({
          status:
            settled.data.aborted || turn.stopReason === 'aborted'
              ? 'interrupted'
              : settled.data.error || turn.stopReason === 'error' || turn.lastError
                ? 'failed'
                : 'completed',
        });
    }
  }
  private deferredDialogs: { event: Record<string, unknown>; receivedAt: number }[] = [];
  flushDialogs(turn: PiTurn) {
    if (!turn.id || turn.terminal) return;
    for (const { event, receivedAt } of this.deferredDialogs.splice(0))
      this.questions.receive(event, turn.id, receivedAt);
    if (this.questions.list().length) this.publish({ nativeId: this.nativeId, scope: 'session' });
  }
  private settle(result: Settled) {
    const turn = this.turn;
    if (!turn || turn.terminal) return;
    turn.terminal = result;
    this.status = result.status;
    clearTimeout(turn.timer);
    this.questions.clear();
    this.deferredDialogs = [];
    turn.observeUser(false);
    turn.finish(result);
  }
  complete(turn: PiTurn, result: Settled, sourceMessageId?: string) {
    if (turn.id) {
      const type =
        result.status === 'completed'
          ? 'turn.completed'
          : result.status === 'interrupted'
            ? 'turn.interrupted'
            : 'turn.failed';
      this.publish({
        nativeId: this.nativeId,
        scope: 'messages',
        changedTurn: turn.id,
        transition: { type, turnId: turn.id },
      });
      if (result.status === 'failed') turn.onStream?.({ type: 'turnFailed', turnId: turn.id });
      if (result.status === 'interrupted') turn.onStream?.({ type: 'interrupted' });
    }
    if (sourceMessageId)
      turn.onStream?.({ type: 'complete', messageId: `assistant-${turn.item}`, sourceMessageId });
    this.reset();
  }
  reset() {
    if (this.turn) clearTimeout(this.turn.timer);
    this.turn = undefined;
    this.questions.clear();
    this.deferredDialogs = [];
  }
  dispose() {
    this.unsubscribe();
    this.reset();
  }
}

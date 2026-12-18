import { randomUUID } from 'node:crypto';
import { PierError, type NativeChange, type Receipt } from '@ai-pier/core';
import { z } from 'zod';
import {
  ackSchema,
  answerSchema,
  decode,
  subscribeSchema,
  type ConversationRow,
  type ConversationSnapshot,
  type InteractionAnswer,
} from './protocol.ts';
import type { ZCodeClient } from './transport.ts';
import { createWireAssembler } from './wire.ts';
import { applyFrame } from './frame.ts';

interface Subscription {
  nativeId: string;
  subscriptionId?: string;
  snapshot?: ConversationSnapshot;
  bytes: number;
  queued: unknown[];
  opening: Promise<ConversationSnapshot>;
  resolve: (state: ConversationSnapshot) => void;
  reject: (error: PierError) => void;
  timer: NodeJS.Timeout;
}
export interface ZCodeCommands {
  create(cwd: string, text: string, commandId?: string): Promise<Receipt>;
  send(nativeId: string, text: string, commandId?: string): Promise<Receipt>;
  interrupt(nativeId: string, turnId: string): Promise<void>;
  fork(nativeId: string, commandId?: string): Promise<Receipt>;
  resolveInteraction(
    nativeId: string,
    interactionId: string,
    answer: InteractionAnswer,
  ): Promise<void>;
  snapshot(nativeId: string): Promise<ConversationSnapshot>;
  current(nativeId: string): ConversationSnapshot | undefined;
  observe(listener: (change: NativeChange) => void): () => void;
  close(): Promise<void>;
}
function protocol(message: string): never {
  throw new PierError('zcode_protocol', message, 502);
}
function turnId(row: ConversationRow): string {
  if (!row.turnId) protocol('ZCode turnHeader has no native turnId.');
  return row.turnId;
}

/** One official app-server owns writes; SQLite remains the only persisted history source. */
export function createZCodeCommands(
  client: ZCodeClient,
  options: { timeoutMs?: number } = {},
): ZCodeCommands {
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const clientId = randomUUID();
  const connectionId = randomUUID();
  const subscriptions = new Map<string, Subscription>();
  const listeners = new Set<(change: NativeChange) => void>();
  const waiters = new Set<{ check: () => void; reject: (error: PierError) => void }>();
  let snapshotBytes = 0;
  let failure: PierError | undefined;
  function fail(error: PierError) {
    if (failure) return;
    failure = error;
    for (const sub of subscriptions.values()) {
      clearTimeout(sub.timer);
      sub.reject(error);
    }
    subscriptions.clear();
    snapshotBytes = 0;
    for (const waiter of [...waiters]) waiter.reject(error);
    waiters.clear();
    assembler.close();
    void client.close().catch((closeError: unknown) => {
      process.emitWarning(
        `ZCode process cleanup failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
        { code: 'ZCODE_CLEANUP' },
      );
    });
  }
  const assembler = createWireAssembler(fail);
  const stopClose = client.observeClose(fail);
  function publish(
    nativeId: string,
    before: ConversationSnapshot | undefined,
    next: ConversationSnapshot,
  ) {
    for (const listener of listeners) listener({ nativeId, scope: 'messages' });
    for (const row of next.rows.window) {
      if (row.kind !== 'turnHeader' || !row.turnId) continue;
      const previous = before?.rows.window.find((item) => item.rowId === row.rowId);
      if (previous?.state === row.state) continue;
      const type =
        row.state === 'running'
          ? 'turn.started'
          : row.state === 'completedSuccess'
            ? 'turn.completed'
            : row.state === 'completedInterrupted'
              ? 'turn.interrupted'
              : row.state === 'failed'
                ? 'turn.failed'
                : undefined;
      if (type)
        for (const listener of listeners)
          listener({
            nativeId,
            scope: 'messages',
            changedTurn: row.turnId,
            transition: { type, turnId: row.turnId },
          });
    }
    for (const waiter of [...waiters]) waiter.check();
  }
  function ingest(sub: Subscription, value: unknown) {
    const frame = assembler.accept(value);
    if (!frame) return;
    if (
      frame.topic !== `conversation/${sub.nativeId}` ||
      frame.subscriptionId !== sub.subscriptionId
    )
      protocol('ZCode logical frame does not belong to the subscription.');
    const previous = sub.snapshot;
    const next = applyFrame(previous, frame, sub.nativeId);
    const bytes = Buffer.byteLength(JSON.stringify(next));
    if (bytes > 16 * 1024 * 1024 || snapshotBytes - sub.bytes + bytes > 64 * 1024 * 1024)
      protocol('ZCode retained snapshots exceeded their byte budget.');
    snapshotBytes += bytes - sub.bytes;
    sub.bytes = bytes;
    sub.snapshot = next;
    clearTimeout(sub.timer);
    sub.resolve(next);
    publish(sub.nativeId, previous, next);
  }
  const routeSchema = z.object({ topic: z.string(), subscriptionId: z.string() });
  const stopFrames = client.observe((notification) => {
    if (notification.method !== 'v4/conversation/frame') return;
    try {
      const route = decode(routeSchema, notification.params, 'frame route');
      if (!route.topic.startsWith('conversation/')) return;
      const nativeId = route.topic.slice('conversation/'.length);
      const sub = subscriptions.get(nativeId);
      if (!sub) return; // Unsubscribed topics confer no authority.
      if (!sub.subscriptionId) {
        if (sub.queued.length >= 64) protocol('ZCode pre-ACK frame budget exceeded.');
        sub.queued.push(notification.params);
        return;
      }
      if (route.subscriptionId !== sub.subscriptionId) return; // Superseded publisher.
      ingest(sub, notification.params);
    } catch (error) {
      fail(
        error instanceof PierError
          ? error
          : new PierError('zcode_protocol', 'ZCode frame failed.', 502),
      );
    }
  });
  function assertOpen() {
    if (failure) throw failure;
    if (client.closed)
      throw new PierError('zcode_disconnected', 'ZCode app-server is closed.', 503);
  }
  async function snapshot(nativeId: string): Promise<ConversationSnapshot> {
    assertOpen();
    const existing = subscriptions.get(nativeId);
    if (existing) return existing.snapshot ?? existing.opening;
    if (subscriptions.size >= 128)
      throw new PierError('zcode_budget_exceeded', 'ZCode subscription budget exceeded.', 429);
    let resolve!: Subscription['resolve'];
    let reject!: Subscription['reject'];
    const opening = new Promise<ConversationSnapshot>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const sub: Subscription = {
      nativeId,
      bytes: 0,
      queued: [],
      opening,
      resolve,
      reject,
      timer: setTimeout(
        () => fail(new PierError('zcode_timeout', 'ZCode snapshot timed out.', 504)),
        timeoutMs,
      ),
    };
    subscriptions.set(nativeId, sub);
    const subscribing = (async () => {
      const reply = decode(
        subscribeSchema,
        await client.request('v4/conversation/subscribe', {
          topic: `conversation/${nativeId}`,
          connectionId,
          clientMode: 'web-remote-replayable',
        }),
        'subscribe ACK',
      );
      sub.subscriptionId = reply.ack.subscriptionId;
      for (const value of sub.queued) ingest(sub, value);
      sub.queued = [];
    })();
    try {
      const [, state] = await Promise.all([subscribing, opening]);
      return state;
    } catch (error) {
      const fault =
        error instanceof PierError
          ? error
          : new PierError('zcode_protocol', 'ZCode subscribe failed.', 502);
      fail(fault);
      throw fault;
    }
  }
  async function command(
    type: string,
    nativeId: string | null,
    payload: Record<string, unknown>,
    commandId: string = randomUUID(),
    cas?: ConversationSnapshot,
  ) {
    assertOpen();
    const ack = decode(
      ackSchema,
      await client.request('v4/command', {
        commandId,
        clientId,
        sessionId: nativeId,
        type,
        payload,
        issuedAt: Date.now(),
        ...(cas && { baseRevision: cas.revision, baseLogEpoch: cas.logEpoch }),
      }),
      'command ACK',
    );
    if (ack.commandId !== commandId) protocol('ZCode command ACK identity mismatch.');
    if (ack.status !== 'accepted' && ack.status !== 'duplicate')
      throw new PierError(
        ack.status === 'stale' ? 'turn_changed' : 'zcode_command_rejected',
        `ZCode ${type}: ${ack.reasonCode ?? ack.status}${ack.message ? ` (${ack.message})` : ''}`,
        409,
      );
    return ack;
  }
  async function waitFor<T>(test: () => T | undefined): Promise<T> {
    assertOpen();
    const found = test();
    if (found !== undefined) return found;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new PierError(
          'zcode_timeout',
          'ZCode command terminal state timed out.',
          504,
        );
        fail(error);
      }, timeoutMs);
      const waiter = {
        check() {
          try {
            const value = test();
            if (value === undefined) return;
            clearTimeout(timer);
            waiters.delete(waiter);
            resolve(value);
          } catch (error) {
            waiter.reject(
              error instanceof PierError
                ? error
                : new PierError('zcode_protocol', 'ZCode terminal check failed.', 502),
            );
          }
        },
        reject(error: PierError) {
          clearTimeout(timer);
          waiters.delete(waiter);
          reject(error);
        },
      };
      waiters.add(waiter);
      waiter.check();
    });
  }
  async function terminal(nativeId: string, sourceCommandId: string): Promise<Receipt> {
    return waitFor(() => {
      const state = subscriptions.get(nativeId)?.snapshot;
      if (!state) return;
      const linked = state.rows.window.filter(
        (item) =>
          (item.kind === 'turnHeader' || item.kind === 'userInput') &&
          item.sourceCommandId === sourceCommandId,
      );
      if (!linked.length) return;
      const nativeTurns = new Set(linked.map(turnId));
      if (nativeTurns.size !== 1)
        protocol('ZCode command links to ambiguous native product turns.');
      const nativeTurn = [...nativeTurns][0];
      const headers = state.rows.window.filter(
        (item) => item.kind === 'turnHeader' && item.turnId === nativeTurn,
      );
      if (headers.length > 1) protocol('ZCode product turn has ambiguous native headers.');
      const row = headers[0];
      if (!row || row.state === 'running') return;
      if (!['completedSuccess', 'completedInterrupted', 'failed'].includes(row.state ?? ''))
        protocol('ZCode correlated turn has an unknown terminal state.');
      return {
        nativeId,
        turnId: turnId(row),
        ...(row.state === 'failed' && { turnStatus: 'failed' as const }),
      };
    });
  }
  return {
    snapshot,
    current: (nativeId) => subscriptions.get(nativeId)?.snapshot,
    observe(listener) {
      assertOpen();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async create(cwd, text, commandId = randomUUID()) {
      const ack = await command(
        'createSession',
        null,
        {
          workspaceId: cwd,
          firstInput: { text },
          config: { mode: 'build' },
        },
        commandId,
      );
      if (ack.result?.type !== 'createSession' || !ack.result.sessionId)
        protocol('ZCode createSession ACK has no native session identity.');
      await snapshot(ack.result.sessionId);
      return terminal(ack.result.sessionId, commandId);
    },
    async send(nativeId, text, commandId = randomUUID()) {
      await snapshot(nativeId);
      await command('sendText', nativeId, { text }, commandId);
      return terminal(nativeId, commandId);
    },
    async interrupt(nativeId, expectedTurnId) {
      const state = await snapshot(nativeId);
      const running = state.rows.window.filter(
        (item) => item.kind === 'turnHeader' && item.state === 'running',
      );
      const row =
        running.length === 1 && running[0].turnId === expectedTurnId ? running[0] : undefined;
      const foreground = state.control.activeWorks.find(
        (work) => work.foregroundExecutionId,
      )?.foregroundExecutionId;
      if (!row || row.state !== 'running' || !foreground || !state.control.canStop)
        throw new PierError(
          'turn_changed',
          'ZCode turn is no longer the guarded foreground execution.',
          409,
        );
      await command('stop', nativeId, { expectedForegroundExecutionId: foreground });
      await waitFor(() => {
        const current = subscriptions.get(nativeId)?.snapshot;
        const observed = current?.rows.window.find((item) => item.rowId === row.rowId);
        if (!observed || observed.turnId !== expectedTurnId)
          throw new PierError('turn_changed', 'ZCode turn changed during stop.', 409);
        if (observed.state === 'running') return;
        if (!['completedSuccess', 'completedInterrupted', 'failed'].includes(observed.state ?? ''))
          protocol('ZCode stopped turn has an unknown terminal state.');
        return true;
      });
    },
    async fork(nativeId, commandId = randomUUID()) {
      const state = await snapshot(nativeId);
      const row = state.rows.window.findLast(
        (item) => item.kind === 'assistantText' && item.state === 'complete' && item.entityId,
      );
      if (!row?.entityId)
        throw new PierError(
          'zcode_fork_unavailable',
          'No stable native assistant row is available to fork.',
          409,
        );
      const ack = await command(
        'forkAssistant',
        nativeId,
        {
          target: { rowId: row.rowId, entityId: row.entityId },
        },
        commandId,
        state,
      );
      if (ack.result?.type !== 'forkAssistant' || !ack.result.sessionId)
        protocol('ZCode forkAssistant ACK has no child session identity.');
      if (ack.result.sessionId === nativeId)
        protocol('ZCode forkAssistant returned the original session identity.');
      const child = await snapshot(ack.result.sessionId);
      const notice = child.rows.window.some((item) => {
        const parsed = z
          .object({
            type: z.literal('forkNotice'),
            parentSessionId: z.literal(nativeId),
            // The public projection initially uses zero: the native fork event carries
            // targetMessageId, not the parent projection's rowId. Exact target
            // authorization belongs to the CAS command, not this display marker.
            parentRowId: z.number().int().nonnegative(),
          })
          .safeParse(item.marker);
        return item.kind === 'timelineMarker' && parsed.success;
      });
      if (!notice) protocol('ZCode fork snapshot does not confirm parent/row lineage.');
      return { nativeId: child.sessionId };
    },
    async resolveInteraction(nativeId, interactionId, answer) {
      const parsed = decode(answerSchema, answer, 'interaction answer');
      const state = await snapshot(nativeId);
      if (!state.pendingInteractions.some((item) => item.interactionId === interactionId))
        throw new PierError('approval_stale', 'ZCode interaction is no longer pending.', 409);
      await command('resolveInteraction', nativeId, { interactionId, answer: parsed });
      await waitFor(() => {
        const current = subscriptions.get(nativeId)?.snapshot;
        if (
          !current ||
          current.pendingInteractions.some((item) => item.interactionId === interactionId)
        )
          return;
        return true;
      });
    },
    async close() {
      fail(new PierError('zcode_disconnected', 'ZCode command adapter closed.', 503));
      stopFrames();
      stopClose();
      listeners.clear();
      await client.close();
    },
  };
}

import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { PierError } from '@ai-pier/core';
import type { NativeChange, NativeLiveText, NativeTransition } from '@ai-pier/core';
import { z } from 'zod';
import { planExplanation, planSteps, type PlanStep } from './plan.ts';
import type { FullThread } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

export interface LivePlanUpdate {
  threadId: string;
  turnId: string;
  explanation?: string;
  steps: PlanStep[];
  updatedAtMs: number;
}

export interface ChangesCallbacks {
  onRawFrame?(frame: unknown): void;
  onPlanUpdated?(update: LivePlanUpdate): void;
  onTurnStarted?(threadId: string, turnId: string): void;
  onTurnEnded?(threadId: string, turnId: string): void;
  onThreadReset?(threadId: string): void;
  onTransientFrame?(
    frame: unknown,
    context: { publish: (hint: NativeChange) => void; willPublish: boolean },
  ): void;
  onDisconnected?(publish: (hint: NativeChange) => void): void;
  onStopped?(): void;
}

const notice = z.object({
  method: z.string(),
  params: z.object({
    threadId: z.string().optional(),
    turnId: z.string().optional(),
    itemId: z.string().optional(),
    delta: z.string().optional(),
    explanation: z.string().nullish(),
    plan: z.array(z.unknown()).optional(),
    turn: z.object({ id: z.string(), status: z.string() }).optional(),
    item: z
      .object({
        id: z.string(),
        type: z.string(),
        content: z.unknown().optional(),
        clientId: z.string().min(1).max(256).nullish(),
        phase: z.enum(['commentary', 'final_answer']).nullish(),
      })
      .optional(),
    thread: z.object({ id: z.string() }).optional(),
  }),
});

export interface ExpectedFirstInput {
  text?: string;
  imageUrls?: readonly string[];
}

const firstTextPart = z.object({ type: z.literal('text'), text: z.string() });
const firstImagePart = z.object({ type: z.literal('image'), url: z.string() });
const syntheticLegacyItemId = /^item-\d+$/;

function matchesFirstInput(rawContent: unknown, expected: ExpectedFirstInput): boolean {
  if (!Array.isArray(rawContent)) return false;
  const expectedParts: ({ kind: 'text'; text: string } | { kind: 'image'; url: string })[] = [];
  if (expected.text) expectedParts.push({ kind: 'text', text: expected.text });
  for (const url of expected.imageUrls ?? []) expectedParts.push({ kind: 'image', url });
  if (expectedParts.length === 0 || rawContent.length !== expectedParts.length) return false;
  for (let i = 0; i < expectedParts.length; i++) {
    const want = expectedParts[i];
    if (want.kind === 'text') {
      const parsed = firstTextPart.safeParse(rawContent[i]);
      if (!parsed.success || parsed.data.text !== want.text) return false;
    } else {
      const parsed = firstImagePart.safeParse(rawContent[i]);
      if (!parsed.success || parsed.data.url !== want.url) return false;
    }
  }
  return true;
}

/** Install before turn/start so that an early native input event cannot be lost. */
export function observeFirstInput(rpc: CodexRpc, nativeId: string) {
  if (!rpc.observe) throw new PierError('codex_protocol', 'Codex 连接不提供原生会话事件。', 502);
  // A terminal notice has no item. Keep the first completed user item even if the
  // turn ends or the transport closes before the turn/start promise resumes.
  const inputs = new Map<string, z.infer<typeof notice>['params']['item']>();
  const events = new EventEmitter();
  let waitingFor: string | undefined;
  let disconnected = false;
  const stop = rpc.observe((frame) => {
    if (disconnected) return;
    if (frame === null) {
      disconnected = true;
      events.emit('ready');
      return;
    }
    const result = notice.safeParse(frame);
    if (!result.success) return;
    const { method, params } = result.data;
    if (params.threadId !== nativeId) return;
    const input =
      method === 'item/completed' && params.item?.type === 'userMessage' ? params.item : undefined;
    const turnId = input ? params.turnId : codexTurnEnd(method, params)?.turnId;
    if (!turnId || (waitingFor && turnId !== waitingFor)) return;
    if (!inputs.get(turnId)) inputs.set(turnId, input);
    if (turnId === waitingFor) events.emit('ready');
  });
  return {
    async confirm(turnId: string, expected: ExpectedFirstInput, read: () => Promise<FullThread>) {
      waitingFor = turnId;
      if (!disconnected && !inputs.has(turnId))
        await once(events, 'ready', { signal: AbortSignal.timeout(15_000) });

      // A complete native user item proves the input on this admitted turn. History
      // publication is asynchronous. Never replace conflicting evidence with a read.
      const observed = inputs.get(turnId);
      let input = observed;
      if (observed?.content === undefined) {
        if (disconnected)
          throw new PierError('codex_disconnected', 'Codex 在确认历史前断开。', 503);
        const stored = await read();
        input = stored.turns
          .find((t) => t.id === turnId)
          ?.items.find((i) => i.type === 'userMessage');
        // Codex legacy thread/read synthesizes sequential item-N IDs (e.g. "item-1")
        // whereas live item/completed notifications emit native UUID item IDs.
        const legacySyntheticIdMatch =
          observed !== undefined &&
          observed.id.trim().length > 0 &&
          input !== undefined &&
          stored.historyMode !== 'paginated' &&
          syntheticLegacyItemId.test(input.id) &&
          !syntheticLegacyItemId.test(observed.id);
        if (!input || (observed && observed.id !== input.id && !legacySyntheticIdMatch))
          throw new PierError('codex_creation_history', '新会话尚未确认首条输入。', 502);
      }
      if (!input?.id.trim() || !matchesFirstInput(input.content, expected))
        throw new PierError('codex_creation_input', '新会话的首条输入与请求不一致。', 502);
    },
    close: stop,
  };
}

function transition(
  method: string,
  params: z.infer<typeof notice>['params'],
): NativeTransition | undefined {
  if (params.turn && method === 'turn/started')
    return { type: 'turn.started', turnId: params.turn.id };
  const end = codexTurnEnd(method, params);
  if (end && end.status !== 'unknown') return { type: `turn.${end.status}`, turnId: end.turnId };
  if (params.turnId && params.item && (method === 'item/started' || method === 'item/completed')) {
    return {
      type: method === 'item/started' ? 'item.started' : 'item.completed',
      turnId: params.turnId,
      itemId: params.item.id,
      nativeType: params.item.type,
    };
  }
}

const itemKey = (threadId: string, turnId: string, itemId: string) =>
  JSON.stringify([threadId, turnId, itemId]);

/** Codex emits text on the notification stream before it writes the completed history item. */
export function changes(
  rpc: CodexRpc,
  publish: (hint: NativeChange) => void,
  callbacks?: ChangesCallbacks,
) {
  const observerId = randomUUID();
  const items = new Map<string, { nativeId: string; sample: NativeLiveText }>();
  // Only an ordered item start establishes which input preceded an output.
  // Deltas can arrive after a steer and must retain their original boundary.
  const inputs = new Map<string, { turnId: string; clientId: string }>();
  const changed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    const keys = [...changed];
    changed.clear();
    for (const key of keys) {
      const entry = items.get(key);
      if (entry?.sample.text)
        publish({ nativeId: entry.nativeId, scope: 'messages', liveText: { ...entry.sample } });
    }
  }
  const stop = rpc.observe?.((frame) => {
    callbacks?.onRawFrame?.(frame);
    if (frame === null) {
      callbacks?.onDisconnected?.(publish);
      return;
    }
    const parsed = notice.safeParse(frame);
    const parsedId = parsed.success
      ? parsed.data.method === 'thread/started'
        ? parsed.data.params.thread?.id
        : parsed.data.params.threadId
      : undefined;
    const isLiveTextDelta =
      parsed.success &&
      parsed.data.method === 'item/agentMessage/delta' &&
      Boolean(parsed.data.params.turnId && parsed.data.params.itemId && parsed.data.params.delta);
    const willPublish =
      Boolean(parsedId) &&
      !isLiveTextDelta &&
      parsed.success &&
      (parsed.data.method.startsWith('item/') ||
        parsed.data.method.startsWith('turn/') ||
        parsed.data.method.startsWith('thread/') ||
        parsed.data.method === 'serverRequest/resolved');
    callbacks?.onTransientFrame?.(frame, { publish, willPublish });
    if (!parsed.success) return;
    const { method, params } = parsed.data;
    const id = parsedId;
    if (!id) return;
    if (method === 'item/agentMessage/delta' && params.turnId && params.itemId && params.delta) {
      const key = itemKey(id, params.turnId, params.itemId);
      let entry = items.get(key);
      if (!entry) {
        if (items.size >= 256) return;
        entry = {
          nativeId: id,
          sample: {
            turnId: params.turnId,
            itemId: params.itemId,
            observerId,
            fromStart: false,
            text: '',
          },
        };
        items.set(key, entry);
        // A late subscriber did not see this item's start. Invalidate the
        // ordered turn once, without assigning the latest observed user.
        publish({ nativeId: id, scope: 'messages', changedTurn: params.turnId });
      }
      if (entry.sample.text.length + params.delta.length > 4_000_000) return;
      entry.sample.text += params.delta;
      changed.add(key);
      timer ??= setTimeout(() => {
        timer = undefined;
        flush();
      }, 60).unref();
      return;
    }
    if (params.turnId && method === 'item/started' && params.item?.type === 'userMessage') {
      inputs.delete(id);
      if (params.item.clientId)
        inputs.set(id, { turnId: params.turnId, clientId: params.item.clientId });
    }
    if (params.turnId && params.item?.type === 'agentMessage') {
      const key = itemKey(id, params.turnId, params.item.id);
      if (method === 'item/started' && !items.has(key) && items.size < 256) {
        const input = inputs.get(id);
        items.set(key, {
          nativeId: id,
          sample: {
            turnId: params.turnId,
            itemId: params.item.id,
            observerId,
            fromStart: true,
            ...(input?.turnId === params.turnId && { inputId: input.clientId }),
            text: '',
            phase: params.item.phase ?? undefined,
          },
        });
      } else if (method === 'item/completed') {
        flush();
        items.delete(key);
      }
    }
    if (method === 'turn/plan/updated' && params.turnId) {
      const steps = planSteps(params.plan);
      if (steps?.length) {
        const explanation = planExplanation({ explanation: params.explanation });
        callbacks?.onPlanUpdated?.({
          threadId: id,
          turnId: params.turnId,
          ...(explanation && { explanation }),
          steps,
          updatedAtMs: Date.now(),
        });
      }
    }
    if (method === 'turn/started' && params.turn?.id) {
      callbacks?.onTurnStarted?.(id, params.turn.id);
    }
    const terminal = codexTurnEnd(method, params);
    if (terminal && inputs.get(id)?.turnId === terminal.turnId) inputs.delete(id);
    if (terminal || method === 'thread/closed') {
      flush();
      for (const [key, entry] of items) {
        if (entry.nativeId === id && (!terminal || entry.sample.turnId === terminal.turnId))
          items.delete(key);
      }
      if (terminal) callbacks?.onTurnEnded?.(id, terminal.turnId);
    }
    if (method === 'thread/closed' || method === 'thread/reverted') {
      inputs.delete(id);
      callbacks?.onThreadReset?.(id);
    }
    if (method.startsWith('item/') || method.startsWith('turn/') || method === 'thread/reverted') {
      const event = transition(method, params);
      publish({
        nativeId: id,
        scope: 'messages',
        ...(event && { transition: event }),
        ...(params.turnId && { changedTurn: params.turnId }),
        ...(method === 'thread/reverted' && { historyRewritten: true }),
      });
    } else if (method.startsWith('thread/') || method === 'serverRequest/resolved') {
      publish({ nativeId: id, scope: 'session' });
    }
  });
  return () => {
    stop?.();
    clearTimeout(timer);
    flush();
    items.clear();
    inputs.clear();
    callbacks?.onStopped?.();
  };
}

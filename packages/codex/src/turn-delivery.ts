import { z } from 'zod';
import {
  PierError,
  type Adapter,
  type ReplyImage,
  type SessionProviderResolver,
} from '@ai-pier/core';
import type { ActivityReader } from './activity.ts';
import { replyRoute as resolveReplyRoute } from './escape-state.ts';
import { decode } from './protocol.ts';
import type { CodexRpcLifecycle } from './rpc-lifecycle.ts';
import { owned, queuedSubmission, readTurns } from './thread-history.ts';
import { resolveCodexDeliveryTurn, type ActiveTurnTracker } from './turn-control.ts';

type SendContextArg = NonNullable<Parameters<Adapter['send']>[4]>;
type SendReceiptResult = Awaited<ReturnType<Adapter['send']>>;

export interface ExplicitDeliveryDeps {
  lifecycle: CodexRpcLifecycle;
  activity: ActivityReader;
  providers?: SessionProviderResolver;
  activeTurnTracker: ActiveTurnTracker;
}

export async function sendExplicitDelivery(
  deps: ExplicitDeliveryDeps,
  nativeId: string,
  assigned: string,
  text: string,
  images: readonly ReplyImage[],
  context: SendContextArg,
): Promise<SendReceiptResult> {
  const delivery = context.delivery!;
  const { lifecycle, activity, providers, activeTurnTracker } = deps;
  const rpc = await lifecycle.resolveDeliveryRpc(nativeId, assigned);

  const input = [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...images.map((i) => ({ type: 'image', url: 'data:' + i.mediaType + ';base64,' + i.data })),
  ];
  const clientMessageId = context.requestId;
  const identity = clientMessageId ? { clientMessageId } : {};
  const params = {
    threadId: nativeId,
    input,
    ...(clientMessageId && { clientUserMessageId: clientMessageId }),
  };

  if (delivery.mode === 'steer') {
    const confirmed = delivery.turnId
      ? activeTurnTracker.lookupConfirmed(rpc, nativeId, assigned, delivery.turnId)
      : undefined;
    if (confirmed) {
      const method = 'turn/steer';
      lifecycle.threadIdleReaper.markActive(nativeId, rpc);
      try {
        const result = decode(
          z.object({ turnId: z.literal(confirmed.turnId) }),
          await rpc.request(method, { ...params, expectedTurnId: confirmed.turnId }),
          method,
        );
        return { nativeId, turnId: result.turnId, ...identity };
      } catch (error) {
        activeTurnTracker.invalidateThread(rpc, nativeId);
        throw error;
      }
    }

    const t = await readTurns(rpc, nativeId, 'control');
    await lifecycle.requireContext(rpc, t);
    const route = await resolveReplyRoute(rpc, t, activity, owned);
    const turnId = await resolveCodexDeliveryTurn(rpc, t, route, providers, lifecycle.proxyPool);
    if (!turnId || turnId !== delivery.turnId) {
      activeTurnTracker.invalidateThread(rpc, nativeId);
      throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
    }
    activeTurnTracker.recordConfirmed(rpc, assigned, t, turnId);
    const method = 'turn/steer';
    lifecycle.threadIdleReaper.markActive(nativeId, rpc);
    try {
      const result = decode(
        z.object({ turnId: z.literal(turnId) }),
        await rpc.request(method, { ...params, expectedTurnId: turnId }),
        method,
      );
      return { nativeId, turnId: result.turnId, ...identity };
    } catch (error) {
      activeTurnTracker.invalidateThread(rpc, nativeId);
      throw error;
    }
  }

  // Explicit native queue: never intercepted by steer fast path.
  const t = await readTurns(rpc, nativeId, 'control');
  await lifecycle.requireContext(rpc, t);
  const route = await resolveReplyRoute(rpc, t, activity, owned);
  const turnId = await resolveCodexDeliveryTurn(rpc, t, route, providers, lifecycle.proxyPool);
  if (!turnId || turnId !== delivery.turnId) {
    throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
  }
  if (!rpc.experimentalApi)
    throw new PierError('queue_unavailable', '当前 Codex 实例不支持原生排队。', 409);
  if (!clientMessageId) throw new PierError('invalid_request', '排队消息缺少请求标识。', 400);
  const method = 'thread/queue/add';
  const { queuedSubmission: queued } = decode(
    z.object({
      queuedSubmission: queuedSubmission.extend({
        clientUserMessageId: z.literal(clientMessageId),
      }),
    }),
    await rpc.request(method, params),
    method,
  );
  lifecycle.publish({ nativeId, scope: 'session' });
  return { nativeId, queuedId: queued.id, clientMessageId };
}

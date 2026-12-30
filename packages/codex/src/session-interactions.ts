import { LRUCache } from 'lru-cache';
import {
  nativeProviderId,
  PierError,
  type QuestionResponse,
  type SessionProviderResolver,
} from '@ai-pier/core';
import { liveApproval, reportApprovalDiagnostic, waitingForApproval } from './approvals.ts';
import { acceptsDirectInput, type ReplyRoute } from './escape-state.ts';
import type { FullThread } from './protocol.ts';
import { answerAsync, asyncCards, liveQuestions } from './questions.ts';
import type { CodexRpcLifecycle } from './rpc-lifecycle.ts';
import { owned, readTurns } from './thread-history.ts';
import { connectCodex, type CodexRpc } from './transport.ts';
import { isCodexActiveOwner } from './turn-control.ts';

export interface SessionInteractionsDeps {
  config: {
    home: string;
    endpoint?: string;
    executable: string;
    experimentalApi: boolean;
  };
  injectedRpc?: CodexRpc;
  lifecycle: CodexRpcLifecycle;
  providers?: SessionProviderResolver;
  queuedAnswers: LRUCache<string, Set<string>>;
}

export interface CodexSessionInteractions {
  review(
    id: string,
    decision?: { key: string; choice: 'accept' | 'decline' },
  ): ReturnType<typeof liveApproval>;
  questionsFor(
    rpc: CodexRpc,
    t: FullThread,
    route: ReplyRoute,
    submission?: { response: QuestionResponse; requestId: string },
  ): Promise<ReturnType<typeof asyncCards>>;
}

export function createCodexSessionInteractions(
  deps: SessionInteractionsDeps,
): CodexSessionInteractions {
  const { config, injectedRpc, lifecycle, providers, queuedAnswers } = deps;

  async function review(id: string, decision?: { key: string; choice: 'accept' | 'decline' }) {
    const assigned = providers?.assigned(id);
    if (assigned && assigned !== nativeProviderId) {
      const pooled = lifecycle.proxyPool.entryForThread(id, assigned);
      if (!pooled) {
        reportApprovalDiagnostic({
          stage: decision ? 'decide' : 'inspect',
          outcome: 'missing_proxy_owner',
          threadId: id,
          providerId: assigned,
        });
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      const rpc = await pooled.rpc;
      lifecycle.borrowRpc(rpc);
      const t = await readTurns(rpc, id, 'approval');
      await lifecycle.requireContext(rpc, t);
      if (!waitingForApproval(t) || !(await owned(rpc, id))) {
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      return await liveApproval(rpc, t, decision, assigned);
    }
    // Only the original stdio process owns its pending requests. Socket observers can rejoin.
    await lifecycle.waitForReattach();
    const activeConn = lifecycle.getActiveConnection();
    const control = activeConn ? await activeConn : injectedRpc;
    if (control) lifecycle.borrowRpc(control);
    const rpc = control
      ? ((await control.openObserver?.(() => {})) ?? control)
      : await connectCodex(config, () => {});
    try {
      const t = await readTurns(rpc, id, 'approval');
      await lifecycle.requireContext(rpc, t);
      if (!waitingForApproval(t) || !(await owned(rpc, id))) {
        if (decision)
          throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
        return [];
      }
      return await liveApproval(rpc, t, decision, nativeProviderId);
    } finally {
      if (rpc !== control) await rpc.close?.();
    }
  }

  async function questionsFor(
    rpc: CodexRpc,
    t: FullThread,
    route: ReplyRoute,
    submission?: { response: QuestionResponse; requestId: string },
  ) {
    if (await isCodexActiveOwner(rpc, t, providers, lifecycle.proxyPool)) {
      if (route.mode === 'steer') {
        const sent = queuedAnswers.get(route.turnId);
        const cards = asyncCards(t, route.turnId).filter((card) => !sent?.has(card.key));
        if (!submission) return cards;
        const { response, requestId } = submission;
        const pending = cards.find((card) => card.key === response.key);
        await answerAsync(rpc, t.id, route.turnId, pending, response, requestId);
        queuedAnswers.set(route.turnId, (sent ?? new Set()).add(response.key));
        lifecycle.publish({ nativeId: t.id, scope: 'session' });
        return [];
      }
      if (
        acceptsDirectInput(t) &&
        t.status.activeFlags?.includes('waitingOnUserInput') &&
        t.turns.some((current) => current.status === 'inProgress') &&
        rpc.observe &&
        rpc.respond
      ) {
        const link = (await rpc.openObserver?.(() => {})) ?? rpc;
        try {
          if (await owned(link, t.id)) return await liveQuestions(link, t, submission?.response);
        } finally {
          if (link !== rpc) await link.close?.();
        }
      }
    }
    if (submission) throw new PierError('question_stale', '该问题已失效或会话已变更。', 409);
    return [];
  }

  return { review, questionsFor };
}

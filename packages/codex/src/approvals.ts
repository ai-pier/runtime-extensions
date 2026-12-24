import { channel } from 'node:diagnostics_channel';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { Approval } from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';
import type { FullThread } from './protocol.ts';
import {
  APPROVAL_METHODS,
  approvalRequest,
  cardFor,
  requestThreadId,
  requestTurnId,
  type ParsedApprovalRequest,
} from './approval-cards.ts';

const approvalDiagnostics = channel('ai-pier.codex.approval');
const DEFAULT_REPLAY_WAIT_MS = 2_000;
const DETAIL_PROBE_WAIT_MS = 250;

export interface ApprovalDiagnosticEvent {
  stage: 'observe' | 'inspect' | 'decide' | 'detail';
  outcome:
    | 'parse_failed'
    | 'missing_proxy_owner'
    | 'empty_approval_cache'
    | 'no_matching_approval'
    | 'no_live_approval_cards'
    | 'observer_probe_failed';
  threadId?: string;
  providerId?: string;
  method?: string;
  hasCache?: boolean;
  cacheSize?: number;
}

export function reportApprovalDiagnostic(event: ApprovalDiagnosticEvent) {
  approvalDiagnostics.publish(event);
}

const resolved = z.object({
  method: z.literal('serverRequest/resolved'),
  params: z.object({ threadId: z.string(), requestId: z.union([z.string(), z.number()]) }),
});

const outstandingApprovals = new WeakMap<CodexRpc, Map<string | number, ParsedApprovalRequest>>();

export function hasOutstandingApprovals(rpc: CodexRpc): boolean {
  return (outstandingApprovals.get(rpc)?.size ?? 0) > 0;
}

export function observeApprovals(rpc: CodexRpc) {
  if (rpc.openObserver || !rpc.observe || !rpc.respond || outstandingApprovals.has(rpc)) return;
  const approvals = new Map<string | number, ParsedApprovalRequest>();
  outstandingApprovals.set(rpc, approvals);
  rpc.observe((frame) => {
    if (frame === null) return approvals.clear();
    const { method, params } = frame as {
      method?: string;
      params?: { threadId?: string; requestId?: number | string };
    };
    if (typeof method === 'string' && APPROVAL_METHODS.has(method)) {
      const parsed = approvalRequest.safeParse(frame);
      if (parsed.success) {
        approvals.set(parsed.data.id, parsed.data);
      } else {
        reportApprovalDiagnostic({
          stage: 'observe',
          outcome: 'parse_failed',
          method,
          ...(typeof params?.threadId === 'string' && { threadId: params.threadId }),
        });
      }
    } else if (method === 'serverRequest/resolved' && params?.requestId != null) {
      const existing = approvals.get(params.requestId);
      if (existing && requestThreadId(existing) === params.threadId)
        approvals.delete(params.requestId);
    } else if (approvals.size && typeof method === 'string') {
      const end = codexTurnEnd(method, params);
      if (end || method === 'thread/closed') {
        for (const [id, entry] of approvals) {
          const entryTurnId = requestTurnId(entry);
          if (
            requestThreadId(entry) === params?.threadId &&
            (!end || !entryTurnId || entryTurnId === end.turnId)
          ) {
            approvals.delete(id);
          }
        }
      }
    }
  });
}

export function waitingForApproval(t: FullThread) {
  return (
    !t.ephemeral &&
    t.status.type === 'active' &&
    t.status.activeFlags?.includes('waitingOnApproval') === true
  );
}

/**
 * Single source of truth for `detail.approvals` and `detail.canReview`: resolves
 * the live, actionable approval cards for a waiting thread. Stdio/proxy owners
 * consult their in-memory observer cache directly; socket servers probe via
 * a short-lived observer replay and always close the observer in `finally`.
 * Empty/withdrawn states emit a diagnostic and return `[]` so `detail()` sets
 * `canReview: false` and omits `approvals` instead of opening a blank drawer.
 */
export async function resolveLiveApprovals(
  rpc: CodexRpc,
  thread: FullThread,
  providerId?: string,
): Promise<Approval[]> {
  if (!waitingForApproval(thread)) return [];
  const cached = outstandingApprovals.get(rpc);
  if (cached) {
    const cards: Approval[] = [];
    for (const frame of cached.values()) {
      const parsed = cardFor(frame, thread);
      if (parsed) cards.push(parsed.card);
    }
    if (cards.length > 0) return cards;
    reportApprovalDiagnostic({
      stage: 'detail',
      outcome: cached.size === 0 ? 'empty_approval_cache' : 'no_matching_approval',
      threadId: thread.id,
      ...(providerId && { providerId }),
      hasCache: true,
      cacheSize: cached.size,
    });
    return [];
  }
  if (!rpc.openObserver) {
    reportApprovalDiagnostic({
      stage: 'detail',
      outcome: 'no_live_approval_cards',
      threadId: thread.id,
      ...(providerId && { providerId }),
      hasCache: false,
      cacheSize: 0,
    });
    return [];
  }
  let observer: CodexRpc | undefined;
  try {
    observer = await rpc.openObserver(() => {});
    return await liveApproval(observer, thread, undefined, providerId, {
      waitMs: DETAIL_PROBE_WAIT_MS,
      stage: 'detail',
    });
  } catch {
    reportApprovalDiagnostic({
      stage: 'detail',
      outcome: 'observer_probe_failed',
      threadId: thread.id,
      ...(providerId && { providerId }),
      hasCache: false,
      cacheSize: 0,
    });
    return [];
  } finally {
    if (observer && observer !== rpc) await observer.close?.().catch(() => {});
  }
}

export async function liveApproval(
  rpc: CodexRpc,
  thread: FullThread,
  decision?: { key: string; choice: 'accept' | 'decline' },
  providerId?: string,
  options?: { waitMs?: number; stage?: 'inspect' | 'detail' },
): Promise<Approval[]> {
  const existing = outstandingApprovals.get(rpc);
  const responders = new Map<string, (choice: 'accept' | 'decline') => unknown>();
  const cards = await liveRequests(
    rpc,
    thread,
    (frame, currentThread) => {
      const parsed = cardFor(frame, currentThread);
      if (!parsed) return;
      responders.set(parsed.card.key, parsed.respond);
      return { id: parsed.id, card: parsed.card };
    },
    decision && {
      key: decision.key,
      result(card) {
        const respond = card ? responders.get(card.key) : undefined;
        if (!card || !card.choices.includes(decision.choice) || !respond)
          throw new PierError('approval_stale', '原生请求已结束、已改变，或不支持此操作。', 409);
        return respond(decision.choice);
      },
    },
    existing,
    options?.waitMs,
  );
  if (!decision && cards.length === 0 && waitingForApproval(thread)) {
    reportApprovalDiagnostic({
      stage: options?.stage ?? 'inspect',
      outcome: existing
        ? existing.size === 0
          ? 'empty_approval_cache'
          : 'no_matching_approval'
        : 'no_live_approval_cards',
      threadId: thread.id,
      ...(providerId && { providerId }),
      hasCache: Boolean(existing),
      cacheSize: existing?.size ?? 0,
    });
  }
  return cards;
}

/** Only rejoin a verified, loaded owner. Capture outstanding server requests before its replay. */
export async function liveRequests<T extends { key: string }>(
  rpc: CodexRpc,
  thread: FullThread,
  parse: (frame: unknown, thread: FullThread) => { id: string | number; card: T } | undefined,
  decision?: { key: string; result(card: T | undefined): unknown },
  existing?: Map<string | number, unknown>,
  waitMs = DEFAULT_REPLAY_WAIT_MS,
): Promise<T[]> {
  if (!rpc.observe || !rpc.respond)
    throw new PierError('codex_protocol', '当前 Codex 连接无法处理原生请求。', 503);
  const pending = new Map<string | number, T>();
  let wake!: () => void;
  const signal = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const withdrawn = new Set<string | number>();
  let closed = false;
  const capture = (frame: unknown) => {
    if (frame === null) {
      closed = true;
      wake();
      return;
    }
    const done = resolved.safeParse(frame);
    if (done.success && done.data.params.threadId === thread.id) {
      withdrawn.add(done.data.params.requestId);
      pending.delete(done.data.params.requestId);
      return;
    }
    const value = parse(frame, thread);
    if (value && !withdrawn.has(value.id)) {
      pending.set(value.id, value.card);
      if (!decision || decision.key === value.card.key) wake();
    }
  };
  const stop = existing ? undefined : rpc.observe(capture);
  // A warm rejoin may legitimately have no supported pending frames, e.g. it was handled on the desktop.
  let timer: NodeJS.Timeout | undefined;
  try {
    if (existing) {
      for (const frame of existing.values()) capture(frame);
    } else {
      const receipt = await rpc.request('thread/resume', {
        threadId: thread.id,
        excludeTurns: true,
      });
      const joined = z
        .object({ thread: z.object({ id: z.literal(thread.id) }) })
        .safeParse(receipt);
      if (!joined.success) throw new PierError('codex_identity', 'Codex 未确认加入目标会话。', 502);
      timer = setTimeout(wake, waitMs);
      await signal;
    }
    if (closed) throw new PierError('codex_disconnected', '原生请求连接已关闭。', 503);
    if (decision) {
      const record = [...pending.entries()].find(([, card]) => card.key === decision.key);
      const result = decision.result(record?.[1]);
      // This acknowledges writing a response to the owner; only native turn history proves execution.
      if (record) {
        await rpc.respond(record[0], result);
        existing?.delete(record[0]);
      }
    }
    return [...pending.values()];
  } finally {
    clearTimeout(timer);
    stop?.();
  }
}

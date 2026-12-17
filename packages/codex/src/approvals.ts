import { createHash } from 'node:crypto';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { Approval } from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';
import type { FullThread } from './protocol.ts';

const baseRequest = z.object({
  id: z.union([z.string(), z.number().int()]),
  method: z.enum(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']),
  params: z.looseObject({
    threadId: z.string(),
    turnId: z.string(),
    itemId: z.string(),
    startedAtMs: z.number(),
    command: z.string().nullish(),
    cwd: z.string().nullish(),
    reason: z.string().nullish(),
    grantRoot: z.string().nullish(),
    availableDecisions: z.array(z.unknown()).nullish(),
  }),
});
const resolved = z.object({
  method: z.literal('serverRequest/resolved'),
  params: z.object({ threadId: z.string(), requestId: z.union([z.string(), z.number()]) }),
});
const outstandingApprovals = new WeakMap<CodexRpc, Map<string | number, unknown>>();

export function observeApprovals(rpc: CodexRpc) {
  if (rpc.openObserver || !rpc.observe || !rpc.respond || outstandingApprovals.has(rpc)) return;
  const approvals = new Map<string | number, z.infer<typeof baseRequest>>();
  outstandingApprovals.set(rpc, approvals);
  rpc.observe((frame) => {
    if (frame === null) return approvals.clear();
    const { method, params } = frame as {
      method: string;
      params?: { threadId?: string; requestId?: number | string };
    };
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      const parsed = baseRequest.safeParse(frame);
      if (parsed.success) approvals.set(parsed.data.id, parsed.data);
    } else if (method === 'serverRequest/resolved' && params?.requestId != null) {
      if (approvals.get(params.requestId)?.params.threadId === params.threadId)
        approvals.delete(params.requestId);
    } else if (approvals.size) {
      const end = codexTurnEnd(method, params);
      if (end || method === 'thread/closed') {
        for (const [id, { params: p }] of approvals)
          if (p.threadId === params?.threadId && (!end || p.turnId === end.turnId))
            approvals.delete(id);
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

function cardFor(frame: unknown, thread: FullThread) {
  const parsed = baseRequest.safeParse(frame);
  if (!parsed.success) return;
  const { params: p, id, method } = parsed.data;
  if (p.threadId !== thread.id) return;
  const command = method === 'item/commandExecution/requestApproval';
  const item = thread.turns
    .find((turn) => turn.id === p.turnId)
    ?.items.find((item) => item.id === p.itemId);
  const changes = !command && Array.isArray(item?.changes) ? item.changes : [];
  const description = [
    p.cwd || thread.cwd,
    command ? p.command : p.grantRoot ? '授权写入目录 ' + p.grantRoot : null,
    ...changes.map((c) => [c?.path, c?.diff].filter((v) => typeof v === 'string').join('\n')),
    p.reason,
  ]
    .filter(Boolean)
    .join('\n');
  // Unsupported permission amendments/network policies need the original native approval UI.
  const understandable = command
    ? !!p.command &&
      (!p.kind || p.kind === 'command') &&
      !p.additionalPermissions &&
      !p.networkApprovalContext
    : !!p.grantRoot || changes.length > 0;
  const choices: Approval['choices'] = (['accept', 'decline'] as const).filter(
    (d) =>
      (d !== 'accept' || understandable) &&
      (!p.availableDecisions || p.availableDecisions.includes(d)),
  );
  if (choices.length === 0) return;
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        method,
        p.threadId,
        p.turnId,
        p.itemId,
        p.startedAtMs,
        p.approvalId,
        id,
        description,
        choices,
      ]),
    )
    .digest('base64url');
  const card: Approval = {
    key,
    title: command ? 'Codex 请求执行命令' : 'Codex 请求修改文件',
    description,
    choices,
  };
  return { id, card };
}

export async function liveApproval(
  rpc: CodexRpc,
  thread: FullThread,
  decision?: { key: string; choice: 'accept' | 'decline' },
): Promise<Approval[]> {
  return liveRequests(
    rpc,
    thread,
    cardFor,
    decision && {
      key: decision.key,
      result(card) {
        if (!card?.choices.includes(decision.choice))
          throw new PierError('approval_stale', '原生请求已结束、已改变，或不支持此操作。', 409);
        return { decision: decision.choice };
      },
    },
    outstandingApprovals.get(rpc),
  );
}

/** Only rejoin a verified, loaded owner. Capture outstanding server requests before its replay. */
export async function liveRequests<T extends { key: string }>(
  rpc: CodexRpc,
  thread: FullThread,
  parse: (frame: unknown, thread: FullThread) => { id: string | number; card: T } | undefined,
  decision?: { key: string; result(card: T | undefined): unknown },
  existing?: Map<string | number, unknown>,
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
      timer = setTimeout(wake, 2_000);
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

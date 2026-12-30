import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type {
  HistoryObservation,
  HistoryObservationRequest,
  HistoryRequest,
  TranscriptPage,
  TurnSummary,
} from '@ai-pier/core';
import { liveInputs } from './messages.ts';
import { decode, fullThread, item, thread, turn } from './protocol.ts';
import type { FullThread } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

export type ThreadHeader = z.infer<typeof thread>;
export type ThreadHistory = FullThread &
  Pick<TranscriptPage, 'history'> & { observation?: HistoryObservation };

export type ReadTurnsRequest =
  | 'full'
  | 'media'
  | 'control'
  | 'approval'
  | (Omit<HistoryRequest, 'before'> & { before?: string })
  | { observe: HistoryObservationRequest };

export const IDLE_THREAD_STATUSES = new Set(['idle', 'notLoaded', 'systemError']);

export const turnItem = z.object({
  turnId: z.string(),
  item,
  startedAtMs: z.number().nullish(),
  completedAtMs: z.number().nullish(),
});

export const queuedSubmission = z.object({
  id: z.string().min(1),
  clientUserMessageId: z.string().min(1),
  input: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

export async function readPage<T>(
  rpc: CodexRpc,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  limit: number,
  cursor?: string | null,
) {
  return decode(
    z.object({ data: z.array(schema), nextCursor: z.string().nullish() }),
    await rpc.request(method, { ...params, limit, ...(cursor != null && { cursor }) }),
    method,
  );
}

export async function pageAll<T>(
  rpc: CodexRpc,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  limit = 100,
  shouldStop?: () => boolean,
) {
  const entries: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    if (shouldStop?.()) break;
    const page: { data: T[]; nextCursor?: string | null } = await readPage(
      rpc,
      method,
      params,
      schema,
      limit,
      cursor,
    );
    entries.push(...page.data);
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (cursors.has(cursor))
        throw new PierError('codex_protocol', 'Codex returned a repeated pagination cursor.', 502);
      cursors.add(cursor);
    }
  } while (cursor !== null && !shouldStop?.());
  return entries;
}

export async function readThread<T extends ThreadHeader>(
  rpc: CodexRpc,
  nativeId: string,
  schema: z.ZodType<T>,
  includeTurns: boolean,
) {
  const method = 'thread/read';
  const result = decode(
    z.object({ thread: schema }),
    await rpc.request(method, { threadId: nativeId, includeTurns }),
    method,
  );
  if (result.thread.id !== nativeId)
    throw new PierError('codex_identity', 'Codex 返回了其他会话。', 502);
  return result.thread;
}

function planObservation(
  turns: FullThread['turns'],
  request: HistoryObservationRequest,
): HistoryObservation {
  const inventory = turns.map(({ items: _items, itemsView: _view, ...header }) => ({
    id: header.id,
    revision: createHash('sha256').update(JSON.stringify(header)).digest('hex'),
  }));
  if (new Set(inventory.map(({ id }) => id)).size !== inventory.length)
    throw new PierError('codex_protocol', 'Codex 返回了重复的轮次。', 502);
  const checkpoint = request.checkpoint ?? [];
  const reshaped = inventory.some(
    ({ id }, index) => checkpoint[index] && checkpoint[index].id !== id,
  );
  if (request.rewritten || reshaped)
    return { turns: inventory, readTurns: inventory.map(({ id }) => id) };
  const dirty = new Set(request.changedTurns);
  const readTurns = inventory.flatMap(({ id, revision }, index) =>
    checkpoint[index]?.revision !== revision ||
    index === inventory.length - 1 ||
    turns[index].status === 'inProgress' ||
    dirty.has(id)
      ? [id]
      : [],
  );
  return { turns: inventory, readTurns };
}

export async function readTurns(
  rpc: CodexRpc,
  nativeId: string,
  request: ReadTurnsRequest,
  onMetadata?: (metadata: ThreadHeader) => void,
): Promise<ThreadHistory> {
  const metadata = await readThread(rpc, nativeId, thread, false);
  onMetadata?.(metadata);
  if (
    request === 'control' &&
    (metadata.status.type === 'idle' ||
      metadata.status.type === 'systemError' ||
      (metadata.status.type === 'notLoaded' && metadata.path))
  ) {
    // Starting an idle turn needs only native ownership and the thread header.
    // Steering still reads the active turn ID from the source.
    return { ...metadata, turns: [] };
  }
  if (metadata.historyMode === undefined) {
    // Older app-servers did not advertise history modes or the corresponding read API.
    if (typeof request === 'object' && 'before' in request && request.before)
      throw new PierError('history_unavailable', '此会话不提供历史分页。', 409);
    const startedAt = Date.now();
    const full = await readThread(rpc, nativeId, fullThread, true);
    if (request === 'control') {
      channel('ai-pier.codex.observation').publish({
        stage: 'steer-control-legacy-read',
        threadId: nativeId,
        turnCount: full.turns.length,
        durationMs: Date.now() - startedAt,
      });
    }
    return full;
  }

  const legacyMode = metadata.historyMode === 'legacy';
  const entireHistory = request === 'full' || (typeof request === 'object' && 'observe' in request);

  const method = 'thread/turns/list';
  const params = {
    threadId: nativeId,
    itemsView: legacyMode && request !== 'control' ? 'full' : 'notLoaded',
  };
  let history: TranscriptPage['history'];
  let observation: HistoryObservation | undefined;
  let turns: FullThread['turns'];
  if (entireHistory || request === 'media') {
    // Legacy turn pages carry full items (including live imageView). Always
    // paginate via thread/turns/list so large legacy histories never exceed the
    // WS message limit and drop unrelated RPCs on the shared connection.
    turns = await pageAll(
      rpc,
      method,
      { ...params, sortDirection: 'asc' },
      turn,
      legacyMode ? 4 : undefined,
    );
    // Legacy returns full items in every turn page and lacks per-turn item
    // lookup or item-aware turn headers, so observation stays full-projection.
    if (!legacyMode && typeof request === 'object' && 'observe' in request) {
      observation = planObservation(turns, request.observe);
    }
  } else {
    const latestOnly = request === 'control' || request === 'approval';
    const prefix = nativeId + '.';
    const before = latestOnly ? undefined : request.before;
    if (before && (!before.startsWith(prefix) || before.length === prefix.length))
      throw new PierError('invalid_request', '历史游标不属于这段会话。', 400);
    const cursor = before?.slice(prefix.length);
    const page = await readPage(
      rpc,
      method,
      { ...params, sortDirection: 'desc' },
      turn,
      latestOnly ? 1 : request.turns,
      cursor,
    );
    turns = page.data.reverse();
    if (!latestOnly) {
      if (page.nextCursor && (page.nextCursor === cursor || !turns.length))
        throw new PierError('codex_protocol', 'Codex 返回了无效的历史游标。', 502);
      history = page.nextCursor ? { before: prefix + page.nextCursor } : {};
    }
  }
  if (new Set(turns.map(({ id }) => id)).size !== turns.length) {
    throw new PierError('codex_protocol', 'Codex 返回了重复的轮次。', 502);
  }
  if (params.itemsView === 'full' && turns.some((current) => current.itemsView !== 'full')) {
    throw new PierError('codex_protocol', 'Codex 返回了未加载完整的历史轮次。', 502);
  }
  if (!legacyMode && request !== 'control') {
    const read = observation && new Set(observation.readTurns);
    const targetTurns = read ? turns.filter(({ id }) => read.has(id)) : turns;
    const itemConcurrency = 4;
    for (let i = 0; i < targetTurns.length; i += itemConcurrency) {
      await Promise.all(
        targetTurns.slice(i, i + itemConcurrency).map(async (current) => {
          const items = await pageAll(
            rpc,
            'thread/items/list',
            { threadId: nativeId, turnId: current.id, sortDirection: 'asc' },
            turnItem,
            10,
          );
          if (items.some((row) => row.turnId !== current.id))
            throw new PierError('codex_identity', 'Codex 返回了其他轮次的记录。', 502);
          current.items = items.map((row) => ({
            ...row.item,
            ...(row.startedAtMs != null && { startedAtMs: row.startedAtMs }),
            ...(row.completedAtMs != null && { completedAtMs: row.completedAtMs }),
          }));
          current.itemsView = 'full';
        }),
      );
    }
  }
  return { ...metadata, turns, history, observation };
}

export function summarizeTurns(t: FullThread): TurnSummary[] {
  return t.turns.map((current) => ({
    id: current.id,
    liveInputs: liveInputs(current),
    status:
      current.status === 'inProgress'
        ? 'running'
        : current.status === 'completed' ||
            current.status === 'failed' ||
            current.status === 'interrupted'
          ? current.status
          : 'unknown',
    ...(current.startedAt != null && {
      startedAt: new Date(current.startedAt * 1000).toISOString(),
    }),
    ...(current.completedAt != null && {
      completedAt: new Date(current.completedAt * 1000).toISOString(),
    }),
    ...(current.durationMs != null && { durationMs: current.durationMs }),
  }));
}

export function projectObservedTurn<T extends FullThread>(t: T, activeTurnId?: string): T {
  if (!activeTurnId) return t;
  // A reader outside the writer can infer interruption from an unfinished rollout. The
  // writer lock and an open native event for this exact turn provide the current state.
  const turns = t.turns.map((current) =>
    current.id === activeTurnId && current.status === 'interrupted' && current.completedAt == null
      ? { ...current, status: 'inProgress', error: undefined }
      : current,
  );
  return { ...t, turns };
}

export async function owned(rpc: CodexRpc, nativeId: string) {
  const loaded = await pageAll(rpc, 'thread/loaded/list', {}, z.string());
  return loaded.includes(nativeId);
}

export async function readQueue(rpc: CodexRpc, threadId: string) {
  if (!rpc.experimentalApi) return;
  try {
    const entries = await pageAll(rpc, 'thread/queue/list', { threadId }, queuedSubmission);
    return entries.map(({ id, input, clientUserMessageId }) => ({
      id,
      text:
        input
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n') || '附件',
      clientMessageId: clientUserMessageId,
    }));
  } catch (error) {
    if (error instanceof PierError && error.code === 'queue_unavailable') return;
    throw error;
  }
}

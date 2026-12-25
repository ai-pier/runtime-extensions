import type { DatabaseSync } from 'node:sqlite';
import {
  PierError,
  historyLimits,
  type DetailReadOptions,
  type HistoryRequest,
  type Message,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';
import { z } from 'zod';
import { ReadBudget, readBudgets } from './database.ts';
import {
  decode,
  entryRow,
  messageRow,
  notDeleted,
  partRow,
  todoRow,
  type Schema,
} from './schema.ts';
import { digest, parseMessage, projectPart } from './parts.ts';
import { projectEntry, projectPlan } from './plan.ts';

export interface HistorySnapshot {
  messages: Message[];
  turns: TurnSummary[];
  latestPlan: TranscriptPage['latestPlan'];
  lastReplyModel?: string;
}
export function readHistorySnapshot(
  db: DatabaseSync,
  schema: Schema,
  budget: ReadBudget,
  nativeId: string,
  options: Pick<DetailReadOptions, 'toolBodies'> = {},
): HistorySnapshot {
  const inputRows = budget
    .rows(
      db,
      `SELECT id, session_id, sequence, time_created, time_updated, data FROM message WHERE session_id = ?${notDeleted(schema, 'message')} ORDER BY sequence, time_created, id LIMIT ?`,
      [nativeId, readBudgets.messages + 1],
      readBudgets.messages,
    )
    .map((row) => decode(messageRow, row, 'message row'));
  const largest = db
    .prepare('SELECT max(length(CAST(data AS BLOB))) AS bytes FROM part WHERE session_id = ?')
    .get(nativeId);
  const largestBytes = z.object({ bytes: z.number().nullable() }).parse(largest).bytes;
  if (largestBytes !== null && largestBytes > readBudgets.bytes)
    throw new PierError(
      'read_budget_exceeded',
      'ZCode part exceeds the native JSON read budget',
      413,
    );
  // Remove heavy tool bodies inside SQLite before transferring them to the daemon.
  const strip = `(CASE WHEN json_valid(data) THEN json_extract(data, '$.type') = 'tool' AND (${options.toolBodies === 'on-demand' ? '1' : 'length(CAST(data AS BLOB)) > 32768'}) ELSE 0 END)`;
  // Read completed answers before deferral. Unrecognized results still use the original bodyRef.
  const question = `json_extract(data, '$.tool') IS 'AskUserQuestion' AND json_extract(data, '$.state.status') IS 'completed'`;
  const liveOwner = schema.deleted.has('message')
    ? ' AND NOT EXISTS (SELECT 1 FROM message AS owner WHERE owner.id = part.message_id AND owner.session_id = part.session_id AND owner.time_deleted IS NOT NULL)'
    : '';
  const rows = budget.rows(
    db,
    `SELECT id, message_id, session_id, sequence, time_created, time_updated, length(CAST(data AS BLOB)) AS raw_bytes, ${strip} AS body_omitted,
    CASE WHEN ${strip} AND NOT (${question}) THEN json_remove(data, '$.state.input', '$.state.output', '$.state.error', '$.state.raw') ELSE data END AS data
    FROM part WHERE session_id = ?${notDeleted(schema, 'part')}${liveOwner} ORDER BY sequence, time_created, id LIMIT ?`,
    [nativeId, readBudgets.parts + 1],
    readBudgets.parts,
  );
  const parts = rows.map((row) => ({
    ...decode(partRow, row, 'part row'),
    raw_bytes: z.number().parse(row.raw_bytes),
    body_omitted: row.body_omitted === 1,
  }));
  const messages: Message[] = [];
  const turns: TurnSummary[] = [];
  const turnsById = new Map<string, TurnSummary>();
  const partsByMessage = new Map<string, typeof parts>();
  for (const part of parts) {
    const bucket = partsByMessage.get(part.message_id);
    if (bucket) bucket.push(part);
    else partsByMessage.set(part.message_id, [part]);
  }
  const turnForMessage = new Map<string, string>();
  const visibleIds = new Set<string>();
  const anchoredTurns = new Set<string>();
  const activeToolTurns = new Set<string>();
  const legacyFinals = new Map<string, { completedAt?: string }>();
  let currentTurn = `initial-${nativeId}`;
  let lastReplyModel: string | undefined;
  for (const row of inputRows) {
    budget.add();
    const data = parseMessage(row);
    const anchoredTurn = data.anchor?.productTurnId ?? data.anchor?.turnId;
    if (anchoredTurn) currentTurn = anchoredTurn;
    else if (data.role === 'user') currentTurn = row.id;
    else {
      const parent = data.parentID;
      if (parent && turnForMessage.has(parent)) currentTurn = turnForMessage.get(parent)!;
    }
    turnForMessage.set(row.id, currentTurn);
    if (anchoredTurn) anchoredTurns.add(currentTurn);
    let turn = turnsById.get(currentTurn);
    if (!turn) {
      turn = {
        id: currentTurn,
        status: 'unknown',
        startedAt: new Date(row.time_created).toISOString(),
      };
      turns.push(turn);
      turnsById.set(currentTurn, turn);
    }
    if (data.role === 'assistant') {
      if (data.modelId) lastReplyModel = data.modelId;
      // Message completion/finish describe one model response, not a native
      // product-turn terminal. Only the unanchored historical boundary uses
      // a final stop response, after checking every persisted tool state.
      if (data.finish === 'stop' && !data.error) {
        legacyFinals.set(currentTurn, {
          ...(data.time?.completed !== undefined && {
            completedAt: new Date(data.time.completed).toISOString(),
          }),
        });
      } else {
        legacyFinals.delete(currentTurn);
      }
    }
    const hidden =
      data.visibility === 'model-only' ||
      data.semantics?.transcriptVisibility === 'hidden' ||
      data.semantics?.uiVisibility === 'hidden' ||
      data.semantics?.uiVisibility === 'debug';
    if (!hidden) visibleIds.add(row.id);
    for (const part of partsByMessage.get(row.id) ?? []) {
      budget.add();
      const message = projectPart(part, data.role, currentTurn);
      if (message) {
        if (message.nativeType === 'tool.pending' || message.nativeType === 'tool.running')
          activeToolTurns.add(currentTurn);
        if (!hidden) messages.push(message);
      }
    }
  }
  // Orphans must never disappear into an apparently complete history.
  for (const part of parts)
    if (!turnForMessage.has(part.message_id))
      throw new PierError(
        'history_corrupt',
        `ZCode part ${part.id} has no owning message in this session`,
        422,
      );
  const entries = budget
    .rows(
      db,
      `SELECT id, session_id, type, time_created, time_updated, data FROM session_entry WHERE session_id = ?${notDeleted(schema, 'session_entry')} ORDER BY time_created, id LIMIT ?`,
      [nativeId, readBudgets.entries + 1],
      readBudgets.entries,
    )
    .map((row) => decode(entryRow, row, 'entry row'));
  const insertedAfter = new Map<string, number>();
  for (const entry of entries) {
    budget.add();
    const preceding = inputRows.findLast((row) => row.time_created <= entry.time_created);
    const turnId = preceding && turnForMessage.get(preceding.id);
    const display = projectEntry(entry, turnId);
    if (!display) continue;
    // Keep message/part ordering intact; entries join after their nearest prior native message.
    const ownerIndex =
      preceding && visibleIds.has(preceding.id)
        ? messages.findLastIndex((message) => message.sourceMessageId === preceding.id)
        : -1;
    const offset = preceding ? (insertedAfter.get(preceding.id) ?? 0) : 0;
    const index = ownerIndex >= 0 ? ownerIndex + 1 + offset : messages.length;
    messages.splice(index, 0, display);
    if (preceding && ownerIndex >= 0) insertedAfter.set(preceding.id, offset + 1);
  }
  const todos = budget
    .rows(
      db,
      `SELECT content, status, priority, position, time_created, time_updated FROM todo WHERE session_id = ?${notDeleted(schema, 'todo')} ORDER BY position LIMIT ?`,
      [nativeId, readBudgets.todos + 1],
      readBudgets.todos,
    )
    .map((row) => decode(todoRow, row, 'todo row'));
  for (const turn of turns) {
    const final = legacyFinals.get(turn.id);
    if (!anchoredTurns.has(turn.id) && !activeToolTurns.has(turn.id) && final) {
      turn.status = 'completed';
      if (final.completedAt) turn.completedAt = final.completedAt;
    }
  }
  return {
    messages,
    turns,
    latestPlan: projectPlan(nativeId, todos),
    ...(lastReplyModel && { lastReplyModel }),
  };
}

const cursorSchema = z
  .object({ nativeId: z.string(), turnId: z.string(), revision: z.string() })
  .strict();
function prefixRevision(snapshot: HistorySnapshot, turnIndex: number): string {
  const ids = new Set(snapshot.turns.slice(0, turnIndex).map((turn) => turn.id));
  return digest(snapshot.messages.filter((message) => message.turnId && ids.has(message.turnId)));
}
function cursorFor(nativeId: string, snapshot: HistorySnapshot, index: number): string {
  return Buffer.from(
    JSON.stringify({
      nativeId,
      turnId: snapshot.turns[index].id,
      revision: prefixRevision(snapshot, index),
    }),
  ).toString('base64url');
}
function limitTurns(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > historyLimits.maxTurns)
    throw new PierError(
      'invalid_history_request',
      `ZCode turns must be between 1 and ${historyLimits.maxTurns}`,
      400,
    );
  return value;
}
export function windowHistory(
  nativeId: string,
  snapshot: HistorySnapshot,
  options: DetailReadOptions | HistoryRequest = {},
): TranscriptPage {
  let end = snapshot.turns.length;
  const requested =
    'turns' in options ? options.turns : (options.recentTurns ?? historyLimits.recentTurns);
  const count = limitTurns(requested);
  if ('before' in options) {
    if (options.before.length > historyLimits.cursorLength)
      throw new PierError('invalid_history_cursor', 'ZCode cursor is too long', 400);
    let cursor: z.infer<typeof cursorSchema>;
    try {
      cursor = cursorSchema.parse(
        JSON.parse(Buffer.from(options.before, 'base64url').toString('utf8')),
      );
    } catch (error) {
      throw new PierError(
        'invalid_history_cursor',
        `Invalid ZCode cursor: ${error instanceof Error ? error.message : String(error)}`,
        400,
      );
    }
    end = snapshot.turns.findIndex((turn) => turn.id === cursor.turnId);
    if (
      cursor.nativeId !== nativeId ||
      end < 0 ||
      prefixRevision(snapshot, end) !== cursor.revision
    )
      throw new PierError(
        'history_changed',
        'ZCode history cursor no longer matches this source snapshot',
        409,
      );
  }
  const start = Math.max(0, end - count);
  const turns = snapshot.turns.slice(start, end);
  const ids = new Set(turns.map((turn) => turn.id));
  return {
    ...(snapshot.latestPlan && { latestPlan: snapshot.latestPlan }),
    turns,
    messages: snapshot.messages.filter((message) =>
      message.turnId ? ids.has(message.turnId) : start === 0,
    ),
    history: { ...(start > 0 && { before: cursorFor(nativeId, snapshot, start) }) },
  };
}

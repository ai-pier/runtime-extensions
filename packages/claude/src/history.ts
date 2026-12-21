import { createHash } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { transcriptEntries, type TranscriptRecord } from './json-lines.ts';
import { channel } from 'node:diagnostics_channel';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import { getSessionInfo, getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import type {
  SDKSessionInfo,
  SessionMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import {
  PierError,
  replyImageLimits,
  type ActivityWaitItem,
  type HistoryObservation,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type ObservedTurn,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';
import { imageFromRows } from './images.ts';
import { classifyMessage } from './synthetic-messages.ts';
import { convertMessages } from './timeline.ts';
import { latestOpenTurn, projectTurns, type HistoryRow } from './turns.ts';
import { object, string } from './tool-step.ts';
import { scanClaudeWaitTail, scanClaudeWaits } from './wait-tracker.ts';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const diagnostics = channel('ai-pier.claude.history');
const missing = () => new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
const conflict = () =>
  new PierError(
    'source_identity_conflict',
    '原生来源中存在归属不唯一的会话记录，无法确认原会话。',
    409,
  );

function absent(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}
async function directories(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}
async function projects(profile: string) {
  const root = join(profile, 'projects');
  return (await directories(root))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(root, entry.name));
}
async function fileAt(path: string) {
  try {
    const info = await stat(path, { bigint: true });
    if (info.isFile() && info.size > 0n) {
      const { dev, ino, size, mtimeNs, ctimeNs } = info;
      return { path, dev, ino, size, revision: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
    }
  } catch (error) {
    if (!absent(error)) throw error;
  }
}
type TranscriptFile = NonNullable<Awaited<ReturnType<typeof fileAt>>>;

const WAIT_TAIL_BYTES = 128 * 1024;

async function readWaitTail(owner: TranscriptFile): Promise<ActivityWaitItem[]> {
  const handle = await open(owner.path, 'r');
  try {
    const length = Math.min(WAIT_TAIL_BYTES, Number(owner.size));
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Number(owner.size) - length);
    return scanClaudeWaitTail(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
}

// The SDK catalog chooses the latest UUID copy; its UUID reader stops at the first project
// containing that filename. A physical location is not part of SDKSessionInfo. Check the local
// index by filename before reading raw metadata for an SDK-selected session.
async function transcriptFiles(paths: string[]) {
  return (await Promise.all(paths.map(fileAt))).filter((owner) => owner !== undefined);
}
async function originalFile(profile: string, id: string) {
  if (!uuid.test(id)) throw missing();
  const owners = await transcriptFiles(
    (await projects(profile)).map((dir) => join(dir, id + '.jsonl')),
  );
  if (owners.length > 1) throw conflict();
  if (!owners.length) throw missing();
  return owners[0];
}
async function readOriginal<T>(
  profile: string,
  id: string,
  read: (path: string, original: TranscriptFile) => Promise<T>,
) {
  const original = await originalFile(profile, id);
  const result = await read(original.path, original);
  checkIdentity(original, await originalFile(profile, id));
  return result;
}
function checkIdentity(original: TranscriptFile, current: TranscriptFile) {
  if (
    current.path !== original.path ||
    current.dev !== original.dev ||
    current.ino !== original.ino
  )
    throw conflict();
}
async function catalogPaths(profile: string, ids: Set<string>) {
  const candidates = new Map<string, string[]>();
  for (const dir of await projects(profile)) {
    for (const entry of await directories(dir)) {
      if (!entry.name.endsWith('.jsonl') || (!entry.isFile() && !entry.isSymbolicLink())) continue;
      const id = entry.name.slice(0, -6);
      if (!ids.has(id)) continue;
      const path = join(dir, entry.name);
      const files = candidates.get(id);
      if (files) files.push(path);
      else candidates.set(id, [path]);
    }
  }
  return candidates;
}

async function nativeStart(path: string, id: string) {
  // Inline images can put the first complete user record past the SDK's metadata window.
  const maxBytes = Math.ceil((replyImageLimits.totalBytes * 4) / 3) + 256 * 1024;
  let cwd: string | undefined;
  let title: string | undefined;
  for await (const { entry: row } of transcriptEntries(path, maxBytes)) {
    if (row.sessionId !== id || row.isSidechain === true) continue;
    if (!cwd && typeof row.cwd === 'string' && row.cwd) cwd = row.cwd;
    if (!title && row.type === 'user') {
      const prompt = classifyMessage(row).title;
      if (prompt) title = Array.from(prompt.replace(/\s+/g, ' ')).slice(0, 120).join('');
    }
    if (cwd && title) break;
  }
  return { cwd, title };
}

async function completeSummary(info: SDKSessionInfo, path: string): Promise<NativeSession> {
  // SDK firstPrompt has already lost flags such as origin and can even be a
  // rewritten command. Only a named session can bypass native prompt selection.
  const start =
    !info.cwd || !info.customTitle ? await nativeStart(path, info.sessionId) : undefined;
  return {
    nativeId: info.sessionId,
    title: info.customTitle || start?.title || '未命名会话',
    cwd: info.cwd || start?.cwd || '',
    updatedAt: new Date(info.lastModified).toISOString(),
  };
}

export interface ClaudeSessionFacts extends NativeSession {
  waitItems?: ActivityWaitItem[];
}

export async function listClaudeSessions(profile: string) {
  const listed = await listSessions();
  const ids = new Set(listed.map((info) => info.sessionId));
  // Scan project directories once per catalog snapshot, not once per title.
  // Bound open streams even for profiles with thousands of inline-image prompts.
  const paths = await catalogPaths(profile, ids);
  const owners = new Map<string, TranscriptFile>();
  const sessions: ClaudeSessionFacts[] = [];
  let ambiguous = false;
  const batchSize = 16;
  for (let i = 0; i < listed.length; i += batchSize) {
    const batch = await Promise.all(
      listed.slice(i, i + batchSize).map(async (info) => {
        const files = await transcriptFiles(paths.get(info.sessionId) ?? []);
        if (files.length > 1) {
          ambiguous = true;
          return;
        }
        if (!files.length) return;
        const owner = files[0];
        try {
          const [session, waitItems] = await Promise.all([
            completeSummary(info, owner.path),
            readWaitTail(owner),
          ]);
          owners.set(info.sessionId, owner);
          return waitItems.length ? { ...session, waitItems } : session;
        } catch (error) {
          // The transcript can be rotated/deleted between the catalog scan and the
          // read. A single vanished file must not fail the whole catalog snapshot.
          if (absent(error)) {
            diagnostics.publish({
              stage: 'session-scan',
              code: 'transcript_vanished',
              sessionId: info.sessionId,
            });
            return;
          }
          throw error;
        }
      }),
    );
    for (const session of batch) if (session) sessions.push(session);
  }
  const after = await catalogPaths(profile, ids);
  const vanished = new Set<string>();
  for (const [id, owner] of owners) {
    const files = await transcriptFiles(after.get(id) ?? []);
    if (!files.length) {
      vanished.add(id);
      continue;
    }
    if (files.length > 1) throw conflict();
    checkIdentity(owner, files[0]);
  }
  return {
    sessions: sessions.filter((session) => !vanished.has(session.nativeId)),
    conflict: ambiguous ? conflict() : undefined,
  };
}

async function summary(id: string, path: string) {
  const info = await getSessionInfo(id);
  if (!info) throw missing();
  if (info.sessionId !== id)
    throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
  return completeSummary(info, path);
}

export const findClaudeSession = (profile: string, id: string, newInputId?: string) =>
  readOriginal(profile, id, async (path, original): Promise<ClaudeSessionFacts> => {
    // A fresh writer must not replay an input already recorded on the selected branch.
    if (
      newInputId &&
      (await snapshotFor(id, original)).ranges.some((range) => range.id === newInputId)
    )
      throw new PierError('duplicate_request', '消息标识已使用。', 409);
    const [session, waitItems] = await Promise.all([summary(id, path), readWaitTail(original)]);
    return waitItems.length ? { ...session, waitItems } : session;
  });

export const readClaudeOpenTurn = (profile: string, id: string) =>
  readOriginal(profile, id, async (_, original) => {
    const current = cachedSnapshot(original);
    return current
      ? current.openTurn
      : latestOpenTurn(await readConversationRows(id, original.path));
  });

function lastModel(rows: readonly SessionMessage[]) {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.type !== 'assistant' || row.parent_agent_id || row.parent_tool_use_id) continue;
    const model = string(object(row.message).model);
    // The native client also writes synthetic assistant errors that made no model request.
    if (model?.trim() && model !== '<synthetic>') return model;
  }
}

// Keep only a public label on this SDK-selected row. API payloads can contain private text.
function nativeFailure(message: unknown, error: unknown) {
  const { model, content, stop_reason } = object(message);
  if (model !== '<synthetic>') return;
  const block = Array.isArray(content) && content.length === 1 ? object(content[0]) : undefined;
  if (block?.text === 'Request timed out') return '本轮回复超时';
  if (
    error === 'invalid_request' &&
    stop_reason === 'stop_sequence' &&
    block?.type === 'text' &&
    block.text === 'Prompt is too long'
  )
    return '本轮上下文过长';
  return '本轮回复失败';
}

// Restore only facts belonging to rows on the SDK-selected branch. In particular,
// the SDK flattens visibility flags into is_meta and omits local_command.content.
function nativeRow(row: SessionMessage, record?: TranscriptRecord): HistoryRow {
  if (!record || record.entry.type !== row.type) return row;
  const raw = record.entry;
  if (row.type === 'system' && raw.subtype === 'local_command' && typeof raw.content === 'string')
    return { ...row, message: { content: raw.content } };
  if (row.type === 'assistant') {
    const isApiErrorMessage = raw.isApiErrorMessage === true;
    return {
      ...row,
      isApiErrorMessage,
      apiFailure: isApiErrorMessage ? nativeFailure(row.message, raw.error) : undefined,
      endByte: raw.forkedFrom ? undefined : record.endByte,
    };
  }
  if (row.type !== 'user') return row;
  return {
    ...row,
    origin: raw.origin,
    isMeta: raw.isMeta,
    isVisibleInTranscriptOnly: raw.isVisibleInTranscriptOnly,
    isCompactSummary: raw.isCompactSummary === true,
    sourceToolUseID: raw.sourceToolUseID,
    toolUseResult: raw.toolUseResult,
  };
}

interface TurnRange extends ObservedTurn {
  start: number;
  end: number;
  summary: TurnSummary;
}

function turnRanges(messages: readonly Message[], summaries: ReadonlyMap<string, TurnSummary>) {
  const turns: TurnRange[] = [];
  const prefix = createHash('sha256');
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    // Some native transcripts have metadata before the first user turn.
    const id = first.turnId ?? `prefix:${first.id}`;
    const summary = summaries.get(id) ?? { id, status: 'unknown' as const };
    const hash = createHash('sha256').update(JSON.stringify(summary) + '\n');
    // A tool result can update an earlier turn. Hash after normalization, not raw row order.
    let end = start;
    do {
      hash.update(JSON.stringify(messages[end]) + '\n');
      end++;
    } while (end < messages.length && messages[end].turnId === first.turnId);
    const revision = hash.digest('base64url');
    turns.push({
      id,
      start,
      end,
      revision,
      summary: { ...summary, previousRevision: prefix.copy().digest('base64url') },
    });
    prefix.update(revision);
    start = end;
  }
  return turns;
}

/** Restore the native logical parent at compaction boundaries before the SDK selects its branch. */
async function readConversationRows(id: string, path: string) {
  // A native compaction boundary can reference an event that was never persisted.
  // Keep independently addressable history segments distinct rather than
  // inventing a parent that the native records cannot prove.
  let current: {
    entries: SessionStoreEntry[];
    byId: Map<string, TranscriptRecord>;
    boundary?: string;
  } = { entries: [], byId: new Map() };
  const segments = [current];
  for await (const record of transcriptEntries(path)) {
    const { entry } = record;
    let projected = entry;
    if (
      entry.type === 'system' &&
      entry.subtype === 'compact_boundary' &&
      entry.logicalParentUuid
    ) {
      if (typeof entry.logicalParentUuid !== 'string')
        throw new PierError('source_unavailable', '原生会话的压缩关联格式无效。', 502);
      if (current.byId.has(entry.logicalParentUuid)) {
        projected = { ...entry, parentUuid: entry.logicalParentUuid };
      } else {
        if (typeof entry.uuid !== 'string')
          throw new PierError('source_unavailable', '原生会话的压缩边界缺少标识。', 502);
        current = { entries: [], byId: new Map(), boundary: entry.uuid };
        segments.push(current);
      }
    }
    current.entries.push(projected);
    if (typeof entry.uuid === 'string') current.byId.set(entry.uuid, record);
  }
  const result: HistoryRow[] = [];
  for (const segment of segments) {
    const rows = await getSessionMessages(id, {
      includeSystemMessages: true,
      sessionStore: {
        async load(key) {
          if (key.sessionId !== id || key.subpath)
            throw new PierError('source_identity_mismatch', '会话读取身份不一致。', 502);
          return segment.entries;
        },
        async append() {
          throw new Error('This session projection is read-only');
        },
      },
    });
    if (segment.boundary) {
      const boundary = rows.find((row) => row.uuid === segment.boundary);
      if (!boundary) throw new PierError('source_unavailable', '无法确认原生会话的压缩边界。', 502);
      Object.assign(boundary, { history_gap: true });
    }
    for (const row of rows) result.push(nativeRow(row, segment.byId.get(row.uuid)));
  }
  if (segments.length > 1)
    diagnostics.publish({ stage: 'history-segments', count: segments.length });
  return result;
}

async function readSnapshot(id: string, file: TranscriptFile) {
  const start = performance.now();
  const rows = await readConversationRows(id, file.path);
  const projection = projectTurns(rows);
  const messages = convertMessages(rows, id, projection);
  const ranges = turnRanges(messages, projection.turns);
  const snapshot = {
    revision: file.revision,
    bytes: Number(file.size),
    messages,
    ranges,
    terminalEnds: projection.terminalEnds,
    lastReplyModel: lastModel(rows),
    openTurn: projection.openTurn,
    waiting: scanClaudeWaits(rows),
  };
  // An append during the SDK read can change the branch selected by the next read.
  const current = await fileAt(file.path);
  if (current?.revision === file.revision) snapshots.set(file.path, snapshot);
  diagnostics.publish({
    stage: 'snapshot',
    bytes: snapshot.bytes,
    turns: ranges.length,
    messages: messages.length,
    durationMs: Math.round(performance.now() - start),
  });
  return snapshot;
}

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;
// This is an optimization within the isolated profile, bounded by entry count and source bytes.
const snapshots = new LRUCache<string, Snapshot>({
  max: 16,
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (snapshot) => snapshot.bytes,
});
const reading = new Map<string, Promise<Snapshot>>();

function cachedSnapshot(file: TranscriptFile) {
  const value = snapshots.get(file.path);
  return value?.revision === file.revision ? value : undefined;
}

function snapshotFor(id: string, file: TranscriptFile) {
  const cached = cachedSnapshot(file);
  if (cached) return cached;
  const key = JSON.stringify([file.path, file.revision]);
  let pending = reading.get(key);
  if (!pending) {
    pending = readSnapshot(id, file).finally(() => reading.delete(key));
    reading.set(key, pending);
  }
  return pending;
}

export const readClaudeTerminals = (profile: string, id: string, baselineBytes: number) =>
  readOriginal(profile, id, async (_, original) => {
    const { ranges, terminalEnds } = await snapshotFor(id, original);
    return ranges.flatMap(({ id, summary: { status } }) => {
      const end = terminalEnds.get(id);
      if (end === undefined || end <= baselineBytes) return [];
      return status === 'completed' || status === 'failed' || status === 'interrupted'
        ? [{ id, status }]
        : [];
    });
  });

function windowMessages(snapshot: Snapshot, ranges: readonly TurnRange[]) {
  return ranges.flatMap(({ start, end, id }) =>
    snapshot.messages
      .slice(start, end)
      .map((message) => (message.turnId ? message : { ...message, turnId: id })),
  );
}

function historyPage(id: string, snapshot: Snapshot, count: number, before?: string) {
  const { ranges } = snapshot;
  const cursor = (turn: TurnRange) =>
    `${id}.${encodeURIComponent(turn.id)}.${turn.summary.previousRevision}`;
  const end =
    before === undefined ? ranges.length : ranges.findIndex((turn) => cursor(turn) === before);
  if (end < 0) throw new PierError('history_changed', '原生会话历史已变化，请刷新会话。', 409);
  const start = Math.max(0, end - count);
  const selected = ranges.slice(start, end);
  return {
    messages: windowMessages(snapshot, selected),
    turns: selected.map(({ summary }) => summary),
    history: start > 0 ? { before: cursor(ranges[start]) } : {},
  };
}

interface HistoryProjection extends Pick<
  Snapshot,
  'messages' | 'openTurn' | 'lastReplyModel' | 'waiting'
> {
  session: NativeSession;
  turns: TurnSummary[];
  history?: TranscriptPage['history'];
  observation?: HistoryObservation;
}

export const readClaudeHistory = (
  profile: string,
  id: string,
  selection?: number | HistoryObservationRequest,
) =>
  readOriginal(profile, id, async (path, original): Promise<HistoryProjection> => {
    const [session, snapshot] = await Promise.all([summary(id, path), snapshotFor(id, original)]);
    const { openTurn, lastReplyModel, waiting } = snapshot;
    const state = { session, openTurn, lastReplyModel, waiting };
    if (typeof selection === 'number') return { ...state, ...historyPage(id, snapshot, selection) };
    const turns = snapshot.ranges.map(({ summary }) => summary);
    if (!selection) return { ...state, turns, messages: snapshot.messages };
    const checkpoint = new Map(selection.checkpoint?.map(({ id, revision }) => [id, revision]));
    const dirty = new Set(selection.changedTurns);
    const selected = selection.rewritten
      ? snapshot.ranges
      : snapshot.ranges.filter(
          ({ id, revision }) => dirty.has(id) || checkpoint.get(id) !== revision,
        );
    const observation = {
      turns: snapshot.ranges.map(({ id, revision }) => ({ id, revision })),
      readTurns: selected.map(({ id }) => id),
    };
    return { ...state, turns, messages: windowMessages(snapshot, selected), observation };
  });

export async function readClaudeHistoryPage(profile: string, id: string, request: HistoryRequest) {
  if (!request.before.startsWith(id + '.'))
    throw new PierError('invalid_request', '历史游标不属于此会话。', 400);
  return readOriginal(profile, id, async (path, original): Promise<NativeHistoryPage> => {
    const [source, snapshot] = await Promise.all([summary(id, path), snapshotFor(id, original)]);
    return { source, ...historyPage(id, snapshot, request.turns, request.before) };
  });
}

export const readClaudeImage = (profile: string, id: string, key: string) =>
  readOriginal(profile, id, async (path) =>
    imageFromRows(await readConversationRows(id, path), id, key),
  );

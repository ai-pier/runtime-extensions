import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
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
  type HistoryObservation,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type ObservedTurn,
  type TranscriptPage,
} from '@ai-pier/core';
import { imageFromRows } from './images.ts';
import { convertMessages, latestOpenTurn, unfinishedTurns } from './timeline.ts';
import { object, string } from './tool-step.ts';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const planToolNames = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList']);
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

// The SDK catalog chooses the latest UUID copy; its UUID reader stops at the first project
// containing that filename. A physical location is not part of SDKSessionInfo. Check the local
// index by filename and leave metadata, conversation branches and content to the native SDK.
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
  const current = await originalFile(profile, id);
  if (
    current.path !== original.path ||
    current.dev !== original.dev ||
    current.ino !== original.ino
  )
    throw conflict();
  return result;
}
async function ambiguousSessions(profile: string, ids: Set<string>) {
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
  const duplicates = new Set<string>();
  for (const [id, paths] of candidates) {
    // Like the SDK's UUID reader, disregard an empty placeholder or a vanished file.
    if (paths.length > 1 && (await transcriptFiles(paths)).length > 1) duplicates.add(id);
  }
  return duplicates;
}

export function sessionSummary(info: SDKSessionInfo): NativeSession {
  return {
    nativeId: info.sessionId,
    title: info.customTitle || info.firstPrompt || '',
    cwd: info.cwd ?? '',
    updatedAt: new Date(info.lastModified).toISOString(),
  };
}

async function nativeStart(path: string, id: string) {
  // Inline images can put the first complete user record past the SDK's metadata window.
  const maxBytes = Math.ceil((replyImageLimits.totalBytes * 4) / 3) + 256 * 1024;
  const stream = createReadStream(path, { encoding: 'utf8', end: maxBytes - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let cwd: string | undefined;
  let title: string | undefined;
  try {
    for await (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row?.sessionId !== id || row.isSidechain === true) continue;
      if (!cwd && typeof row.cwd === 'string' && row.cwd) cwd = row.cwd;
      if (!title && row.type === 'user' && !row.isMeta && !row.isCompactSummary) {
        const content = object(row.message).content;
        const text =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content.map(object).find((block) => block.type === 'text')?.text
              : undefined;
        if (typeof text === 'string' && text.trim()) {
          title = Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 120).join('');
        } else if (
          Array.isArray(content) &&
          content.some((block) => object(block).type === 'image')
        ) {
          title = '图片会话';
        }
      }
      if (cwd && title) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { cwd, title };
}

async function completeSummary(
  info: SDKSessionInfo,
  readStart: () => ReturnType<typeof nativeStart>,
) {
  const session = sessionSummary(info);
  if (!session.cwd || !session.title) {
    const start = await readStart();
    if (!session.cwd && start.cwd) session.cwd = start.cwd;
    if (!session.title && start.title) session.title = start.title;
    diagnostics.publish({
      stage: 'native-start',
      reason: 'sdk-metadata-missing',
      cwdFound: !!start.cwd,
      titleFound: !!start.title,
    });
  }
  if (!session.title) session.title = '未命名会话';
  return session;
}

export async function listClaudeSessions(profile: string) {
  const listed = await listSessions();
  const ambiguous = await ambiguousSessions(profile, new Set(listed.map((info) => info.sessionId)));
  return {
    sessions: await Promise.all(
      listed
        .filter((info) => !ambiguous.has(info.sessionId))
        .map((info) =>
          completeSummary(info, () =>
            readOriginal(profile, info.sessionId, (path) => nativeStart(path, info.sessionId)),
          ),
        ),
    ),
    conflict: ambiguous.size ? conflict() : undefined,
  };
}

async function summary(id: string, path: string) {
  const info = await getSessionInfo(id);
  if (!info) throw missing();
  if (info.sessionId !== id)
    throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
  return completeSummary(info, () => nativeStart(path, id));
}

export const findClaudeSession = (profile: string, id: string) =>
  readOriginal(profile, id, (path) => summary(id, path));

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

// The SDK preserves synthetic assistant rows, but omits their native error marker.
// Read that metadata only for rows already selected by the SDK's branch projection.
async function nativeFailures(path: string, rows: readonly SessionMessage[]) {
  const candidates = new Set(
    rows
      .filter((row) => row.type === 'assistant' && object(row.message).model === '<synthetic>')
      .map((row) => row.uuid),
  );
  const failures = new Map<string, string>();
  if (!candidates.size) return failures;
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!candidates.delete(row?.uuid)) continue;
      if (row.type === 'assistant' && row.isApiErrorMessage === true) {
        const content = object(row.message).content;
        const text =
          Array.isArray(content) && content.length === 1 ? object(content[0]).text : undefined;
        failures.set(row.uuid, text === 'Request timed out' ? '本轮回复超时' : '本轮回复失败');
      }
      if (!candidates.size) break;
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return failures;
}

interface TurnRange extends ObservedTurn {
  start: number;
  end: number;
  previousRevision: string;
}

function turnRanges(messages: readonly Message[], unfinished: ReturnType<typeof unfinishedTurns>) {
  const turns: TurnRange[] = [];
  const prefix = createHash('sha256');
  const incomplete = new Set(unfinished.map(({ id }) => id));
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    // Some native transcripts have metadata before the first user turn.
    const id = first.turnId ?? `prefix:${first.id}`;
    const hash = createHash('sha256').update(JSON.stringify([id, incomplete.has(id)]) + '\n');
    // A tool result can update an earlier turn. Hash after normalization, not raw row order.
    let end = start;
    do {
      hash.update(JSON.stringify(messages[end]) + '\n');
      end++;
    } while (end < messages.length && messages[end].turnId === first.turnId);
    const revision = hash.digest('base64url');
    turns.push({ id, start, end, revision, previousRevision: prefix.copy().digest('base64url') });
    prefix.update(revision);
    start = end;
  }
  return turns;
}

/** Restore the native logical parent at compaction boundaries before the SDK selects its branch. */
async function readConversationRows(id: string, path: string) {
  const entries: SessionStoreEntry[] = [];
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let partial = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (partial) throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
      try {
        const value: unknown = JSON.parse(line);
        if (
          value &&
          typeof value === 'object' &&
          typeof (value as { type?: unknown }).type === 'string'
        )
          entries.push(value as SessionStoreEntry);
      } catch {
        // The owner can be appending the final line while the snapshot is read.
        partial = true;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  // A native compaction boundary can reference an event that was never persisted.
  // Keep independently addressable history segments distinct rather than
  // inventing a parent that the native records cannot prove.
  const segments: { entries: SessionStoreEntry[]; boundary?: string }[] = [{ entries: [] }];
  let known = new Set<string>();
  for (const entry of entries) {
    let projected = entry;
    if (
      entry.type === 'system' &&
      entry.subtype === 'compact_boundary' &&
      entry.logicalParentUuid
    ) {
      if (typeof entry.logicalParentUuid !== 'string')
        throw new PierError('source_unavailable', '原生会话的压缩关联格式无效。', 502);
      if (known.has(entry.logicalParentUuid)) {
        projected = { ...entry, parentUuid: entry.logicalParentUuid };
      } else {
        if (typeof entry.uuid !== 'string')
          throw new PierError('source_unavailable', '原生会话的压缩边界缺少标识。', 502);
        segments.push({ entries: [], boundary: entry.uuid });
        known = new Set<string>();
      }
    }
    segments[segments.length - 1].entries.push(projected);
    if (typeof entry.uuid === 'string') known.add(entry.uuid);
  }
  const planCallIds = new Set<string>();
  const rawPlanToolResults = new Map<string, unknown>();
  for (const entry of entries) {
    const raw = object(entry);
    const content = object(raw.message).content;
    if (!Array.isArray(content)) continue;
    if (entry.type === 'assistant') {
      for (const part of content) {
        const block = object(part);
        const name = string(block.name);
        const callId = string(block.id);
        if (block.type === 'tool_use' && name && callId && planToolNames.has(name)) {
          planCallIds.add(callId);
        }
      }
    } else if (
      entry.type === 'user' &&
      typeof entry.uuid === 'string' &&
      raw.toolUseResult !== undefined
    ) {
      const resultBlocks = content
        .map(object)
        .filter((block) => block.type === 'tool_result' && typeof block.tool_use_id === 'string');
      if (resultBlocks.length === 1 && planCallIds.has(String(resultBlocks[0].tool_use_id))) {
        rawPlanToolResults.set(entry.uuid, raw.toolUseResult);
      }
    }
  }
  const result: SessionMessage[] = [];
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
    if (rawPlanToolResults.size > 0) {
      for (const row of rows) {
        const toolUseResult = rawPlanToolResults.get(row.uuid);
        if (toolUseResult !== undefined) Object.assign(row, { toolUseResult });
      }
    }
    result.push(...rows);
  }
  if (segments.length > 1)
    diagnostics.publish({ stage: 'history-segments', count: segments.length });
  return result;
}

async function readSnapshot(id: string, file: TranscriptFile) {
  const start = performance.now();
  const rows = await readConversationRows(id, file.path);
  const messages = convertMessages(rows, id, await nativeFailures(file.path, rows));
  const unfinished = unfinishedTurns(rows);
  const ranges = turnRanges(messages, unfinished);
  const snapshot = {
    revision: file.revision,
    bytes: Number(file.size),
    messages,
    ranges,
    lastReplyModel: lastModel(rows),
    openTurn: latestOpenTurn(rows),
    unfinishedTurns: unfinished,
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
    `${id}.${encodeURIComponent(turn.id)}.${turn.previousRevision}`;
  const end =
    before === undefined ? ranges.length : ranges.findIndex((turn) => cursor(turn) === before);
  if (end < 0) throw new PierError('history_changed', '原生会话历史已变化，请刷新会话。', 409);
  const start = Math.max(0, end - count);
  const selected = ranges.slice(start, end);
  return {
    messages: windowMessages(snapshot, selected),
    pageTurns: selected.map(({ id, previousRevision }) => ({ id, previousRevision })),
    history: start > 0 ? { before: cursor(ranges[start]) } : {},
  };
}

interface HistoryProjection extends Pick<
  Snapshot,
  'messages' | 'openTurn' | 'unfinishedTurns' | 'lastReplyModel'
> {
  session: NativeSession;
  pageTurns?: Pick<TurnRange, 'id' | 'previousRevision'>[];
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
    const { openTurn, unfinishedTurns, lastReplyModel } = snapshot;
    const state = { session, openTurn, unfinishedTurns, lastReplyModel };
    if (typeof selection !== 'object') {
      const page = selection === undefined ? undefined : historyPage(id, snapshot, selection);
      return { ...state, messages: snapshot.messages, ...page };
    }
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
    return { ...state, messages: windowMessages(snapshot, selected), observation };
  });

export async function readClaudeHistoryPage(profile: string, id: string, request: HistoryRequest) {
  if (!request.before.startsWith(id + '.'))
    throw new PierError('invalid_request', '历史游标不属于此会话。', 400);
  return readOriginal(profile, id, async (path, original): Promise<NativeHistoryPage> => {
    const [source, snapshot] = await Promise.all([summary(id, path), snapshotFor(id, original)]);
    const { messages, pageTurns, history } = historyPage(
      id,
      snapshot,
      request.turns,
      request.before,
    );
    const incomplete = new Set(snapshot.unfinishedTurns.map(({ id }) => id));
    return {
      source,
      messages,
      history,
      turns: pageTurns.map((turn) => ({
        ...turn,
        status: incomplete.has(turn.id) ? 'incomplete' : 'unknown',
      })),
    };
  });
}

export const readClaudeImage = (profile: string, id: string, key: string) =>
  readOriginal(profile, id, async (path) =>
    imageFromRows(await readConversationRows(id, path), id, key),
  );

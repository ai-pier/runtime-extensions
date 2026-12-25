import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { fileContainsUtf8Token } from './json-lines.ts';
import { channel } from 'node:diagnostics_channel';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import { getSessionInfo, listSessions } from '@anthropic-ai/claude-agent-sdk';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  PierError,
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
import {
  archivedFileRevision,
  catalogCache,
  catalogCacheKey,
  catalogStats,
  completeSummary,
  customTitleFileRevision,
  fallbackSessionSummary,
  isAbsentError as absent,
  lookupCachedSummary,
  readSummarySidecarRevisions,
  scanProjectsSnapshot,
  sdkInfoMatchesFile,
  sdkProfileMatches,
  storeSummaryIfUnchanged,
} from './summary-cache.ts';
import { convertMessages } from './timeline.ts';
import { getClaudeParsedCacheStats, readConversationRows } from './transcript-cache.ts';
import { projectClaudeCachedProse, readClaudeProseTranscript } from './transcript-prose-reader.ts';
import { latestOpenTurn, projectTurns } from './turns.ts';
import { object, string } from './tool-step.ts';
import { readCatalogWaitItems, readWaitItems } from './wait-reader.ts';

export { getClaudeParsedCacheStats };
export interface ClaudeHistoryReadOptions {
  bypassCache?: boolean;
  proseOnly?: boolean;
}

export {
  clearClaudeSummaryCache,
  getClaudeCatalogCacheStats,
  getClaudeSummaryCacheStats,
} from './summary-cache.ts';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const diagnostics = channel('ai-pier.claude.history');
/**
 * Time one catalog read may spend waiting for transcript wait scans, not its total duration. Core
 * drops a source after 20 s and the profile reader restarts the worker after 30 s, so this leaves
 * room for reading summaries.
 */
const CATALOG_WAIT_BUDGET_MS = 3_000;
const missing = () => new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
const conflict = () =>
  new PierError(
    'source_identity_conflict',
    '原生来源中存在归属不唯一的会话记录，无法确认原会话。',
    409,
  );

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
      return {
        path,
        dev,
        ino,
        size,
        mtimeNs,
        ctimeNs,
        revision: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
      };
    }
  } catch (error) {
    if (!absent(error)) throw error;
  }
}
type TranscriptFile = NonNullable<Awaited<ReturnType<typeof fileAt>>>;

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
export interface ClaudeSessionFacts extends NativeSession {
  waitItems?: ActivityWaitItem[];
}

export async function listClaudeSessions(
  profile: string,
  { waitBudgetMs = CATALOG_WAIT_BUDGET_MS }: { waitBudgetMs?: number } = {},
) {
  // Scan project directories once per catalog snapshot using stat-only metadata.
  // When every transcript and sidecar stat matches the previous snapshot, skip the
  // SDK's full-directory head+tail file read while still evaluating live wait expiry.
  const canCacheCatalog = sdkProfileMatches(profile);
  const cacheKey = canCacheCatalog ? catalogCacheKey(profile) : '';
  const preSnapshot = await scanProjectsSnapshot(profile);
  const cachedCatalog = canCacheCatalog ? catalogCache.get(cacheKey) : undefined;

  let listed: readonly Awaited<ReturnType<typeof listSessions>>[number][];
  const hitCatalog = Boolean(cachedCatalog && cachedCatalog.digest === preSnapshot.digest);
  if (hitCatalog) {
    catalogStats.hits += 1;
    listed = cachedCatalog!.listed;
  } else {
    catalogStats.misses += 1;
    listed = await listSessions();
  }
  const snapshot = hitCatalog ? preSnapshot : await scanProjectsSnapshot(profile);

  const owners = new Map<string, TranscriptFile>();
  const sessions: ClaudeSessionFacts[] = [];
  let ambiguous = false;
  let deferredWaits = 0;
  const waitDeadline = performance.now() + waitBudgetMs;
  const batchSize = 16;
  for (let i = 0; i < listed.length; i += batchSize) {
    const batch = await Promise.all(
      listed.slice(i, i + batchSize).map(async (info) => {
        const files = snapshot.filesById.get(info.sessionId) ?? [];
        if (files.length > 1) {
          ambiguous = true;
          return;
        }
        if (!files.length) return;
        const owner = files[0];
        try {
          const customTitleRevision =
            snapshot.customTitleByPath.get(owner.path) ??
            (await customTitleFileRevision(owner.path, info.sessionId));
          const archivedRevision =
            snapshot.archivedByPath.get(owner.path) ??
            (await archivedFileRevision(owner.path, info.sessionId));
          const cachedSession = lookupCachedSummary(owner.path, {
            id: info.sessionId,
            revision: owner.revision,
            customTitleRevision,
            archivedRevision,
            updatedAt: new Date(info.lastModified).toISOString(),
            customTitle: info.customTitle,
          });
          const [session, waitItems] = await Promise.all([
            cachedSession ??
              completeSummary(info, owner.path)
                .then(async ({ session: computed, fromFile }) => {
                  // Only cache fields read directly from `owner.path` (not SDK `info.cwd`/title
                  // which lack an inode) while confirming the revision stayed intact.
                  if (fromFile && sdkInfoMatchesFile(info, owner)) {
                    await storeSummaryIfUnchanged({
                      path: owner.path,
                      id: info.sessionId,
                      revision: owner.revision,
                      currentRevision: (await fileAt(owner.path))?.revision,
                      customTitle: info.customTitle,
                      customTitleRevision,
                      archivedRevision,
                      session: computed,
                      skipIfSameRevision: true,
                    });
                  }
                  return computed;
                })
                .catch((error) => {
                  if (error instanceof PierError && error.code === 'source_unavailable') {
                    diagnostics.publish({
                      stage: 'session-scan',
                      code: error.code,
                      sessionId: info.sessionId,
                    });
                    return {
                      nativeId: info.sessionId,
                      title: info.customTitle || '未命名会话',
                      cwd: info.cwd || '',
                      updatedAt: new Date(info.lastModified).toISOString(),
                    };
                  }
                  throw error;
                }),
            readCatalogWaitItems(owner, waitDeadline)
              .then(({ items, deferred }) => {
                if (deferred) deferredWaits += 1;
                return items;
              })
              .catch((error) => {
                if (absent(error)) throw error;
                diagnostics.publish({
                  stage: 'wait-scan',
                  code:
                    error instanceof PierError
                      ? error.code
                      : error instanceof Error
                        ? error.name
                        : 'unknown',
                  sessionId: info.sessionId,
                });
                return [] as ActivityWaitItem[];
              }),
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
  if (deferredWaits)
    diagnostics.publish({ stage: 'wait-scan', code: 'deferred', sessions: deferredWaits });
  const after = await scanProjectsSnapshot(profile);
  const vanished = new Set<string>();
  for (const [id, owner] of owners) {
    const files = after.filesById.get(id) ?? [];
    if (!files.length) {
      vanished.add(id);
      continue;
    }
    if (files.length > 1) throw conflict();
    checkIdentity(owner, files[0]);
  }
  if (!hitCatalog && canCacheCatalog && after.digest === preSnapshot.digest) {
    catalogCache.set(cacheKey, { digest: after.digest, listed });
  }
  return {
    sessions: sessions.filter((session) => !vanished.has(session.nativeId)),
    conflict: ambiguous ? conflict() : undefined,
  };
}

async function summary(id: string, file: TranscriptFile): Promise<NativeSession> {
  const { customTitleRevision, archivedRevision } = await readSummarySidecarRevisions(
    file.path,
    id,
  );
  const cached = lookupCachedSummary(file.path, {
    id,
    revision: file.revision,
    customTitleRevision,
    archivedRevision,
  });
  if (cached) return cached;
  const info = await getSessionInfo(id);
  let session: NativeSession;
  let customTitle: string | undefined;
  if (!info) {
    const fallback = await fallbackSessionSummary(id, file);
    if (!fallback) throw missing();
    session = fallback.session;
    customTitle = fallback.customTitle;
  } else {
    if (info.sessionId !== id)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    session = (await completeSummary(info, file.path)).session;
    customTitle = info.customTitle;
  }
  if (!info || sdkInfoMatchesFile(info, file)) {
    await storeSummaryIfUnchanged({
      path: file.path,
      id,
      revision: file.revision,
      currentRevision: (await fileAt(file.path))?.revision,
      customTitle,
      customTitleRevision,
      archivedRevision,
      session,
    });
  }
  return session;
}

export const findClaudeSession = (profile: string, id: string, newInputId?: string) =>
  readOriginal(profile, id, async (path, original): Promise<ClaudeSessionFacts> => {
    // A fresh writer must not replay an input already recorded on the selected branch.
    // Fast-path: check an already-cached snapshot in O(1); when cold, prove absence via
    // exact raw byte scan (~70 ms on 150 MiB) and only parse the full transcript if found.
    if (newInputId) {
      const cached = cachedSnapshot(original);
      if (cached) {
        if (cached.ranges.some((range) => range.id === newInputId))
          throw new PierError('duplicate_request', '消息标识已使用。', 409);
      } else if (await fileContainsUtf8Token(path, newInputId)) {
        if ((await snapshotFor(id, original)).ranges.some((range) => range.id === newInputId))
          throw new PierError('duplicate_request', '消息标识已使用。', 409);
      }
    }
    const [session, waitItems] = await Promise.all([
      summary(id, original),
      readWaitItems(original),
    ]);
    return waitItems.length ? { ...session, waitItems } : session;
  });

export const readClaudeOpenTurn = (profile: string, id: string) =>
  readOriginal(profile, id, async (_, original) => {
    const current = cachedSnapshot(original);
    return current ? current.openTurn : latestOpenTurn(await readConversationRows(id, original));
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

function estimateSnapshotMemoryBytes(messages: readonly Message[], rangeCount: number): number {
  let bytes = 1024 + rangeCount * 256;
  for (const message of messages) {
    bytes += 256 + (message.text ? message.text.length * 2 : 0);
  }
  return bytes;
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

async function readSnapshot(id: string, file: TranscriptFile, bypassCache = false) {
  const start = performance.now();
  const rows = await readConversationRows(
    id,
    file,
    bypassCache ? { bypassCache: true } : undefined,
  );
  const projection = projectTurns(rows);
  const messages = convertMessages(rows, id, projection);
  const ranges = turnRanges(messages, projection.turns);
  const snapshot = {
    revision: file.revision,
    bytes: Number(file.size),
    cacheBytes: estimateSnapshotMemoryBytes(messages, ranges.length),
    messages,
    ranges,
    terminalEnds: projection.terminalEnds,
    lastReplyModel: lastModel(rows),
    openTurn: projection.openTurn,
  };
  if (!bypassCache) {
    // An append during the SDK read can change the branch selected by the next read.
    const current = await fileAt(file.path);
    if (
      current?.revision === file.revision &&
      snapshot.cacheBytes <= CLAUDE_SNAPSHOT_CACHE_MAX_BYTES
    ) {
      snapshots.set(file.path, snapshot);
    } else if (snapshot.cacheBytes > CLAUDE_SNAPSHOT_CACHE_MAX_BYTES) {
      snapshots.delete(file.path);
    }
  }
  diagnostics.publish({
    stage: 'snapshot',
    bytes: snapshot.bytes,
    turns: ranges.length,
    messages: messages.length,
    durationMs: Math.round(performance.now() - start),
  });
  return snapshot;
}

export const CLAUDE_SNAPSHOT_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const CLAUDE_SNAPSHOT_CACHE_TTL_MS = 5 * 60_000;

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;
// Size the cache by projected in-memory footprint with a strict broker-wide memory cap
// and idle TTL so large transcripts stay bounded without inflating steady-state RSS.
const snapshots = new LRUCache<string, Snapshot>({
  max: 12,
  maxSize: CLAUDE_SNAPSHOT_CACHE_MAX_BYTES,
  sizeCalculation: (snapshot) =>
    Math.max(4096, Math.min(snapshot.cacheBytes, CLAUDE_SNAPSHOT_CACHE_MAX_BYTES)),
  ttl: CLAUDE_SNAPSHOT_CACHE_TTL_MS,
  updateAgeOnGet: true,
});
const reading = new Map<string, Promise<Snapshot>>();

export function getClaudeSnapshotCacheStats(): { size: number; has: (path: string) => boolean } {
  return {
    size: snapshots.size,
    has: (path: string) => snapshots.peek(path) !== undefined,
  };
}

function cachedSnapshot(file: TranscriptFile, peekOnly = false) {
  const value = peekOnly ? snapshots.peek(file.path) : snapshots.get(file.path);
  return value?.revision === file.revision ? value : undefined;
}

function snapshotFor(id: string, file: TranscriptFile, bypassCache = false) {
  const cached = cachedSnapshot(file, bypassCache);
  if (cached) return cached;
  if (bypassCache) return readSnapshot(id, file, true);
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
    if (Number(original.size) <= baselineBytes) return [];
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

interface HistoryProjection extends Pick<Snapshot, 'messages' | 'openTurn' | 'lastReplyModel'> {
  session: NativeSession;
  waiting: ActivityWaitItem[];
  turns: TurnSummary[];
  history?: TranscriptPage['history'];
  observation?: HistoryObservation;
}

export const readClaudeHistory = (
  profile: string,
  id: string,
  selection?: number | HistoryObservationRequest,
  readOptions?: ClaudeHistoryReadOptions,
) =>
  readOriginal(profile, id, async (_, original): Promise<HistoryProjection> => {
    if (readOptions?.proseOnly && readOptions?.bypassCache && typeof selection !== 'object') {
      const hot = cachedSnapshot(original, true);
      const [session, prose, waiting] = await Promise.all([
        summary(id, original),
        hot
          ? Promise.resolve(projectClaudeCachedProse(hot.messages, selection))
          : readClaudeProseTranscript(original.path, id, { recentTurns: selection }),
        readWaitItems(original),
      ]);
      return {
        session,
        openTurn: hot?.openTurn,
        lastReplyModel: hot?.lastReplyModel,
        waiting,
        turns: [],
        messages: prose.messages,
        ...(prose.truncated && { history: { before: 'prose-truncated' } }),
      };
    }
    const [session, snapshot, waiting] = await Promise.all([
      summary(id, original),
      snapshotFor(id, original, readOptions?.bypassCache === true),
      readWaitItems(original),
    ]);
    const { openTurn, lastReplyModel } = snapshot;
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
  return readOriginal(profile, id, async (_, original): Promise<NativeHistoryPage> => {
    const [source, snapshot] = await Promise.all([
      summary(id, original),
      snapshotFor(id, original),
    ]);
    return { source, ...historyPage(id, snapshot, request.turns, request.before) };
  });
}

export const readClaudeImage = (profile: string, id: string, key: string) =>
  readOriginal(profile, id, async (_, original) =>
    imageFromRows(await readConversationRows(id, original), id, key),
  );

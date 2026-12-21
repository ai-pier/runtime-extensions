import { LRUCache } from 'lru-cache';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeTimestamp } from '@ai-pier/adapter-acp/core';
import type { ActivityWaitItem } from '@ai-pier/core';

/**
 * Pure reducer for Agy transcript wait bookkeeping.
 *
 * Facts are grounded in the real transcript format observed on disk:
 * - `invoke_subagent` tool call args carry `Role`/`TypeName`; the paired
 *   GENERIC result contains `Created the following subagent: { conversationId }`;
 *   a later SYSTEM_MESSAGE with `sender=<conversationId>` is its completion.
 * - A GENERIC RUNNING row announces
 *   `Tool is running as a background task with task id: <session-uuid>/task-<n>`;
 *   a SYSTEM_MESSAGE `sender=<.../task-n>` or `Task id "..." <terminal verb>`
 *   closes it. The same bare terminal sentence is also returned as a GENERIC
 *   DONE tool result (`Task "<.../task-n>" cancelled.`). The task id must carry
 *   the current session prefix so text read from other sessions or source
 *   files can never create a wait.
 * - `schedule` tool calls carry `DurationSeconds`/`Prompt` (one-shot, expires by
 *   duration or closes on prompt echo) or `CronExpression`/`MaxIterations`
 *   (recurring). The RUNNING receipt echoes the schedule prompt in its Task
 *   Description, which correlates the timer with its backing task so a kill or
 *   cancellation cascades to the schedule timer.
 * - `manage_task`/`manage_subagents` tool calls and the `CONTEXT_SUMMARY`
 *   snapshot provide authoritative cancellation/close receipts.
 */
export interface WaitTranscriptRow {
  step_index?: number;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

export interface ScanTranscriptOptions {
  /**
   * Native conversation id. When provided, background task ids must start with
   * `${sessionId}/`; ids copied from other transcripts are rejected.
   */
  sessionId?: string;
  onDeadline?: (deadline: number) => void;
}

/**
 * DB authority projection consumed by {@link reconcileWaitItems}. The summary
 * DB is the single source of truth for live subagents when `dbAvailable`.
 */
export interface ChildWaitAuthority {
  dbAvailable: boolean;
  active: ReadonlyArray<{
    id: string;
    role?: string;
    title?: string;
    updatedAt?: string;
  }>;
  inactiveIds: ReadonlySet<string>;
}

/**
 * A transcript-only subagent id absent from the DB is tolerated only while it
 * could plausibly be a freshly spawned row not yet flushed. Older unknown ids
 * are ghosts and must stay hidden.
 */
export const SUBAGENT_DB_GRACE_MS = 2 * 60_000;

interface OpenSubagent {
  id?: string;
  role?: string;
  typeName?: string;
  since?: string;
}

interface OpenTask {
  id: string;
  label?: string;
  since?: string;
}

interface OpenTimer {
  key: string;
  prompt: string;
  durationSeconds?: number;
  since?: string;
  sinceMs: number;
  backingTaskId?: string;
}

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_RE = new RegExp(`^${UUID_SOURCE}$`);

// Anchored at a line start (a preceding `Created At: ...` line is covered by
// the leading newline). The strict UUID/task-n shape rejects prose such as
// `<brain>/task-<n>` from source comments.
const TASK_START_RE = new RegExp(
  `(?:^|\\n)Tool is running as a background task with task id:\\s*(${UUID_SOURCE}/task-\\d+)(?=\\s|$)`,
  'g',
);
const SUBAGENT_CREATED_RE =
  /(?:^|\n)Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"/g;
const TASK_DESC_RE = /Task Description:\s*([^\r\n]+)/;
const SENDER_RE = /sender=([^\s,;)\]}]+)/g;
// Accepts both native terminal shapes:
//   `Task id "<id>" finished ...` (SYSTEM_MESSAGE envelope)
//   `Task "<id>" cancelled.`      (bare GENERIC DONE manage_task result)
const TASK_TERMINAL_RE =
  /Task(?:\s+id)?\s+["']?([0-9A-Za-z][0-9A-Za-z._\-/]*?)["']?\s+(?:was\s+)?(?:finished|canceled|cancelled|failed|killed)\b/gi;
// Prefix of the schedule prompt embedded in the RUNNING Task Description. Long
// enough to distinguish sibling schedules; the stored prompt is already
// clipped, and the prefix is unaffected by the clip suffix.
const SCHEDULE_PROMPT_MATCH_PREFIX = 48;
// A schedule call and its RUNNING receipt can be separated by sibling tool
// result rows in the same planner step (observed gap up to three ordinals).
const SCHEDULE_LINK_ORDINAL_WINDOW = 3;
const CONTEXT_FALSE_ID_RES = [
  /"(?:conversationId|conversation_id|subagentId|id)"\s*:\s*"([0-9a-fA-F-]{36})"[\s\S]{0,500}?"running"\s*:\s*false/g,
  /"running"\s*:\s*false[\s\S]{0,500}?"(?:conversationId|conversation_id|subagentId|id)"\s*:\s*"([0-9a-fA-F-]{36})"/g,
];
const TASK_LIST_EMPTY_RE = /no background tasks|you have 0 background tasks?/i;
const TASK_LIST_ID_RE = /["']?(?:taskId|task_id)["']?\s*[:=]\s*["']([^"'\s]+)["']/gi;

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clipLabel(value: string, max = 120): string | undefined {
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

function isoSince(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const normalized = normalizeTimestamp(raw);
  return normalized || undefined;
}

function argString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function argStringArray(args: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = args[key];
    if (Array.isArray(value)) {
      return value.filter(
        (entry): entry is string => typeof entry === 'string' && entry.length > 0,
      );
    }
    if (typeof value === 'string' && value.trim()) return [value];
  }
  return [];
}

/** Parse an `manage_task(action=list)` result snapshot. */
function parseTaskListSnapshot(content: string): { empty: boolean; ids: string[] } | undefined {
  if (TASK_LIST_EMPTY_RE.test(content)) return { empty: true, ids: [] };
  const ids = [...content.matchAll(TASK_LIST_ID_RE)].map((match) => match[1]);
  if (ids.length) return { empty: false, ids };
  return undefined;
}

/**
 * Reduce a transcript's rows to the waits still outstanding.
 * `nowMs` lets duration-based schedule waits expire for live activity; tests
 * can pass a fixed clock.
 */
export function scanTranscriptWaits(
  rows: readonly WaitTranscriptRow[],
  nowMs: number = Date.now(),
  options: ScanTranscriptOptions = {},
): ActivityWaitItem[] {
  const sessionId = options.sessionId;
  const pendingInvokes: OpenSubagent[] = [];
  const subagents = new Map<string, OpenSubagent>();
  const tasks = new Map<string, OpenTask>();
  const timers: OpenTimer[] = [];
  const closedTimers = new Set<string>();
  let scheduleSeq = 0;
  let taskListCallOrdinal: number | undefined;
  let lastScheduleOrdinal: number | undefined;
  let lastScheduleTimer: OpenTimer | undefined;

  const closeTask = (id: string | undefined): void => {
    if (!id) return;
    if (tasks.delete(id)) {
      for (const timer of timers) {
        if (timer.backingTaskId === id) closedTimers.add(timer.key);
      }
    }
  };

  rows.forEach((row, ordinal) => {
    const content = text(row.content);
    const since = isoSince(row.created_at);
    const sinceMs = row.created_at ? Date.parse(row.created_at) : Number.NaN;

    for (const call of row.tool_calls ?? []) {
      const name = text(call.name);
      const args = call.args ?? {};
      if (name === 'invoke_subagent') {
        pendingInvokes.push({
          role: clipLabel(text(args.Role)),
          typeName: clipLabel(text(args.TypeName)),
          since,
        });
      } else if (name === 'schedule') {
        const prompt = clipLabel(text(args.Prompt), 200) ?? 'Scheduled task';
        const duration = Number(args.DurationSeconds);
        const timer: OpenTimer = {
          key: `schedule:${row.step_index ?? 'na'}-${scheduleSeq++}`,
          prompt,
          durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : undefined,
          since,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : nowMs,
        };
        timers.push(timer);
        lastScheduleOrdinal = ordinal;
        lastScheduleTimer = timer;
      } else if (name === 'manage_task') {
        const action = argString(args, 'Action', 'action')?.toLowerCase();
        if (action === 'kill') {
          closeTask(argString(args, 'TaskId', 'TaskID', 'taskId', 'task_id'));
        } else if (action === 'list') {
          taskListCallOrdinal = ordinal;
        }
      } else if (name === 'manage_subagents') {
        const action = argString(args, 'Action', 'action')?.toLowerCase();
        if (action === 'kill_all' || action === 'killall') {
          subagents.clear();
        } else if (action === 'kill') {
          for (const id of argStringArray(
            args,
            'ConversationIds',
            'conversationIds',
            'ConversationId',
            'conversationId',
          )) {
            subagents.delete(id);
          }
        }
      }
    }

    // An `manage_task list` result is an authoritative snapshot, but only the
    // rows immediately following the call are trusted as its response.
    if (taskListCallOrdinal !== undefined) {
      const distance = ordinal - taskListCallOrdinal;
      if (distance > 0 && distance <= 3) {
        const snapshot = parseTaskListSnapshot(content);
        if (snapshot) {
          if (snapshot.empty) {
            tasks.clear();
          } else {
            const live = new Set(snapshot.ids);
            for (const id of [...tasks.keys()]) {
              if (!live.has(id)) closeTask(id);
            }
          }
          taskListCallOrdinal = undefined;
        }
      } else if (distance > 3) {
        taskListCallOrdinal = undefined;
      }
    }

    // Subagent creation is only accepted on a real GENERIC result paired with
    // a preceding invoke_subagent call; never from USER_INPUT/VIEW_FILE prose.
    if (row.type === 'GENERIC' && pendingInvokes.length > 0) {
      for (const match of content.matchAll(SUBAGENT_CREATED_RE)) {
        const id = match[1];
        const pending = pendingInvokes.shift();
        subagents.set(id, {
          id,
          role: pending?.role,
          typeName: pending?.typeName,
          since: pending?.since ?? since,
        });
      }
    }

    // Background task starts require the RUNNING GENERIC receipt and, when a
    // session is known, an id owned by that exact session.
    if (row.type === 'GENERIC' && row.status === 'RUNNING') {
      for (const match of content.matchAll(TASK_START_RE)) {
        const id = match[1];
        if (sessionId && !id.startsWith(sessionId + '/')) continue;
        const desc = TASK_DESC_RE.exec(content);
        const label = desc ? clipLabel(desc[1]) : undefined;
        tasks.set(id, { id, label, since });

        const unlinked = timers.filter(
          (timer) => !timer.backingTaskId && !closedTimers.has(timer.key),
        );
        let backing: OpenTimer | undefined;
        // Identity correlation first: the RUNNING receipt echoes the schedule
        // prompt in its Task Description (`Cron: <expr>, Prompt: <prompt>` or
        // `Timer: ...`). Pick the longest contained prefix so sibling schedules
        // with a shared opening cannot cross-link.
        const normalizedContent = content.toLowerCase().replace(/\s+/g, ' ');
        let bestNeedleLength = 0;
        for (const timer of unlinked) {
          const needle = timer.prompt
            .slice(0, SCHEDULE_PROMPT_MATCH_PREFIX)
            .toLowerCase()
            .replace(/\s+/g, ' ');
          if (needle.length < 8) continue;
          if (normalizedContent.includes(needle) && needle.length > bestNeedleLength) {
            backing = timer;
            bestNeedleLength = needle.length;
          }
        }
        if (!backing) {
          const scheduledReceipt =
            /\b(?:cron|timer)\b/i.test(label ?? '') || /\b(?:Cron|Timer):\s/.test(content);
          if (scheduledReceipt) {
            backing = unlinked[unlinked.length - 1];
          } else if (
            lastScheduleTimer &&
            !lastScheduleTimer.backingTaskId &&
            lastScheduleOrdinal !== undefined &&
            ordinal - lastScheduleOrdinal <= SCHEDULE_LINK_ORDINAL_WINDOW
          ) {
            backing = lastScheduleTimer;
          }
        }
        if (backing) backing.backingTaskId = id;
      }
    }

    if (row.type === 'SYSTEM_MESSAGE' || content.includes('<SYSTEM_MESSAGE>')) {
      // Batch notifications can carry several receipts in one row; match all.
      for (const match of content.matchAll(SENDER_RE)) {
        const sender = match[1];
        if (sender.includes('/task-')) closeTask(sender);
        else if (UUID_RE.test(sender)) subagents.delete(sender);
      }
      for (const match of content.matchAll(TASK_TERMINAL_RE)) {
        closeTask(match[1]);
      }

      // A scheduled prompt is echoed back when its timer fires; close matching
      // timers together with their backing background task.
      for (const timer of timers) {
        if (closedTimers.has(timer.key)) continue;
        const needle = timer.prompt.slice(0, 24);
        if (needle && content.includes(needle)) {
          closedTimers.add(timer.key);
          if (timer.backingTaskId) closeTask(timer.backingTaskId);
        }
      }
    }

    // The manage_task result is a plain GENERIC DONE row carrying
    // `Task "<id>" cancelled.` with no SYSTEM_MESSAGE envelope. Accept the same
    // strict terminal sentence here; closing an unknown id is a no-op and only
    // session-owned tasks are stored, so quoted prose cannot create a wait.
    if (row.type === 'GENERIC') {
      for (const match of content.matchAll(TASK_TERMINAL_RE)) {
        closeTask(match[1]);
      }
    }

    // Context summaries carry explicit per-subagent running flags.
    if (content.includes('CONTEXT_SUMMARY')) {
      for (const pattern of CONTEXT_FALSE_ID_RES) {
        for (const match of content.matchAll(pattern)) {
          subagents.delete(match[1]);
        }
      }
    }
  });

  // Expired/fired timers must remove their backing background task too.
  for (const timer of timers) {
    if (closedTimers.has(timer.key) || timer.durationSeconds === undefined) continue;
    const deadline = timer.sinceMs + timer.durationSeconds * 1000;
    if (nowMs >= deadline && timer.backingTaskId) tasks.delete(timer.backingTaskId);
  }

  const items: ActivityWaitItem[] = [];
  for (const sub of subagents.values()) {
    items.push({
      kind: 'subagent',
      id: sub.id,
      label: sub.role || sub.typeName || undefined,
      since: sub.since,
    });
  }
  for (const task of tasks.values()) {
    items.push({ kind: 'task', id: task.id, label: task.label, since: task.since });
  }
  for (const timer of timers) {
    if (closedTimers.has(timer.key)) continue;
    if (timer.durationSeconds !== undefined) {
      const deadline = timer.sinceMs + timer.durationSeconds * 1000;
      if (nowMs >= deadline) continue;
      options.onDeadline?.(deadline);
    }
    items.push({ kind: 'timer', id: timer.key, label: timer.prompt, since: timer.since });
  }
  return items;
}

/** Merge DB-derived child waits with transcript waits, de-duplicating by id. */
export function mergeWaitItems(...groups: Array<readonly ActivityWaitItem[]>): ActivityWaitItem[] {
  const byKey = new Map<string, ActivityWaitItem>();
  const order: string[] = [];
  for (const group of groups) {
    for (const item of group) {
      const key = item.id ? `${item.kind}:${item.id}` : `${item.kind}:${item.label ?? ''}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...item });
        order.push(key);
        continue;
      }
      const merged: ActivityWaitItem = { ...existing };
      if (!merged.label && item.label) merged.label = item.label;
      if (!merged.since && item.since) merged.since = item.since;
      // Same native identity observed from two sources is one actor; keep the
      // larger declared multiplicity rather than adding observations.
      merged.count = Math.max(merged.count ?? 1, item.count ?? 1);
      byKey.set(key, merged);
    }
  }
  return order.map((key) => byKey.get(key)!);
}

function withinSubagentGrace(since: string | undefined, nowMs: number): boolean {
  if (!since) return false;
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed <= SUBAGENT_DB_GRACE_MS;
}

/**
 * Apply the summary DB as the authority for subagent liveness. When the DB is
 * available, inactive ids are hard-blocked and unknown ids survive only inside
 * the spawn grace window. Transcript Role labels supplement active DB rows
 * (they take precedence over a title-only fallback); tasks/timers are
 * transcript-only and pass through untouched.
 */
export function reconcileWaitItems(
  authority: ChildWaitAuthority | undefined,
  transcript: readonly ActivityWaitItem[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  const byKey = new Map<string, ActivityWaitItem>();
  const order: string[] = [];
  const activeKeys = new Set<string>();
  const titleFallbackKeys = new Set<string>();

  const put = (item: ActivityWaitItem): string => {
    const key = item.id ? `${item.kind}:${item.id}` : `${item.kind}:${item.label ?? ''}`;
    if (!byKey.has(key)) {
      byKey.set(key, { ...item });
      order.push(key);
    }
    return key;
  };

  if (authority) {
    for (const child of authority.active) {
      const key = put({
        kind: 'subagent',
        id: child.id,
        label: child.role || child.title || undefined,
        since: child.updatedAt,
      });
      activeKeys.add(child.id);
      if (!child.role && child.title) titleFallbackKeys.add(key);
    }
  }

  for (const item of transcript) {
    if (item.kind === 'subagent' && item.id && authority?.dbAvailable) {
      if (authority.inactiveIds.has(item.id)) continue;
      if (!activeKeys.has(item.id) && !withinSubagentGrace(item.since, nowMs)) continue;
    }

    const key = put(item);
    const existing = byKey.get(key);
    if (existing && existing !== item) {
      // A transcript Role is more specific than a DB title fallback.
      if (
        item.kind === 'subagent' &&
        item.label &&
        titleFallbackKeys.has(key) &&
        !authority?.active.some((child) => child.id === item.id && child.role)
      ) {
        existing.label = item.label;
        titleFallbackKeys.delete(key);
      } else if (!existing.label && item.label) {
        existing.label = item.label;
      }
      if (!existing.since && item.since) existing.since = item.since;
      existing.count = Math.max(existing.count ?? 1, item.count ?? 1);
    }
  }

  return order.map((key) => byKey.get(key)!);
}

// Cache only the reduced receipts. Reconcile child liveness on every read, and
// invalidate at the first timer deadline even when no new row has been written.
const receipts = new LRUCache<
  string,
  {
    revision: string;
    scannedAt: number;
    expiresAt: number;
    items: ActivityWaitItem[];
  }
>({ max: 64, maxSize: 4096, sizeCalculation: ({ items }) => items.length + 1 });

export async function readTranscriptWaitItems(
  profile: string,
  nativeId: string,
  nowMs: number = Date.now(),
): Promise<ActivityWaitItem[]> {
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let raw: string;
  let revision: string;
  try {
    const info = await stat(filePath, { bigint: true });
    revision = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const cached = receipts.get(filePath);
    if (cached?.revision === revision && cached.scannedAt <= nowMs && nowMs < cached.expiresAt) {
      return cached.items;
    }
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
  const rows: WaitTranscriptRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed as WaitTranscriptRow);
    } catch {
      // A partially flushed final line is ignored; the next read picks it up.
    }
  }
  let expiresAt = Infinity;
  const items = scanTranscriptWaits(rows, nowMs, {
    sessionId: nativeId,
    onDeadline(deadline) {
      expiresAt = Math.min(expiresAt, deadline);
    },
  });
  receipts.set(filePath, { revision, scannedAt: nowMs, expiresAt, items });
  return items;
}

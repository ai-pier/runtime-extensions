import { normalizeTimestamp } from '@ai-pier/adapter-acp/core';
import type { ActivityWaitItem } from '@ai-pier/core';
import {
  estimateWaitScannerStateBytes,
  extractTaskStepNumber,
  hasOpenTaskStepNeedleInBuffer,
  isStillRunningSenderSegment,
  isTerminalTranscriptStepStatus,
  type OpenSubagent,
  type OpenTask,
  type OpenTimer,
  type PendingRawHint,
  type PendingTaskStart,
  type WaitScannerState,
} from './wait-scanner-state.ts';
import {
  TASK_HINT_ORDINAL_WINDOW,
  applyTaskLabelSnapshots,
  argString,
  clipLabel,
  extractToolCallTaskHint,
  parseContextSummaryTasks,
  parseTaskListDetails,
  resolveRunningTaskLabel,
  type PendingTaskHint,
} from './wait-task-label.ts';

/**
 * Pure incremental reducer for Agy transcript wait bookkeeping:
 * - `invoke_subagent` + paired GENERIC creation receipt -> closed by SYSTEM_MESSAGE `sender=<id>` or CONTEXT_SUMMARY `running: false`.
 * - GENERIC RUNNING `Tool is running as a background task with task id: <session>/task-<n>` -> closed by SYSTEM_MESSAGE, GENERIC terminal sentence, or `manage_task`.
 * - `schedule` calls correlate with their backing task and expire on deadline or prompt echo.
 */
export interface WaitTranscriptRow {
  step_index?: number;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

export interface WaitScannerOptions {
  /** Native conversation id; when set, background task ids must start with `${sessionId}/`. */
  sessionId?: string;
}

export interface ScanTranscriptOptions extends WaitScannerOptions {
  onDeadline?: (deadline: number) => void;
}

export interface WaitScanResult {
  items: ActivityWaitItem[];
  /** Earliest pending timer deadline (ms since epoch), or `Infinity` when none. */
  expiresAt: number;
  /** Optional map of active timer item `id` -> linked backing background task ID. */
  timerBackingTaskIds?: ReadonlyMap<string, string>;
}

/**
 * Stateful incremental reducer for Agy transcript wait tracking.
 * `ingest`/`skipRow` are clock-independent; `finalize(nowMs)` is pure (non-mutating).
 */
export interface WaitScanner {
  ingest(row: WaitTranscriptRow): void;
  skipRow(): void;
  expectsTaskListResult(): boolean;
  hasPendingInvokes(): boolean;
  hasPendingHints(): boolean;
  hasOpenTasks(): boolean;
  hasOpenTaskStepNeedle(buf: Buffer): boolean;
  hasOpenSubagents(): boolean;
  hasOpenTimers(): boolean;
  clone(): WaitScanner;
  estimateBytes(): number;
  finalize(nowMs?: number, onDeadline?: (deadline: number) => void): WaitScanResult;
}

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_RE = new RegExp(`^${UUID_SOURCE}$`);
const TASK_START_RE = new RegExp(
  `(?:^|\\n)Tool is running as a background task with task id:\\s*(${UUID_SOURCE}/task-\\d+)(?=\\s|$)`,
  'g',
);
const SUBAGENT_CREATED_RE =
  /(?:^|\n)Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"/g;
const SENDER_RE = /sender=([^\s,;)\]}]+)/g;
const BULK_STOP_NOTICE_RE =
  /^\[Notice\]\s+All your subagents and background tasks have been stopped\b/i;
const BULK_STOP_PHRASE_RE = /^All your subagents and background tasks have been stopped\b/i;
const OUTER_MESSAGE_HEADER_RE = /^\[Message\]\s+([^\r\n]*?)\bcontent=([\s\S]*)$/i;
const HEADER_SENDER_RE = /(?:^|\s)sender=([^\s,;)\]}]+)/i;
const TASK_TERMINAL_RE =
  /Task(?:\s+id)?\s+["']?([0-9A-Za-z][0-9A-Za-z._\-/]*?)["']?\s+(?:was\s+)?(?:finished|completed|canceled|cancelled|failed|killed)\b/gi;
const SCHEDULE_PROMPT_MATCH_PREFIX = 48;
const SCHEDULE_LINK_ORDINAL_WINDOW = 3;
const TASK_LIST_ORDINAL_WINDOW = 3;
const HINT_PRUNE_THRESHOLD = 32;
const CONTEXT_FALSE_ID_RES = [
  /"(?:conversationId|conversation_id|subagentId|id)"\s*:\s*"([0-9a-fA-F-]{36})"[\s\S]{0,500}?"running"\s*:\s*false/g,
  /"running"\s*:\s*false[\s\S]{0,500}?"(?:conversationId|conversation_id|subagentId|id)"\s*:\s*"([0-9a-fA-F-]{36})"/g,
];

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const isoSince = (raw: string | undefined): string | undefined =>
  raw ? normalizeTimestamp(raw) || undefined : undefined;

function isBulkStopSystemMessage(content: string): boolean {
  let body = content.trimStart();
  if (body.startsWith('<SYSTEM_MESSAGE>')) {
    body = body.slice('<SYSTEM_MESSAGE>'.length).trimStart();
  }
  const messageMatch = OUTER_MESSAGE_HEADER_RE.exec(body);
  if (messageMatch) {
    const senderMatch = HEADER_SENDER_RE.exec(messageMatch[1]);
    if (!senderMatch || senderMatch[1].toLowerCase() !== 'system') return false;
    const messageBody = messageMatch[2].trimStart();
    return BULK_STOP_NOTICE_RE.test(messageBody) || BULK_STOP_PHRASE_RE.test(messageBody);
  }
  return BULK_STOP_NOTICE_RE.test(body);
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

function pruneDeadTaskStarts(state: WaitScannerState): void {
  const starts = state.pendingTaskStarts;
  if (starts.length === 0) return;

  const kept: PendingTaskStart[] = [];
  let nextRelevantOrdinal = state.ordinal;
  for (let i = starts.length - 1; i >= 0; i--) {
    const entry = starts[i];
    if (
      state.tasks.has(entry.taskId) ||
      nextRelevantOrdinal - entry.ordinal <= TASK_HINT_ORDINAL_WINDOW
    ) {
      kept.push(entry);
      nextRelevantOrdinal = entry.ordinal;
    }
  }
  if (kept.length !== starts.length) {
    kept.reverse();
    state.pendingTaskStarts = kept;
  }
  const remaining = state.pendingTaskStarts;
  const minHintOrdinal =
    remaining.length > 0
      ? remaining[0].ordinal - TASK_HINT_ORDINAL_WINDOW
      : state.ordinal - TASK_HINT_ORDINAL_WINDOW;
  if (state.pendingRawHints.length > HINT_PRUNE_THRESHOLD) {
    state.pendingRawHints = state.pendingRawHints.filter((e) => e.ordinal >= minHintOrdinal);
  }
}

/**
 * Materialize deferred task labels in exact chronological start order so
 * sibling tasks consume hints identically to eager resolution.
 */
function resolvePendingTaskLabels(state: WaitScannerState): void {
  pruneDeadTaskStarts(state);
  if (state.pendingTaskStarts.length === 0) return;
  let rawCursor = 0;
  const rawHints = state.pendingRawHints;
  for (const start of state.pendingTaskStarts) {
    while (rawCursor < rawHints.length && rawHints[rawCursor].ordinal <= start.ordinal) {
      const entry = rawHints[rawCursor++];
      if (start.ordinal - entry.ordinal > TASK_HINT_ORDINAL_WINDOW) continue;
      if (!entry.extracted) {
        entry.extracted = true;
        const hint = extractToolCallTaskHint(entry.call);
        if (hint) state.pendingTaskHints.push({ ...hint, ordinal: entry.ordinal, used: false });
      }
    }
    const resolved = resolveRunningTaskLabel(state.pendingTaskHints, start.ordinal, start.content);
    const open = state.tasks.get(start.taskId);
    if (open) {
      open.label = resolved.label;
      open.hasSummary = resolved.hasSummary;
    }
  }
  if (rawCursor > 0) rawHints.splice(0, rawCursor);
  state.pendingTaskStarts.length = 0;
}

function linkScheduleBackingTask(
  state: WaitScannerState,
  taskId: string,
  ordinal: number,
  content: string,
): void {
  if (state.openTimers.size === 0) return;
  const unlinked: OpenTimer[] = [];
  for (const timer of state.openTimers.values()) {
    if (!timer.backingTaskId) unlinked.push(timer);
  }
  if (unlinked.length === 0) return;

  let backing: OpenTimer | undefined;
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
    resolvePendingTaskLabels(state);
    const label = state.tasks.get(taskId)?.label;
    const scheduledReceipt =
      /\b(?:cron|timer)\b/i.test(label ?? '') || /\b(?:Cron|Timer):\s/.test(content);
    if (scheduledReceipt) {
      backing = unlinked[unlinked.length - 1];
    } else if (
      state.lastScheduleTimer &&
      !state.lastScheduleTimer.backingTaskId &&
      state.lastScheduleOrdinal !== undefined &&
      ordinal - state.lastScheduleOrdinal <= SCHEDULE_LINK_ORDINAL_WINDOW
    ) {
      backing = state.lastScheduleTimer;
    }
  }
  if (backing) backing.backingTaskId = taskId;
}

function buildWaitScanner(state: WaitScannerState): WaitScanner {
  const closeTimer = (key: string): void => {
    state.openTimers.delete(key);
    if (state.lastScheduleTimer?.key === key) state.lastScheduleTimer = undefined;
  };

  const closeTask = (id: string | undefined): void => {
    if (!id) return;
    if (state.tasks.delete(id)) {
      for (const timer of state.openTimers.values()) {
        if (timer.backingTaskId === id) closeTimer(timer.key);
      }
    }
  };

  const ingest = (row: WaitTranscriptRow): void => {
    const ordinal = state.ordinal++;
    const content = text(row.content);
    let sinceComputed = false;
    let cachedSince: string | undefined;
    const getSince = (): string | undefined => {
      if (!sinceComputed) {
        sinceComputed = true;
        cachedSince = isoSince(row.created_at);
      }
      return cachedSince;
    };

    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    for (const call of calls) {
      const name = text(call.name);
      const args = call.args ?? {};
      if (name === 'run_command' || name === 'run_workflow' || name === 'schedule') {
        state.pendingRawHints.push({ call, ordinal, extracted: false });
        if (state.pendingRawHints.length > HINT_PRUNE_THRESHOLD) pruneDeadTaskStarts(state);
      }
      if (name === 'invoke_subagent') {
        state.pendingInvokes.push({
          role: clipLabel(text(args.Role)),
          typeName: clipLabel(text(args.TypeName)),
          since: getSince(),
        });
      } else if (name === 'schedule') {
        const prompt = clipLabel(text(args.Prompt), 200) ?? 'Scheduled task';
        const rawDuration = args.DurationSeconds;
        const duration =
          typeof rawDuration === 'number'
            ? rawDuration
            : typeof rawDuration === 'string' && rawDuration.trim()
              ? Number(rawDuration)
              : Number.NaN;
        const parsedMs = row.created_at ? Date.parse(row.created_at) : Number.NaN;
        const timer: OpenTimer = {
          key: `schedule:${row.step_index ?? 'na'}-${state.scheduleSeq++}`,
          prompt,
          durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : undefined,
          since: getSince(),
          sinceMs: Number.isFinite(parsedMs) ? parsedMs : undefined,
        };
        state.openTimers.set(timer.key, timer);
        state.lastScheduleOrdinal = ordinal;
        state.lastScheduleTimer = timer;
      } else if (name === 'manage_task') {
        const action = argString(args, 'Action', 'action')?.toLowerCase();
        if (action === 'kill') {
          closeTask(argString(args, 'TaskId', 'TaskID', 'taskId', 'task_id'));
        } else if (action === 'list') {
          state.taskListCallOrdinal = ordinal;
        }
      } else if (name === 'manage_subagents') {
        const action = argString(args, 'Action', 'action')?.toLowerCase();
        if (action === 'kill_all' || action === 'killall') {
          state.subagents.clear();
        } else if (action === 'kill') {
          for (const id of argStringArray(
            args,
            'ConversationIds',
            'conversationIds',
            'ConversationId',
            'conversationId',
          )) {
            state.subagents.delete(id);
          }
        }
      }
    }

    if (state.taskListCallOrdinal !== undefined) {
      const distance = ordinal - state.taskListCallOrdinal;
      if (distance > 0 && distance <= TASK_LIST_ORDINAL_WINDOW) {
        const snapshot = parseTaskListDetails(content);
        if (snapshot) {
          if (snapshot.empty) {
            state.tasks.clear();
          } else {
            const live = new Set(snapshot.ids);
            for (const id of [...state.tasks.keys()]) {
              if (!live.has(id)) closeTask(id);
            }
            if (state.tasks.size > 0 && snapshot.entries.length > 0) {
              resolvePendingTaskLabels(state);
              applyTaskLabelSnapshots(state.tasks, snapshot.entries);
            }
          }
          state.taskListCallOrdinal = undefined;
        }
      } else if (distance > TASK_LIST_ORDINAL_WINDOW) {
        state.taskListCallOrdinal = undefined;
      }
    }

    if (row.type === 'GENERIC' && state.pendingInvokes.length > 0) {
      for (const match of content.matchAll(SUBAGENT_CREATED_RE)) {
        const id = match[1];
        const pending = state.pendingInvokes.shift();
        state.subagents.set(id, {
          id,
          role: pending?.role,
          typeName: pending?.typeName,
          since: pending?.since ?? getSince(),
        });
      }
    }

    if (row.type === 'GENERIC' && row.status === 'RUNNING') {
      for (const match of content.matchAll(TASK_START_RE)) {
        const id = match[1];
        if (state.sessionId && !id.startsWith(state.sessionId + '/')) continue;
        state.tasks.set(id, { id, since: getSince() });
        state.pendingTaskStarts.push({ taskId: id, ordinal, content });
        linkScheduleBackingTask(state, id, ordinal, content);
      }
    }

    if (row.type === 'SYSTEM_MESSAGE' && isBulkStopSystemMessage(content)) {
      state.tasks.clear();
      state.subagents.clear();
      state.openTimers.clear();
      state.pendingInvokes.length = 0;
      state.pendingTaskStarts.length = 0;
      state.pendingRawHints.length = 0;
      state.pendingTaskHints.length = 0;
      state.taskListCallOrdinal = undefined;
      state.lastScheduleTimer = undefined;
      state.lastScheduleOrdinal = undefined;
    } else if (
      (state.tasks.size > 0 || state.subagents.size > 0 || state.openTimers.size > 0) &&
      (row.type === 'SYSTEM_MESSAGE' ||
        (row.type === 'USER_INPUT' && content.includes('<SYSTEM_MESSAGE>')))
    ) {
      if (state.tasks.size > 0 || state.subagents.size > 0) {
        for (const match of content.matchAll(SENDER_RE)) {
          const sender = match[1];
          if (sender.includes('/task-')) {
            if (!isStillRunningSenderSegment(content, match.index ?? 0, TASK_TERMINAL_RE)) {
              closeTask(sender);
            }
          } else if (UUID_RE.test(sender)) {
            state.subagents.delete(sender);
          }
        }
      }
      if (state.tasks.size > 0 && content.includes('task-')) {
        for (const match of content.matchAll(TASK_TERMINAL_RE)) closeTask(match[1]);
      }
      if (state.openTimers.size > 0) {
        for (const timer of [...state.openTimers.values()]) {
          const needle = timer.prompt.slice(0, 24);
          if (needle && content.includes(needle)) {
            closeTimer(timer.key);
            if (timer.backingTaskId) closeTask(timer.backingTaskId);
          }
        }
      }
    }

    if (row.type === 'GENERIC' && state.tasks.size > 0 && content.includes('task-')) {
      for (const match of content.matchAll(TASK_TERMINAL_RE)) closeTask(match[1]);
    }
    if (
      state.tasks.size > 0 &&
      typeof row.step_index === 'number' &&
      isTerminalTranscriptStepStatus(row.status)
    ) {
      for (const id of [...state.tasks.keys()]) {
        if (extractTaskStepNumber(id) === row.step_index) closeTask(id);
      }
    }

    const isContextSummary = content.includes('CONTEXT_SUMMARY');
    if (isContextSummary && state.subagents.size > 0) {
      for (const pattern of CONTEXT_FALSE_ID_RES) {
        for (const match of content.matchAll(pattern)) state.subagents.delete(match[1]);
      }
    }
    if (state.tasks.size > 0 && (isContextSummary || row.type === 'CHECKPOINT')) {
      const summaryTasks = parseContextSummaryTasks(content);
      if (summaryTasks.length > 0) {
        resolvePendingTaskLabels(state);
        applyTaskLabelSnapshots(state.tasks, summaryTasks);
      }
    }
  };

  const skipRow = (): void => {
    const ordinal = state.ordinal++;
    if (
      state.taskListCallOrdinal !== undefined &&
      ordinal - state.taskListCallOrdinal > TASK_LIST_ORDINAL_WINDOW
    ) {
      state.taskListCallOrdinal = undefined;
    }
  };

  const expectsTaskListResult = (): boolean =>
    state.taskListCallOrdinal !== undefined &&
    state.ordinal - state.taskListCallOrdinal <= TASK_LIST_ORDINAL_WINDOW;

  const clone = (): WaitScanner => {
    resolvePendingTaskLabels(state);
    const timerMap = new Map<OpenTimer, OpenTimer>();
    const clonedTimers = new Map<string, OpenTimer>();
    for (const [key, timer] of state.openTimers) {
      const copy: OpenTimer = { ...timer };
      timerMap.set(timer, copy);
      clonedTimers.set(key, copy);
    }
    const clonedHints: PendingTaskHint[] = [];
    for (const hint of state.pendingTaskHints) {
      if (!hint.used && state.ordinal - hint.ordinal <= TASK_HINT_ORDINAL_WINDOW) {
        clonedHints.push({ ...hint, matchFingerprints: [...hint.matchFingerprints] });
      }
    }
    const clonedRawHints: PendingRawHint[] = [];
    for (const entry of state.pendingRawHints) {
      if (!entry.extracted && state.ordinal - entry.ordinal <= TASK_HINT_ORDINAL_WINDOW) {
        clonedRawHints.push({ call: entry.call, ordinal: entry.ordinal, extracted: false });
      }
    }
    return buildWaitScanner({
      sessionId: state.sessionId,
      ordinal: state.ordinal,
      pendingInvokes: state.pendingInvokes.map((entry) => ({ ...entry })),
      pendingRawHints: clonedRawHints,
      pendingTaskHints: clonedHints,
      pendingTaskStarts: [],
      subagents: new Map([...state.subagents].map(([key, value]) => [key, { ...value }])),
      tasks: new Map([...state.tasks].map(([key, value]) => [key, { ...value }])),
      openTimers: clonedTimers,
      scheduleSeq: state.scheduleSeq,
      taskListCallOrdinal: state.taskListCallOrdinal,
      lastScheduleOrdinal: state.lastScheduleOrdinal,
      lastScheduleTimer: state.lastScheduleTimer
        ? timerMap.get(state.lastScheduleTimer)
        : undefined,
    });
  };

  const finalize = (
    nowMs: number = Date.now(),
    onDeadline?: (deadline: number) => void,
  ): WaitScanResult => {
    if (state.tasks.size > 0) resolvePendingTaskLabels(state);
    else pruneDeadTaskStarts(state);

    const expiredTaskIds = new Set<string>();
    for (const timer of state.openTimers.values()) {
      if (timer.durationSeconds === undefined) continue;
      const deadline = (timer.sinceMs ?? nowMs) + timer.durationSeconds * 1000;
      if (nowMs >= deadline && timer.backingTaskId) expiredTaskIds.add(timer.backingTaskId);
    }

    const items: ActivityWaitItem[] = [];
    for (const sub of state.subagents.values()) {
      items.push({
        kind: 'subagent',
        id: sub.id,
        label: sub.role || sub.typeName || undefined,
        since: sub.since,
      });
    }
    for (const task of state.tasks.values()) {
      if (expiredTaskIds.has(task.id)) continue;
      items.push({ kind: 'task', id: task.id, label: task.label, since: task.since });
    }
    let expiresAt = Infinity;
    let timerBackingTaskIds: Map<string, string> | undefined;
    for (const timer of state.openTimers.values()) {
      if (timer.durationSeconds !== undefined) {
        const deadline = (timer.sinceMs ?? nowMs) + timer.durationSeconds * 1000;
        if (nowMs >= deadline) continue;
        expiresAt = Math.min(expiresAt, deadline);
        onDeadline?.(deadline);
      }
      if (timer.backingTaskId) {
        timerBackingTaskIds ??= new Map();
        timerBackingTaskIds.set(timer.key, timer.backingTaskId);
      }
      items.push({ kind: 'timer', id: timer.key, label: timer.prompt, since: timer.since });
    }
    return {
      items,
      expiresAt,
      ...(timerBackingTaskIds && { timerBackingTaskIds }),
    };
  };

  return {
    ingest,
    skipRow,
    expectsTaskListResult,
    hasPendingInvokes: () => state.pendingInvokes.length > 0,
    hasPendingHints: () => state.pendingRawHints.length > 0 || state.pendingTaskHints.length > 0,
    hasOpenTasks: () => state.tasks.size > 0,
    hasOpenTaskStepNeedle: (buf: Buffer) => hasOpenTaskStepNeedleInBuffer(state.tasks, buf),
    hasOpenSubagents: () => state.subagents.size > 0,
    hasOpenTimers: () => state.openTimers.size > 0,
    clone,
    estimateBytes: () => estimateWaitScannerStateBytes(state),
    finalize,
  };
}

export function createWaitScanner(options: WaitScannerOptions = {}): WaitScanner {
  return buildWaitScanner({
    sessionId: options.sessionId,
    ordinal: 0,
    pendingInvokes: [],
    pendingRawHints: [],
    pendingTaskHints: [],
    pendingTaskStarts: [],
    subagents: new Map(),
    tasks: new Map(),
    openTimers: new Map(),
    scheduleSeq: 0,
  });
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
  const scanner = createWaitScanner(options);
  for (const row of rows) scanner.ingest(row);
  return scanner.finalize(nowMs, options.onDeadline).items;
}

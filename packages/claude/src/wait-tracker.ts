import { Parser } from 'htmlparser2';
import type { ActivityWaitItem, ActivityWaitKind } from '@ai-pier/core';

/**
 * Pure projection of Claude Code background execution into the cross-runtime
 * wait contract.
 *
 * Evidence hierarchy follows SDK 0.3.334:
 * - `background_tasks_changed` is a REPLACE-level set and is authoritative for
 *   the live membership at its position.
 * - `task_started` / `task_progress` / `task_updated` / `task_notification` are
 *   edge bookends with stable `task_id`.
 * - Assistant `Agent`/`Task` and background `Bash` tool calls provide labels and
 *   tool-use identity for older transcripts.
 * - Saved `<task-notification>` XML is the durable completion envelope.
 *
 * Ambient/housekeeping tasks and live-update watchers such as Monitor are not
 * activity and are excluded.
 */
export interface ClaudeWaitRow {
  type?: unknown;
  subtype?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  task_id?: unknown;
  tool_use_id?: unknown;
  status?: unknown;
  description?: unknown;
  subagent_type?: unknown;
  task_type?: unknown;
  is_backgrounded?: unknown;
  ambient?: unknown;
  skip_transcript?: unknown;
  tasks?: unknown;
  patch?: unknown;
  message?: unknown;
  content?: unknown;
  origin?: unknown;
}

interface WaitState {
  key: string;
  id?: string;
  kind: ActivityWaitKind;
  label?: string;
  since?: string;
  background: boolean;
  expiresAt?: number;
}

interface ToolCallFact {
  key: string;
  background: boolean;
  kind: ActivityWaitKind;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'stopped', 'killed']);
const ACTIVE_STATUSES = new Set(['pending', 'running', 'paused']);

/**
 * Margin after a background Bash call's declared `timeout` before the projected
 * wait is treated as converged. The native runtime stops the command at the
 * deadline and flushes a terminal receipt around then; the margin absorbs that
 * kill→flush window for live tail scans. A transcript that already contains a
 * terminal receipt is removed during reduction regardless of this deadline.
 */
const BASH_TIMEOUT_GRACE_MS = 60_000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function booleanField(value: unknown): boolean {
  return value === true;
}

function clip(value: string | undefined, max = 120): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

function isoSince(value: unknown): string | undefined {
  const raw = stringField(value);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function kindForTaskType(taskType: string | undefined): ActivityWaitKind {
  return taskType === 'local_agent' ? 'subagent' : 'task';
}

function normalizeToolName(value: unknown): string {
  return (
    stringField(value)
      ?.toLowerCase()
      .replace(/[-_\s]+/g, '') ?? ''
  );
}

function textBlocks(message: unknown): string[] {
  if (typeof message === 'string') return [message];
  const content = record(message).content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    const r = record(block);
    if (r.type === 'text' && typeof r.text === 'string') texts.push(r.text);
  }
  return texts;
}

function toolBlocks(message: unknown): Array<Record<string, unknown>> {
  const content = record(message).content;
  if (!Array.isArray(content)) return [];
  return content
    .map((block) => record(block))
    .filter((block) => block.type === 'tool_use' || block.type === 'tool_result');
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const r = record(block);
      return typeof r.text === 'string' ? r.text : '';
    })
    .join('\n');
}

interface NotificationEnvelope {
  taskId?: string;
  toolUseId?: string;
  status?: string;
}

/** Read only direct task-notification fields; nested result fields are ignored. */
export function parseTaskNotification(text: string): NotificationEnvelope[] {
  const results: NotificationEnvelope[] = [];
  let depth = 0;
  let rootDepth = -1;
  let field: 'task-id' | 'tool-use-id' | 'status' | undefined;
  let current: NotificationEnvelope | undefined;
  let buffer = '';
  const parser = new Parser(
    {
      onopentag(name) {
        depth += 1;
        if (depth === 1 && name === 'task-notification') {
          rootDepth = 1;
          current = {};
        } else if (depth === 2 && rootDepth === 1) {
          if (name === 'task-id' || name === 'tool-use-id' || name === 'status') {
            field = name;
            buffer = '';
          }
        }
      },
      ontext(value) {
        if (field) buffer += value;
      },
      onclosetag(name) {
        if (depth === 2 && field && current) {
          const value = buffer.trim();
          if (field === 'task-id' && value) current.taskId = value;
          if (field === 'tool-use-id' && value) current.toolUseId = value;
          if (field === 'status' && value) current.status = value.toLowerCase();
          field = undefined;
          buffer = '';
        }
        depth -= 1;
        if (depth === 0 && rootDepth === 1 && current) {
          if (current.taskId || current.toolUseId) results.push(current);
          current = undefined;
          rootDepth = -1;
        }
        if (name === 'task-notification' && depth === 0) rootDepth = -1;
      },
    },
    { xmlMode: true },
  );
  parser.end(text);
  return results;
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return record(value);
  } catch {
    return undefined;
  }
}

/**
 * Reduce ordered Claude transcript rows to outstanding waits. `nowMs` is
 * injectable for duration-based wakeups and tests.
 */
export function scanClaudeWaits(
  rows: readonly ClaudeWaitRow[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  const tasks = new Map<string, WaitState>();
  const timers = new Map<string, WaitState>();
  const byToolUse = new Map<string, string>();
  const toolCalls = new Map<string, ToolCallFact>();
  const cronByToolUse = new Map<string, string>();

  const rememberTool = (toolUseId: string, fact: ToolCallFact) => {
    toolCalls.set(toolUseId, fact);
    byToolUse.set(toolUseId, fact.key);
  };

  const removeByTaskId = (taskId: string) => {
    const key = `task:${taskId}`;
    const state = tasks.get(key);
    if (state?.id) tasks.delete(`task:${state.id}`);
    tasks.delete(key);
    for (const [toolUseId, mapped] of byToolUse) {
      if (mapped === key) byToolUse.delete(toolUseId);
    }
  };

  const removeByToolUse = (toolUseId: string) => {
    const key = byToolUse.get(toolUseId);
    if (key) {
      tasks.delete(key);
      timers.delete(key);
    }
    byToolUse.delete(toolUseId);
    toolCalls.delete(toolUseId);
  };

  const upsertTask = (init: {
    id: string;
    toolUseId?: string;
    kind: ActivityWaitKind;
    label?: string;
    since?: string;
    background: boolean;
    ambient?: boolean;
  }) => {
    if (init.ambient) return;
    const key = `task:${init.id}`;
    const existing = tasks.get(key);
    const state: WaitState = {
      key,
      id: init.id,
      kind: init.kind,
      background: init.background,
      since: existing?.since ?? init.since,
      label: existing?.label ?? init.label,
    };
    tasks.set(key, state);
    if (init.toolUseId) {
      byToolUse.set(init.toolUseId, key);
      toolCalls.set(init.toolUseId, { key, background: init.background, kind: init.kind });
    }
  };

  const replaceLevelTasks = (value: unknown, since?: string) => {
    if (!Array.isArray(value)) return;
    tasks.clear();
    for (const toolUseId of [...byToolUse.keys()]) byToolUse.delete(toolUseId);
    for (const entry of value) {
      const r = record(entry);
      const id = stringField(r.task_id);
      if (!id || booleanField(r.ambient)) continue;
      const taskType = stringField(r.task_type);
      upsertTask({
        id,
        kind: kindForTaskType(taskType),
        label: clip(stringField(r.description) ?? stringField(r.subagent_type)),
        since,
        background: true,
      });
    }
  };

  const addCron = (toolUseId: string, input: Record<string, unknown>, since?: string) => {
    const prompt = clip(stringField(input.prompt), 200) ?? 'Scheduled task';
    const key = `timer:tool:${toolUseId}`;
    timers.set(key, {
      key,
      id: toolUseId,
      kind: 'timer',
      label: prompt,
      since,
      background: true,
    });
    cronByToolUse.set(toolUseId, key);
  };

  for (const row of rows) {
    const since = isoSince(row.timestamp);
    const subtype = stringField(row.subtype);

    if (row.type === 'system' && subtype === 'background_tasks_changed') {
      replaceLevelTasks(row.tasks, since);
    }

    if (row.type === 'system' && subtype === 'task_started') {
      const id = stringField(row.task_id);
      if (id) {
        const taskType = stringField(row.task_type);
        const ambient = booleanField(row.ambient) || booleanField(row.skip_transcript);
        upsertTask({
          id,
          toolUseId: stringField(row.tool_use_id),
          kind: kindForTaskType(taskType),
          label: clip(stringField(row.description) ?? stringField(row.subagent_type)),
          since,
          background: row.is_backgrounded !== false,
          ambient,
        });
      }
    }

    if (row.type === 'system' && subtype === 'task_progress') {
      const id = stringField(row.task_id);
      if (id && !booleanField(row.ambient)) {
        const existing = tasks.get(`task:${id}`);
        if (!existing) {
          upsertTask({
            id,
            toolUseId: stringField(row.tool_use_id),
            kind: kindForTaskType(stringField(row.task_type)),
            label: clip(stringField(row.description) ?? stringField(row.subagent_type)),
            since,
            background: true,
          });
        } else if (!existing.label && stringField(row.description)) {
          existing.label = clip(stringField(row.description));
        }
      }
    }

    if (row.type === 'system' && subtype === 'task_updated') {
      const id = stringField(row.task_id);
      const patch = record(row.patch);
      const status = stringField(patch.status)?.toLowerCase();
      if (id && status && TERMINAL_STATUSES.has(status)) removeByTaskId(id);
      if (id && status === 'running') {
        const state = tasks.get(`task:${id}`);
        if (state && ACTIVE_STATUSES.has(status)) state.background = true;
      }
    }

    if (row.type === 'system' && subtype === 'task_notification') {
      const id = stringField(row.task_id);
      if (id) removeByTaskId(id);
      const toolUseId = stringField(row.tool_use_id);
      if (toolUseId) removeByToolUse(toolUseId);
    }

    const blocks = toolBlocks(row.message);
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        const toolUseId = stringField(block.id);
        const name = normalizeToolName(block.name);
        const input = record(block.input);
        if (!toolUseId) continue;

        if (name === 'monitor') continue;
        if (name === 'croncreate') {
          addCron(toolUseId, input, since);
          continue;
        }
        if (name === 'crondelete') {
          const id = stringField(input.id);
          if (id) {
            timers.delete(`timer:${id}`);
            timers.delete(`timer:tool:${id}`);
          }
          continue;
        }
        if (name === 'schedulewakeup') {
          const delay = Number(input.delaySeconds);
          const key = `timer:${toolUseId}`;
          const sinceMs = since ? Date.parse(since) : NaN;
          timers.set(key, {
            key,
            id: toolUseId,
            kind: 'timer',
            label: clip(stringField(input.reason) ?? stringField(input.prompt)) ?? '定时唤醒',
            since,
            background: true,
            ...(Number.isFinite(delay) && delay > 0 && Number.isFinite(sinceMs)
              ? { expiresAt: sinceMs + delay * 1000 }
              : {}),
          });
          continue;
        }

        if (name === 'agent' || name === 'task') {
          const background = input.run_in_background !== false;
          const key = `task:tool:${toolUseId}`;
          tasks.set(key, {
            key,
            id: toolUseId,
            kind: 'subagent',
            label: clip(
              stringField(input.description) ??
                stringField(input.name) ??
                stringField(input.subagent_type),
            ),
            since,
            background,
          });
          rememberTool(toolUseId, { key, background, kind: 'subagent' });
          continue;
        }

        if (name === 'bash' && booleanField(input.run_in_background)) {
          const key = `task:tool:${toolUseId}`;
          // A background Bash `timeout` is a hard native wall-clock bound
          // ("limits how long the command may run in the background before it
          // is stopped"). An orphan left without a terminal receipt (e.g. host
          // reboot) therefore converges at this producer-owned deadline. When
          // the model omitted `timeout` there is no explicit bound, so the task
          // stays open and is only closed by a receipt/authoritative set; this
          // never ages out genuinely long-lived or persistent commands.
          const timeoutMs = Number(input.timeout);
          const sinceMs = since ? Date.parse(since) : Number.NaN;
          const expiresAt =
            Number.isFinite(timeoutMs) && timeoutMs > 0 && Number.isFinite(sinceMs)
              ? sinceMs + timeoutMs + BASH_TIMEOUT_GRACE_MS
              : undefined;
          tasks.set(key, {
            key,
            id: toolUseId,
            kind: 'task',
            label: clip(stringField(input.description) ?? stringField(input.command)),
            since,
            background: true,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          });
          rememberTool(toolUseId, { key, background: true, kind: 'task' });
        }
      }

      if (block.type === 'tool_result') {
        const toolUseId = stringField(block.tool_use_id);
        if (!toolUseId) continue;
        const text = resultText(block.content);
        const cronKey = cronByToolUse.get(toolUseId);
        if (cronKey) {
          const output = parseJsonRecord(text);
          const cronId = stringField(output?.id);
          if (cronId) {
            const state = timers.get(cronKey);
            if (state) {
              state.id = cronId;
              timers.set(`timer:${cronId}`, state);
              timers.delete(cronKey);
            }
          }
        }
        const fact = toolCalls.get(toolUseId);
        if (fact && !fact.background) removeByToolUse(toolUseId);
      }
    }

    for (const text of textBlocks(row.message)) {
      for (const notice of parseTaskNotification(text)) {
        const terminal = !notice.status || TERMINAL_STATUSES.has(notice.status);
        if (!terminal) continue;
        if (notice.taskId) removeByTaskId(notice.taskId);
        if (notice.toolUseId) removeByToolUse(notice.toolUseId);
      }
    }
  }

  const items: ActivityWaitItem[] = [];
  const nowMsValue = nowMs;
  for (const state of tasks.values()) {
    if (!state.id && !state.label) continue;
    if (state.expiresAt !== undefined && nowMsValue >= state.expiresAt) continue;
    items.push({
      kind: state.kind,
      ...(state.id && { id: state.id }),
      ...(state.label && { label: state.label }),
      ...(state.since && { since: state.since }),
    });
  }
  for (const state of timers.values()) {
    if (state.expiresAt !== undefined && nowMsValue >= state.expiresAt) continue;
    items.push({
      kind: 'timer',
      ...(state.id && { id: state.id }),
      ...(state.label && { label: state.label }),
      ...(state.since && { since: state.since }),
    });
  }
  return items;
}

/** Scan a tail fragment whose final line may be partially flushed. */
export function scanClaudeWaitTail(raw: string, nowMs: number = Date.now()): ActivityWaitItem[] {
  const complete = raw.slice(0, raw.lastIndexOf('\n') + 1);
  const rows: ClaudeWaitRow[] = [];
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed as ClaudeWaitRow);
    } catch {
      // Ignore a partially written final record.
    }
  }
  return scanClaudeWaits(rows, nowMs);
}

import { readFile } from 'node:fs/promises';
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
 *   `Tool is running as a background task with task id: <brain>/task-<n>`;
 *   a SYSTEM_MESSAGE `sender=<.../task-n>` (or `Task id "..." finished`) closes it.
 * - `schedule` tool calls carry `DurationSeconds`/`Prompt`; they expire by
 *   duration or close when the scheduled prompt is echoed back.
 */
export interface WaitTranscriptRow {
  step_index?: number;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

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
}

const SUBAGENT_ID_RE =
  /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"/;
const TASK_ID_RE = /Tool is running as a background task with task id:\s*(\S+)/;
const TASK_DESC_RE = /Task Description:\s*([^\r\n]+)/;
const SENDER_RE = /sender=([^\s]+)/;
const TASK_FINISHED_RE = /Task id\s+"?([^"\s]+?)"?\s+finished/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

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

/**
 * Reduce a transcript's rows to the waits still outstanding.
 * `nowMs` lets duration-based schedule waits expire for live activity; tests
 * can pass a fixed clock.
 */
export function scanTranscriptWaits(
  rows: readonly WaitTranscriptRow[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  const pendingInvokes: OpenSubagent[] = [];
  const subagents = new Map<string, OpenSubagent>();
  const tasks = new Map<string, OpenTask>();
  const timers: OpenTimer[] = [];
  const closedTimers = new Set<string>();

  for (const row of rows) {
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
        const key = `schedule:${row.step_index ?? timers.length}`;
        timers.push({
          key,
          prompt,
          durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : undefined,
          since,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : nowMs,
        });
      }
    }

    const created = SUBAGENT_ID_RE.exec(content);
    if (created) {
      const id = created[1];
      const pending = pendingInvokes.shift();
      subagents.set(id, {
        id,
        role: pending?.role,
        typeName: pending?.typeName,
        since: pending?.since ?? since,
      });
    }

    const background = TASK_ID_RE.exec(content);
    if (background) {
      const id = background[1];
      const desc = TASK_DESC_RE.exec(content);
      tasks.set(id, { id, label: desc ? clipLabel(desc[1]) : undefined, since });
    }

    if (row.type === 'SYSTEM_MESSAGE' || content.includes('<SYSTEM_MESSAGE>')) {
      const sender = SENDER_RE.exec(content)?.[1];
      const finishedTask = TASK_FINISHED_RE.exec(content)?.[1];
      const taskId = finishedTask ?? (sender && sender.includes('/task-') ? sender : undefined);
      if (taskId) tasks.delete(taskId);

      if (sender && !sender.includes('/task-') && UUID_RE.test(sender)) {
        if (subagents.has(sender)) subagents.delete(sender);
      }

      // A scheduled prompt is echoed back when its timer fires; close matching timers.
      for (const timer of timers) {
        if (closedTimers.has(timer.key)) continue;
        const needle = timer.prompt.slice(0, 24);
        if (needle && content.includes(needle)) closedTimers.add(timer.key);
      }
    }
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
  try {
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
  return scanTranscriptWaits(rows, nowMs);
}

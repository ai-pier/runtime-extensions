import type { ActivityWaitItem, ActivityWaitKind } from '@ai-pier/core';
import { parseTaskNotification } from './task-notification-xml.ts';
import { object } from './tool-step.ts';
import {
  activeClaudeWaitItems,
  addBoundedSet,
  booleanField,
  CLAUDE_WAIT_OPEN_MAP_MAX,
  CLAUDE_WAIT_PENDING_MAP_MAX,
  CLAUDE_WAIT_TERMINATED_RUNS_MAX,
  clip,
  cloneRecordMap,
  cloneWaitMap,
  estimateClaudeWaitScannerBytes,
  isoSince,
  kindForTaskType,
  mergeRunIds,
  normalizeToolName,
  parseJsonRecord,
  resultText,
  runKey,
  setBoundedMap,
  stringField,
  textBlocks,
  toolBlocks,
  toWaitEntry,
  type ClaudeWaitEntry,
  type ClaudeWaitRow,
  type ClaudeWaitScannerState,
  type ToolCallFact,
  type WaitState,
} from './wait-fields.ts';

export { activeClaudeWaitItems, parseTaskNotification, type ClaudeWaitEntry, type ClaudeWaitRow };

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

function finitePositiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export interface ClaudeWaitScanner {
  ingest(row: ClaudeWaitRow): void;
  clone(): ClaudeWaitScanner;
  entries(): ClaudeWaitEntry[];
  hasPendingToolResults(): boolean;
  hasOpenWaits(): boolean;
  estimateBytes(): number;
}

function buildClaudeWaitScanner(state: ClaudeWaitScannerState): ClaudeWaitScanner {
  const { tasks, timers, byToolUse, toolCalls, cronByToolUse, stopTargets, terminatedRuns } = state;

  const rememberTool = (toolUseId: string, fact: ToolCallFact) => {
    setBoundedMap(toolCalls, toolUseId, fact, CLAUDE_WAIT_OPEN_MAP_MAX);
    setBoundedMap(byToolUse, toolUseId, fact.key, CLAUDE_WAIT_OPEN_MAP_MAX);
  };

  const rekeyToolTask = (toolUseId: string, nativeId: string) => {
    const oldKey = byToolUse.get(toolUseId);
    const newKey = `task:${nativeId}`;
    const existing = oldKey ? tasks.get(oldKey) : undefined;
    if (!existing) return;
    if (oldKey && oldKey !== newKey) tasks.delete(oldKey);
    const merged = tasks.get(newKey);
    const activeRunIds = mergeRunIds(existing.activeRunIds, merged?.activeRunIds);
    tasks.set(newKey, {
      ...existing,
      key: newKey,
      id: nativeId,
      ...(activeRunIds ? { activeRunIds } : {}),
      since: merged?.since ?? existing.since,
      label: existing.label ?? merged?.label,
      ...(merged?.expiresAt !== undefined
        ? { expiresAt: merged.expiresAt }
        : existing.expiresAt !== undefined
          ? { expiresAt: existing.expiresAt }
          : {}),
    });
    byToolUse.set(toolUseId, newKey);
    const fact = toolCalls.get(toolUseId);
    if (fact) fact.key = newKey;
  };

  const removeByTaskId = (taskId: string) => {
    const key = `task:${taskId}`;
    const existing = tasks.get(key);
    if (existing?.id) tasks.delete(`task:${existing.id}`);
    tasks.delete(key);
    for (const [toolUseId, mapped] of byToolUse) {
      if (mapped === key) {
        byToolUse.delete(toolUseId);
        toolCalls.delete(toolUseId);
      }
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

  const terminateTask = (id?: string, toolUseId?: string, runId?: string) => {
    const currentById = id ? tasks.get(`task:${id}`) : undefined;
    const mappedKey = toolUseId ? byToolUse.get(toolUseId) : undefined;
    const currentByTool = mappedKey ? tasks.get(mappedKey) : undefined;
    const current = currentById ?? currentByTool;
    const effectiveId = id ?? current?.id;
    if (runId) {
      if (effectiveId) {
        addBoundedSet(terminatedRuns, runKey(effectiveId, runId), CLAUDE_WAIT_TERMINATED_RUNS_MAX);
      }
      if (current?.activeRunIds && current.activeRunIds.size > 0) {
        current.activeRunIds.delete(runId);
        if (current.activeRunIds.size > 0) return;
      }
    } else if (effectiveId && current?.activeRunIds) {
      for (const activeRunId of current.activeRunIds) {
        addBoundedSet(
          terminatedRuns,
          runKey(effectiveId, activeRunId),
          CLAUDE_WAIT_TERMINATED_RUNS_MAX,
        );
      }
    }
    if (id) removeByTaskId(id);
    if (toolUseId) removeByToolUse(toolUseId);
  };

  const upsertTask = (init: {
    id: string;
    toolUseId?: string;
    runId?: string;
    kind: ActivityWaitKind;
    label?: string;
    since?: string;
    background: boolean;
    ambient?: boolean;
  }) => {
    if (init.ambient) return;
    if (init.runId && terminatedRuns.has(runKey(init.id, init.runId))) return;
    if (init.toolUseId && byToolUse.has(init.toolUseId)) {
      rekeyToolTask(init.toolUseId, init.id);
    }
    const key = `task:${init.id}`;
    const existing = tasks.get(key);
    const activeRunIds = mergeRunIds(existing?.activeRunIds, undefined, init.runId);
    const next: WaitState = {
      key,
      id: init.id,
      ...(activeRunIds ? { activeRunIds } : {}),
      kind: init.kind,
      background: init.background,
      since: existing?.since ?? init.since,
      label: existing?.label ?? init.label,
      ...(existing?.expiresAt !== undefined ? { expiresAt: existing.expiresAt } : {}),
    };
    setBoundedMap(tasks, key, next, CLAUDE_WAIT_OPEN_MAP_MAX);
    if (init.toolUseId) {
      rememberTool(init.toolUseId, { key, background: init.background, kind: init.kind });
    }
  };

  const replaceLevelTasks = (value: unknown, since?: string) => {
    if (!Array.isArray(value)) return;
    tasks.clear();
    byToolUse.clear();
    for (const entry of value) {
      const r = object(entry);
      const id = stringField(r.task_id);
      if (!id || booleanField(r.ambient)) continue;
      const runId = stringField(r.run_id);
      if (runId) terminatedRuns.delete(runKey(id, runId));
      upsertTask({
        id,
        runId,
        kind: kindForTaskType(stringField(r.task_type)),
        label: clip(stringField(r.description) ?? stringField(r.subagent_type)),
        since,
        background: true,
      });
    }
  };

  const addCron = (toolUseId: string, input: Record<string, unknown>, since?: string) => {
    const prompt = clip(stringField(input.prompt), 200) ?? 'Scheduled task';
    const key = `timer:tool:${toolUseId}`;
    setBoundedMap(
      timers,
      key,
      {
        key,
        id: toolUseId,
        kind: 'timer',
        label: prompt,
        since,
        background: true,
      },
      CLAUDE_WAIT_OPEN_MAP_MAX,
    );
    setBoundedMap(cronByToolUse, toolUseId, key, CLAUDE_WAIT_PENDING_MAP_MAX);
  };

  const ingest = (row: ClaudeWaitRow): void => {
    // Match SDK main-conversation filtering: exclude sidechain and team subagent rows.
    if (Boolean(row.isSidechain) || Boolean(row.teamName)) return;
    const since = isoSince(row.timestamp);
    const subtype = stringField(row.subtype);

    if (row.type === 'system' && subtype === 'background_tasks_changed') {
      replaceLevelTasks(row.tasks, since);
    }

    if (row.type === 'system' && subtype === 'task_started') {
      const id = stringField(row.task_id);
      if (id) {
        const ambient = booleanField(row.ambient) || booleanField(row.skip_transcript);
        upsertTask({
          id,
          toolUseId: stringField(row.tool_use_id),
          runId: stringField(row.run_id),
          kind: kindForTaskType(stringField(row.task_type)),
          label: clip(stringField(row.description) ?? stringField(row.subagent_type)),
          since,
          background: row.is_backgrounded !== false,
          ambient,
        });
      }
    }

    if (row.type === 'system' && subtype === 'task_progress') {
      const id = stringField(row.task_id);
      const runId = stringField(row.run_id);
      if (id && !booleanField(row.ambient) && !(runId && terminatedRuns.has(runKey(id, runId)))) {
        const existing = tasks.get(`task:${id}`);
        if (!existing) {
          upsertTask({
            id,
            toolUseId: stringField(row.tool_use_id),
            runId,
            kind: kindForTaskType(stringField(row.task_type)),
            label: clip(stringField(row.description) ?? stringField(row.subagent_type)),
            since,
            background: true,
          });
        } else {
          // Only attach a progress run_id when the task had no run_id yet; never add a stale
          // out-of-order run_id to a task already tracking distinct active runs.
          if (runId && (!existing.activeRunIds || existing.activeRunIds.size === 0)) {
            existing.activeRunIds = new Set([runId]);
          }
          if (!existing.label && stringField(row.description)) {
            existing.label = clip(stringField(row.description));
          }
        }
      }
    }

    if (row.type === 'system' && subtype === 'task_updated') {
      const id = stringField(row.task_id);
      const runId = stringField(row.run_id);
      const patch = object(row.patch);
      const status = stringField(patch.status)?.toLowerCase();
      const current = id ? tasks.get(`task:${id}`) : undefined;
      if (id && status && TERMINAL_STATUSES.has(status)) {
        terminateTask(id, undefined, runId);
      } else if (
        id &&
        status === 'running' &&
        current &&
        ACTIVE_STATUSES.has(status) &&
        !(runId && terminatedRuns.has(runKey(id, runId)))
      ) {
        current.background = true;
        if (runId) {
          current.activeRunIds ??= new Set();
          current.activeRunIds.add(runId);
        }
      }
    }

    if (row.type === 'system' && subtype === 'task_notification') {
      terminateTask(
        stringField(row.task_id),
        stringField(row.tool_use_id),
        stringField(row.run_id),
      );
    }

    const blocks = toolBlocks(row.message);
    const toolResultCount = blocks.reduce(
      (count, block) => count + (block.type === 'tool_result' ? 1 : 0),
      0,
    );
    const rowToolMeta = toolResultCount === 1 ? object(row.toolUseResult) : {};
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        const toolUseId = stringField(block.id);
        const name = normalizeToolName(block.name);
        const input = object(block.input);
        if (!toolUseId || name === 'monitor') continue;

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
          const delay = finitePositiveNumber(input.delaySeconds);
          const key = `timer:${toolUseId}`;
          const sinceMs = since ? Date.parse(since) : NaN;
          setBoundedMap(
            timers,
            key,
            {
              key,
              id: toolUseId,
              kind: 'timer',
              label: clip(stringField(input.reason) ?? stringField(input.prompt)) ?? '定时唤醒',
              since,
              background: true,
              ...(delay !== undefined && Number.isFinite(sinceMs)
                ? { expiresAt: sinceMs + delay * 1000 }
                : {}),
            },
            CLAUDE_WAIT_OPEN_MAP_MAX,
          );
          continue;
        }
        if (name === 'taskstop' || name === 'killshell') {
          const targetId = stringField(input.task_id) ?? stringField(input.shell_id);
          if (targetId) {
            setBoundedMap(stopTargets, toolUseId, targetId, CLAUDE_WAIT_PENDING_MAP_MAX);
          }
          continue;
        }
        if (name === 'agent' || name === 'task') {
          const background = booleanField(input.run_in_background);
          const key = `task:tool:${toolUseId}`;
          setBoundedMap(
            tasks,
            key,
            {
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
            },
            CLAUDE_WAIT_OPEN_MAP_MAX,
          );
          rememberTool(toolUseId, { key, background, kind: 'subagent' });
          continue;
        }
        if (name === 'bash' && booleanField(input.run_in_background)) {
          const key = `task:tool:${toolUseId}`;
          // A background Bash `timeout` is a hard native wall-clock bound.
          // Orphans left without a terminal receipt converge at this deadline;
          // timeout-less commands stay open until a receipt or authoritative set.
          const timeoutMs = finitePositiveNumber(input.timeout);
          const sinceMs = since ? Date.parse(since) : Number.NaN;
          const expiresAt =
            timeoutMs !== undefined && Number.isFinite(sinceMs)
              ? sinceMs + timeoutMs + BASH_TIMEOUT_GRACE_MS
              : undefined;
          setBoundedMap(
            tasks,
            key,
            {
              key,
              id: toolUseId,
              kind: 'task',
              label: clip(stringField(input.description) ?? stringField(input.command)),
              since,
              background: true,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            },
            CLAUDE_WAIT_OPEN_MAP_MAX,
          );
          rememberTool(toolUseId, { key, background: true, kind: 'task' });
        }
      }

      if (block.type === 'tool_result') {
        const toolUseId = stringField(block.tool_use_id);
        if (!toolUseId) continue;
        const text = resultText(block.content);
        const isError = booleanField(block.is_error);

        const stopId = stopTargets.get(toolUseId);
        if (stopId !== undefined) {
          stopTargets.delete(toolUseId);
          if (!isError) removeByTaskId(stringField(rowToolMeta.task_id) ?? stopId);
        }

        const cronKey = cronByToolUse.get(toolUseId);
        if (cronKey) {
          cronByToolUse.delete(toolUseId);
          if (isError) {
            timers.delete(cronKey);
          } else {
            const output = parseJsonRecord(text);
            const cronId = stringField(rowToolMeta.id) ?? stringField(output?.id);
            if (cronId) {
              const current = timers.get(cronKey);
              if (current) {
                current.id = cronId;
                timers.set(`timer:${cronId}`, current);
                timers.delete(cronKey);
              }
            }
          }
        }

        const fact = toolCalls.get(toolUseId);
        if (fact) {
          const metaStatus = stringField(rowToolMeta.status)?.toLowerCase();
          const asyncLaunched =
            booleanField(rowToolMeta.isAsync) || metaStatus === 'async_launched';
          const nativeTaskId =
            stringField(rowToolMeta.backgroundTaskId) ??
            stringField(rowToolMeta.agentId) ??
            stringField(rowToolMeta.task_id);
          if (isError || (metaStatus && TERMINAL_STATUSES.has(metaStatus))) {
            removeByToolUse(toolUseId);
          } else if (asyncLaunched) {
            fact.background = true;
            const current = tasks.get(fact.key);
            if (current) current.background = true;
            if (nativeTaskId) rekeyToolTask(toolUseId, nativeTaskId);
          } else if (!fact.background) {
            removeByToolUse(toolUseId);
          } else if (nativeTaskId) {
            rekeyToolTask(toolUseId, nativeTaskId);
          }
        }
      }
    }

    const notificationTexts = textBlocks(row.message);
    if (
      row.type === 'queue-operation' &&
      stringField(row.operation) === 'enqueue' &&
      typeof row.content === 'string'
    ) {
      notificationTexts.push(row.content);
    }
    const originRunId = stringField(object(row.origin).runId) ?? stringField(row.run_id);
    for (const text of notificationTexts) {
      for (const notice of parseTaskNotification(text)) {
        const terminal = !notice.status || TERMINAL_STATUSES.has(notice.status);
        if (!terminal) continue;
        terminateTask(notice.taskId, notice.toolUseId, originRunId);
      }
    }
  };

  const clone = (): ClaudeWaitScanner =>
    buildClaudeWaitScanner({
      tasks: cloneWaitMap(tasks),
      timers: cloneWaitMap(timers),
      byToolUse: new Map(byToolUse),
      toolCalls: cloneRecordMap(toolCalls),
      cronByToolUse: new Map(cronByToolUse),
      stopTargets: new Map(stopTargets),
      terminatedRuns: new Set(terminatedRuns),
    });

  const entries = (): ClaudeWaitEntry[] => {
    const out: ClaudeWaitEntry[] = [];
    for (const current of tasks.values()) {
      if (current.id || current.label) out.push(toWaitEntry(current, current.kind));
    }
    for (const current of timers.values()) {
      out.push(toWaitEntry(current, 'timer'));
    }
    return out;
  };

  return {
    ingest,
    clone,
    entries,
    hasPendingToolResults: () =>
      stopTargets.size > 0 || cronByToolUse.size > 0 || toolCalls.size > 0,
    hasOpenWaits: () => tasks.size > 0 || byToolUse.size > 0,
    estimateBytes: () => estimateClaudeWaitScannerBytes(state),
  };
}

export function createClaudeWaitScanner(): ClaudeWaitScanner {
  return buildClaudeWaitScanner({
    tasks: new Map(),
    timers: new Map(),
    byToolUse: new Map(),
    toolCalls: new Map(),
    cronByToolUse: new Map(),
    stopTargets: new Map(),
    terminatedRuns: new Set(),
  });
}

/**
 * Reduce ordered Claude transcript rows to outstanding waits. `nowMs` is
 * injectable for duration-based wakeups and tests.
 */
export function scanClaudeWaits(
  rows: readonly ClaudeWaitRow[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  return activeClaudeWaitItems(scanClaudeWaitEntries(rows), nowMs);
}

/** Reduce ordered Claude transcript rows to static wait entries with optional expiry timestamps. */
export function scanClaudeWaitEntries(rows: readonly ClaudeWaitRow[]): ClaudeWaitEntry[] {
  const scanner = createClaudeWaitScanner();
  for (const row of rows) scanner.ingest(row);
  return scanner.entries();
}

/** Scan a tail fragment whose final line may be partially flushed into static wait entries. */
export function scanClaudeWaitTailEntries(raw: string): ClaudeWaitEntry[] {
  const scanner = createClaudeWaitScanner();
  const complete = raw.slice(0, raw.lastIndexOf('\n') + 1);
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object') scanner.ingest(parsed as ClaudeWaitRow);
    } catch {
      // Ignore a partially written final record.
    }
  }
  return scanner.entries();
}

/** Scan a tail fragment whose final line may be partially flushed. */
export function scanClaudeWaitTail(raw: string, nowMs: number = Date.now()): ActivityWaitItem[] {
  return activeClaudeWaitItems(scanClaudeWaitTailEntries(raw), nowMs);
}

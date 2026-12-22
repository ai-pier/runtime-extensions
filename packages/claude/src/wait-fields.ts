import type { ActivityWaitItem, ActivityWaitKind } from '@ai-pier/core';
import { object } from './tool-step.ts';

export interface WaitState {
  key: string;
  id?: string;
  activeRunIds?: Set<string>;
  kind: ActivityWaitKind;
  label?: string;
  since?: string;
  background: boolean;
  expiresAt?: number;
}

export interface ToolCallFact {
  key: string;
  background: boolean;
  kind: ActivityWaitKind;
}

export interface ClaudeWaitEntry {
  item: ActivityWaitItem;
  expiresAt?: number;
}

export interface ClaudeWaitScannerState {
  tasks: Map<string, WaitState>;
  timers: Map<string, WaitState>;
  byToolUse: Map<string, string>;
  toolCalls: Map<string, ToolCallFact>;
  cronByToolUse: Map<string, string>;
  stopTargets: Map<string, string>;
  terminatedRuns: Set<string>;
}

export function cloneRecordMap<T extends object>(source: ReadonlyMap<string, T>): Map<string, T> {
  return new Map([...source].map(([key, value]) => [key, { ...value }]));
}

export function cloneWaitMap(source: ReadonlyMap<string, WaitState>): Map<string, WaitState> {
  return new Map(
    [...source].map(([key, value]) => [
      key,
      {
        ...value,
        ...(value.activeRunIds ? { activeRunIds: new Set(value.activeRunIds) } : {}),
      },
    ]),
  );
}

export function runKey(taskId: string, runId: string): string {
  return `${taskId}\0${runId}`;
}

export function mergeRunIds(
  a?: ReadonlySet<string>,
  b?: ReadonlySet<string>,
  extra?: string,
): Set<string> | undefined {
  if (!a?.size && !b?.size && !extra) return undefined;
  const merged = new Set<string>();
  if (a) for (const id of a) merged.add(id);
  if (b) for (const id of b) merged.add(id);
  if (extra) merged.add(extra);
  return merged;
}

export function toWaitEntry(state: WaitState, kind: ActivityWaitKind): ClaudeWaitEntry {
  return {
    item: {
      kind,
      ...(state.id && { id: state.id }),
      ...(state.label && { label: state.label }),
      ...(state.since && { since: state.since }),
    },
    ...(state.expiresAt !== undefined ? { expiresAt: state.expiresAt } : {}),
  };
}

export function activeClaudeWaitItems(
  entries: readonly ClaudeWaitEntry[],
  nowMs: number = Date.now(),
): ActivityWaitItem[] {
  const items: ActivityWaitItem[] = [];
  for (const entry of entries) {
    if (entry.expiresAt !== undefined && nowMs >= entry.expiresAt) continue;
    items.push(entry.item);
  }
  return items;
}

export interface ClaudeWaitRow {
  type?: unknown;
  subtype?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  task_id?: unknown;
  run_id?: unknown;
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
  isSidechain?: unknown;
  teamName?: unknown;
  origin?: unknown;
  operation?: unknown;
  toolUseResult?: unknown;
}

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function booleanField(value: unknown): boolean {
  return value === true;
}

export function clip(value: string | undefined, max = 120): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

export function isoSince(value: unknown): string | undefined {
  const raw = stringField(value);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function kindForTaskType(taskType: string | undefined): ActivityWaitKind {
  return taskType === 'local_agent' ? 'subagent' : 'task';
}

export function normalizeToolName(value: unknown): string {
  return (
    stringField(value)
      ?.toLowerCase()
      .replace(/[-_\s]+/g, '') ?? ''
  );
}

export function textBlocks(message: unknown): string[] {
  if (typeof message === 'string') return [message];
  const content = object(message).content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    const r = object(block);
    if (r.type === 'text' && typeof r.text === 'string') texts.push(r.text);
  }
  return texts;
}

export function toolBlocks(message: unknown): Array<Record<string, unknown>> {
  const content = object(message).content;
  if (!Array.isArray(content)) return [];
  return content
    .map((block) => object(block))
    .filter((block) => block.type === 'tool_use' || block.type === 'tool_result');
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const r = object(block);
      return typeof r.text === 'string' ? r.text : '';
    })
    .join('\n');
}

export function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return object(value);
  } catch {
    return undefined;
  }
}

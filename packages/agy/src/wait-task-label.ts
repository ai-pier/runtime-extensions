/**
 * Pure helpers for extracting human-readable background task labels from Agy
 * transcript tool calls, RUNNING receipts, `manage_task(list)` snapshots, and
 * checkpoint/context-summary blocks.
 */

export interface ToolCallShape {
  name?: string;
  args?: Record<string, unknown>;
}

export type TaskHintToolName = 'run_command' | 'run_workflow' | 'schedule';

export interface ToolCallTaskHint {
  toolName: TaskHintToolName;
  toolSummary?: string;
  commandLine?: string;
  fallbackLabel?: string;
  matchFingerprints: string[];
}

export interface PendingTaskHint extends ToolCallTaskHint {
  ordinal: number;
  used: boolean;
}

export interface TaskListEntry {
  id: string;
  toolName?: string;
  toolSummary?: string;
  description?: string;
  label?: string;
  hasToolSummary: boolean;
}

export interface TaskListDetails {
  empty: boolean;
  ids: string[];
  entries: TaskListEntry[];
}

export interface ChooseTaskLabelOptions {
  existingIsSummary?: boolean;
  candidateIsSummary?: boolean;
}

const DEFAULT_LABEL_MAX = 120;
const LONG_TOKEN_THRESHOLD = 48;
export const TASK_HINT_ORDINAL_WINDOW = 16;
const UUID_GLOBAL_RE =
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;

const TASK_LIST_EMPTY_RE = /no background tasks|you have 0 background tasks?/i;
const TASK_LIST_ID_RE = /["']?(?:taskId|task_id)["']?\s*[:=]\s*["']([^"'\s]+)["']/gi;
const TASK_DESC_BLOCK_RE =
  /(?:^|\n)Task Description:\s*([\s\S]*?)(?=\n(?:Task logs are available at:|Created At:|Completed At:|Tool is running as a background task)|\s*$)/;
const GENERIC_TASK_DESC_RE = /^background\s+(?:task|command|workflow)\b/i;

const SHELL_SET_RE = /^set(?:\s+(?:[-+][a-zA-Z]*o\s+[a-zA-Z0-9_-]+|[-+][a-zA-Z]+))+$/;
const SHELL_SHOPT_RE = /^shopt(?:\s|$)/;
const SHELL_EXPORT_RE =
  /^(?:export|unset|local|readonly|typeset|declare)(?:\s+-[a-zA-Z]+)*(?:\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]*)|[A-Z_][A-Z0-9_]{1,}))+$/;
const SHELL_CD_RE = /^(?:cd|pushd|popd)(?:\s|$)/;
const SHELL_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]*)/;

export function clipLabel(value: string, max = DEFAULT_LABEL_MAX): string | undefined {
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

export function argString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function normalizeMatchText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function firstNonEmptyLine(value: string): string | undefined {
  for (const rawLine of value.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (line) return line;
  }
  return undefined;
}

/** Split a shell line on top-level `;`, `&&`, and `||` outside quotes. */
function splitShellSegments(line: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ';') {
      segments.push(line.slice(start, i));
      start = i + 1;
    } else if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
      segments.push(line.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  segments.push(line.slice(start));
  return segments;
}

/** Strip leading `VAR=value` assignments (and bare `env` before them). */
function stripLeadingEnvAssignments(segment: string): string {
  let rest = segment.trim();
  if (/^env\s+/.test(rest)) {
    const afterEnv = rest.slice(3).trimStart();
    if (SHELL_ENV_ASSIGN_RE.test(afterEnv)) rest = afterEnv;
  }
  while (rest.length > 0) {
    const match = SHELL_ENV_ASSIGN_RE.exec(rest);
    if (!match) break;
    const after = rest.slice(match[0].length);
    if (after.length === 0) return '';
    if (!/^\s/.test(after)) break;
    rest = after.trimStart();
  }
  return rest;
}

function isBoilerplateSegment(segment: string): boolean {
  const trimmed = segment.trim();
  return (
    !trimmed ||
    trimmed.startsWith('#') ||
    SHELL_SET_RE.test(trimmed) ||
    SHELL_SHOPT_RE.test(trimmed) ||
    SHELL_EXPORT_RE.test(trimmed) ||
    SHELL_CD_RE.test(trimmed) ||
    stripLeadingEnvAssignments(trimmed) === ''
  );
}

/** Join backslash-continued shell lines and strip trailing dangling `\`. */
function joinContinuedLines(script: string): string[] {
  const logical: string[] = [];
  let current = '';
  for (const rawLine of script.replace(/\r\n?/g, '\n').split('\n')) {
    current = current ? `${current} ${rawLine.trim()}` : rawLine.trimEnd();
    if (/(?:^|[^\\])\\$/.test(current)) {
      current = current.slice(0, -1).trimEnd();
      continue;
    }
    logical.push(current);
    current = '';
  }
  if (current) logical.push(current);
  return logical;
}

function compactLongToken(token: string): string {
  const compactedUuid = token.replace(UUID_GLOBAL_RE, (uuid) => uuid.slice(0, 8) + '…');
  if (compactedUuid.length <= LONG_TOKEN_THRESHOLD) return compactedUuid;
  if (/^(?:~?\/|\.{1,2}\/)/.test(compactedUuid)) {
    const parts = compactedUuid.split('/').filter(Boolean);
    if (parts.length >= 3) {
      const tail = parts.slice(-2).join('/');
      if (tail.length + 2 <= LONG_TOKEN_THRESHOLD) return '…/' + tail;
    }
  }
  return compactedUuid.slice(0, 32) + '…' + compactedUuid.slice(-8);
}

/**
 * Extract the first substantive command from a shell script, skipping empty
 * lines, comments, `set -...`, `shopt`, `export`, standalone `VAR=...`, and
 * `cd ...` boilerplate. Compacts whitespace, UUIDs, and overlong arguments.
 */
export function summarizeCommandLine(script: string, max = DEFAULT_LABEL_MAX): string | undefined {
  if (!script || !script.trim()) return undefined;
  for (const line of joinContinuedLines(script)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const rawSegment of splitShellSegments(trimmed)) {
      if (isBoilerplateSegment(rawSegment)) continue;
      const substantive = stripLeadingEnvAssignments(rawSegment);
      if (!substantive) continue;
      const collapsed = substantive
        .replace(/\s+/g, ' ')
        .replace(/\s+\\$/, '')
        .trim();
      if (!collapsed) continue;
      const compacted = collapsed.split(' ').map(compactLongToken).join(' ');
      const formatted = clipLabel(compacted, max);
      if (formatted) return formatted;
    }
  }
  return undefined;
}

/** Return true when a task label is missing or degrades to shell boilerplate. */
export function isBoilerplateTaskLabel(label: string | undefined): boolean {
  if (!label || !label.trim()) return true;
  const trimmed = label.trim();
  return GENERIC_TASK_DESC_RE.test(trimmed) || summarizeCommandLine(trimmed) === undefined;
}

/** Extract the full (possibly multi-line) `Task Description:` block from a receipt. */
export function extractTaskDescription(content: string): string | undefined {
  const match = TASK_DESC_BLOCK_RE.exec(content);
  const raw = match?.[1].trim();
  return raw || undefined;
}

function uniqueNormalized(values: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const norm = normalizeMatchText(value);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

function validSummary(raw: string | undefined): string | undefined {
  const clipped = raw ? clipLabel(raw) : undefined;
  return clipped && !isBoilerplateTaskLabel(clipped) ? clipped : undefined;
}

/**
 * Extract a readable task hint from a `run_command`, `run_workflow`, or
 * `schedule` tool call.
 */
export function extractToolCallTaskHint(call: ToolCallShape): ToolCallTaskHint | undefined {
  const name = typeof call.name === 'string' ? call.name : '';
  const args = call.args ?? {};

  if (name === 'run_command') {
    const toolSummary = validSummary(argString(args, 'toolSummary', 'ToolSummary', 'tool_summary'));
    const commandLine = argString(args, 'CommandLine', 'commandLine', 'command_line', 'command');
    const fallbackLabel = commandLine ? summarizeCommandLine(commandLine) : undefined;
    const matchFingerprints = uniqueNormalized([
      commandLine,
      commandLine ? firstNonEmptyLine(commandLine) : undefined,
    ]);
    if (!toolSummary && !fallbackLabel && matchFingerprints.length === 0) return undefined;
    return { toolName: 'run_command', toolSummary, commandLine, fallbackLabel, matchFingerprints };
  }

  if (name === 'run_workflow') {
    const description = argString(args, 'Description', 'description');
    const scriptPath = argString(args, 'ScriptPath', 'scriptPath', 'script_path');
    const script = argString(args, 'Script', 'script');
    const toolSummary = validSummary(description);
    const fallbackLabel =
      (scriptPath ? clipLabel(scriptPath.split('/').pop() ?? scriptPath) : undefined) ??
      (script ? summarizeCommandLine(script) : undefined);
    const matchFingerprints = uniqueNormalized([
      description,
      scriptPath,
      script ? firstNonEmptyLine(script) : undefined,
    ]);
    if (!toolSummary && !fallbackLabel) return undefined;
    return {
      toolName: 'run_workflow',
      toolSummary,
      commandLine: scriptPath ?? script,
      fallbackLabel,
      matchFingerprints,
    };
  }

  if (name === 'schedule') {
    const prompt = argString(args, 'Prompt', 'prompt');
    const cron = argString(args, 'CronExpression', 'cronExpression', 'cron_expression');
    const toolSummary = prompt ? clipLabel(prompt) : undefined;
    const matchFingerprints = uniqueNormalized([prompt, cron]);
    if (!toolSummary && matchFingerprints.length === 0) return undefined;
    return {
      toolName: 'schedule',
      toolSummary,
      fallbackLabel: toolSummary ?? 'Scheduled task',
      matchFingerprints,
    };
  }

  return undefined;
}

function prefixOverlapScore(a: string, b: string, minLen: number): number {
  const cleanA = a.replace(/(?:\.\.\.|…)+$/, '').trim();
  const cleanB = b.replace(/(?:\.\.\.|…)+$/, '').trim();
  const shorter = Math.min(cleanA.length, cleanB.length);
  if (shorter < minLen) return 0;
  return cleanA.startsWith(cleanB) || cleanB.startsWith(cleanA) ? shorter : 0;
}

function scoreHint(
  hint: PendingTaskHint,
  normDesc: string,
  normFirstDesc: string,
  normSummarizedDesc: string,
): { tier: number; length: number } {
  if (hint.toolName === 'run_command' && hint.commandLine) {
    const fullOverlap = prefixOverlapScore(normalizeMatchText(hint.commandLine), normDesc, 6);
    if (fullOverlap > 0) return { tier: 3, length: fullOverlap };
    const hintFirst = firstNonEmptyLine(hint.commandLine);
    const firstOverlap =
      hintFirst && normFirstDesc
        ? prefixOverlapScore(normalizeMatchText(hintFirst), normFirstDesc, 4)
        : 0;
    if (firstOverlap > 0) return { tier: 2, length: firstOverlap };
    if (hint.fallbackLabel && normSummarizedDesc) {
      const summaryOverlap = prefixOverlapScore(
        normalizeMatchText(hint.fallbackLabel),
        normSummarizedDesc,
        6,
      );
      if (summaryOverlap > 0) return { tier: 2, length: summaryOverlap };
    }
    return { tier: 0, length: 0 };
  }

  let bestTier = 0;
  let bestLength = 0;
  for (const fp of hint.matchFingerprints) {
    const probe = fp.slice(0, 64);
    if (probe.length >= 6 && normDesc.includes(probe)) {
      if (3 > bestTier || probe.length > bestLength) {
        bestTier = 3;
        bestLength = probe.length;
      }
    } else {
      const overlap = prefixOverlapScore(fp, normDesc, 6);
      if (overlap > 0 && (2 > bestTier || overlap > bestLength)) {
        bestTier = 2;
        bestLength = overlap;
      }
    }
  }
  return { tier: bestTier, length: bestLength };
}

/**
 * Pair a `GENERIC RUNNING` receipt with the best matching unused pending tool
 * call hint: prefer command/description correlation, then safe FIFO fallback.
 */
export function matchPendingTaskHint(
  hints: readonly PendingTaskHint[],
  rawDescription: string | undefined,
  isScheduleReceipt: boolean,
): PendingTaskHint | undefined {
  const eligible = hints.filter(
    (hint) =>
      !hint.used &&
      (isScheduleReceipt ? hint.toolName === 'schedule' : hint.toolName !== 'schedule'),
  );
  if (eligible.length === 0) return undefined;

  const trimmedDesc = rawDescription?.trim() ?? '';
  const normDesc = normalizeMatchText(trimmedDesc);
  if (normDesc) {
    const firstDescLine = firstNonEmptyLine(trimmedDesc);
    const normFirstDesc = firstDescLine ? normalizeMatchText(firstDescLine) : '';
    const summarizedDesc = summarizeCommandLine(trimmedDesc);
    const normSummarizedDesc = summarizedDesc ? normalizeMatchText(summarizedDesc) : '';
    let best: PendingTaskHint | undefined;
    let bestTier = 0;
    let bestLength = 0;
    for (const hint of eligible) {
      const { tier, length } = scoreHint(hint, normDesc, normFirstDesc, normSummarizedDesc);
      if (tier > bestTier || (tier === bestTier && length > bestLength)) {
        best = hint;
        bestTier = tier;
        bestLength = length;
      }
    }
    if (best) return best;
  }

  if (!trimmedDesc || GENERIC_TASK_DESC_RE.test(trimmedDesc)) return eligible[0];
  return eligible.find((hint) => hint.toolName === 'run_workflow' || !hint.commandLine);
}

/**
 * Prune expired/consumed hints, pair a `GENERIC RUNNING` receipt with the best
 * pending tool call hint, and resolve its final human-readable label.
 */
export function resolveRunningTaskLabel(
  pendingHints: PendingTaskHint[],
  ordinal: number,
  content: string,
): { label?: string; hasSummary: boolean } {
  for (let i = pendingHints.length - 1; i >= 0; i--) {
    const hint = pendingHints[i];
    if (hint.used || ordinal - hint.ordinal > TASK_HINT_ORDINAL_WINDOW) {
      pendingHints.splice(i, 1);
    }
  }
  const rawDesc = extractTaskDescription(content);
  const isScheduleReceipt = /\b(?:Cron|Timer):\s/.test(rawDesc ?? content);
  const matched = matchPendingTaskHint(pendingHints, rawDesc, isScheduleReceipt);
  if (matched) matched.used = true;
  const hasSummary = Boolean(matched?.toolSummary);
  const label =
    matched?.toolSummary ??
    matched?.fallbackLabel ??
    (rawDesc ? summarizeCommandLine(rawDesc) : undefined);
  return { label, hasSummary };
}

/**
 * Choose the clearer task label between an existing label and a newly observed
 * candidate (e.g. from `manage_task(list)` or a checkpoint summary).
 */
export function chooseBetterTaskLabel(
  existing: string | undefined,
  candidate: string | undefined,
  options: ChooseTaskLabelOptions = {},
): string | undefined {
  const cleanExisting = existing ? clipLabel(existing) : undefined;
  const cleanCandidate = candidate ? clipLabel(candidate) : undefined;
  const existingBad = isBoilerplateTaskLabel(cleanExisting);
  const candidateBad = isBoilerplateTaskLabel(cleanCandidate);
  if (candidateBad) return existingBad ? undefined : cleanExisting;
  if (existingBad) return cleanCandidate;
  if (options.candidateIsSummary && !options.existingIsSummary) return cleanCandidate;
  return cleanExisting;
}

/** Upgrade labels on open tasks from snapshot entries without inventing tasks. */
export function applyTaskLabelSnapshots(
  tasks: ReadonlyMap<string, { label?: string; hasSummary?: boolean }>,
  entries: readonly TaskListEntry[],
): void {
  for (const entry of entries) {
    const open = tasks.get(entry.id);
    if (!open || !entry.label) continue;
    const next = chooseBetterTaskLabel(open.label, entry.label, {
      existingIsSummary: open.hasSummary,
      candidateIsSummary: entry.hasToolSummary,
    });
    if (next && next !== open.label) {
      open.label = next;
      if (entry.hasToolSummary) open.hasSummary = true;
    }
  }
}

/** Scan balanced JSON object/array blocks out of mixed prose/markdown text. */
function extractJsonBlocks(text: string): unknown[] {
  const results: unknown[] = [];
  for (let index = 0; index < text.length; ) {
    const open = text[index];
    if (open !== '{' && open !== '[') {
      index++;
      continue;
    }
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = index; cursor < text.length; cursor++) {
      const c = text[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === open) {
        depth++;
      } else if (c === close && --depth === 0) {
        end = cursor + 1;
        break;
      }
    }
    if (end > index) {
      const slice = text.slice(index, end);
      if (slice.includes('taskId') || slice.includes('task_id')) {
        try {
          results.push(JSON.parse(slice));
          index = end;
          continue;
        } catch {
          // Not valid JSON; advance past the opening bracket.
        }
      }
    }
    index++;
  }
  return results;
}

function collectTaskEntries(value: unknown, out: TaskListEntry[], seen: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectTaskEntries(item, out, seen);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const id = argString(record, 'taskId', 'task_id');
  if (id && !seen.has(id)) {
    seen.add(id);
    const toolSummary = validSummary(argString(record, 'toolSummary', 'tool_summary'));
    const description = argString(record, 'description', 'Description');
    out.push({
      id,
      toolName: argString(record, 'toolName', 'tool_name'),
      toolSummary,
      description,
      label: toolSummary ?? (description ? summarizeCommandLine(description) : undefined),
      hasToolSummary: Boolean(toolSummary),
    });
    return;
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === 'object') collectTaskEntries(nested, out, seen);
  }
}

/**
 * Parse a `manage_task(action="list")` result snapshot, returning live task ids
 * (`empty`/`ids` backward-compatible) and optional per-task summary details.
 */
export function parseTaskListDetails(content: string): TaskListDetails | undefined {
  if (TASK_LIST_EMPTY_RE.test(content)) return { empty: true, ids: [], entries: [] };
  const entries: TaskListEntry[] = [];
  const seen = new Set<string>();
  for (const block of extractJsonBlocks(content)) {
    collectTaskEntries(block, entries, seen);
  }
  for (const match of content.matchAll(TASK_LIST_ID_RE)) {
    const id = match[1];
    if (!seen.has(id)) {
      seen.add(id);
      entries.push({ id, hasToolSummary: false });
    }
  }
  if (entries.length === 0) return undefined;
  return { empty: false, ids: entries.map((entry) => entry.id), entries };
}

/**
 * Extract task summary entries embedded in a `CHECKPOINT` or `CONTEXT_SUMMARY`
 * `Running Background Tasks` section (or inline JSON task array).
 */
export function parseContextSummaryTasks(content: string): TaskListEntry[] {
  const headingMatch = /(?:#+\s*)?Running Background Tasks\b/i.exec(content);
  let region = content;
  if (headingMatch) {
    const after = content.slice(headingMatch.index);
    const nextHeading = /\n#\s+\S|<\/CONTEXT_SUMMARY>/.exec(after.slice(headingMatch[0].length));
    region = nextHeading ? after.slice(0, headingMatch[0].length + nextHeading.index) : after;
  } else if (!/taskId|task_id/.test(content)) {
    return [];
  }
  const entries: TaskListEntry[] = [];
  const seen = new Set<string>();
  for (const block of extractJsonBlocks(region)) {
    collectTaskEntries(block, entries, seen);
  }
  return entries;
}

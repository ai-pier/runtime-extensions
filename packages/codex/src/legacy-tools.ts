import { createHash } from 'node:crypto';
import type { FullThread } from './protocol.ts';

export type LegacyItem = FullThread['turns'][number]['items'][number];
export interface LegacyCall {
  chatOffset: number;
  item: LegacyItem;
}
export type MessagePhase = 'commentary' | 'final_answer';
export function validPhase(value: unknown): MessagePhase | undefined {
  return value === 'commentary' || value === 'final_answer' ? value : undefined;
}

/** Compact content digest for verifying rollout-to-RPC assistant alignment without retaining bodies. */
export function assistantTextHash(text: string): string {
  return createHash('sha256').update(text).digest('base64url').slice(0, 16);
}

const rolloutToolSources = new WeakMap<LegacyItem, LegacyItem>();
export const isRolloutTool = (item: LegacyItem): boolean => rolloutToolSources.has(item);
export const rolloutToolSource = (item: LegacyItem): LegacyItem | undefined =>
  rolloutToolSources.get(item);
export const markRolloutTool = (item: LegacyItem, source: LegacyItem = item): void => {
  rolloutToolSources.set(item, source);
};

export function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function argumentsOf(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // Function arguments may be incomplete model JSON; retain the recorded input.
    return value;
  }
}

export function recordedTime(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** Custom exec accepts a script, not JSON arguments or a shell command envelope. */
export function isCustomExec(item: LegacyItem): boolean {
  return (
    item.type === 'dynamicToolCall' && item.tool === 'exec' && typeof item.arguments === 'string'
  );
}

export function legacyToolCall(
  payload: Record<string, unknown>,
  timestamp: unknown,
): LegacyItem | undefined {
  if (
    (payload.type !== 'function_call' && payload.type !== 'custom_tool_call') ||
    typeof payload.call_id !== 'string' ||
    !payload.call_id ||
    typeof payload.name !== 'string' ||
    !payload.name
  )
    return undefined;
  const args =
    payload.type === 'custom_tool_call' && payload.name === 'exec'
      ? payload.input
      : argumentsOf(payload.type === 'custom_tool_call' ? payload.input : payload.arguments);
  const item: LegacyItem = {
    id: payload.call_id,
    type: 'dynamicToolCall',
    tool: payload.name,
    namespace: payload.namespace,
    arguments: args,
  };
  const commandArgs = objectValue(args);
  if (payload.type === 'function_call' && payload.name === 'exec_command' && commandArgs) {
    if (typeof commandArgs.cmd === 'string') {
      item.type = 'commandExecution';
      item.command = commandArgs.cmd;
      if (typeof commandArgs.workdir === 'string') item.cwd = commandArgs.workdir;
    }
  }
  // ResponseItem.status describes model emission, not the tool's execution outcome.
  const at = recordedTime(timestamp);
  if (at !== undefined) item.startedAtMs = at;
  markRolloutTool(item);
  return item;
}

interface ExecResult {
  status: 'completed' | 'running';
  durationMs: number;
}

/** Only the first typed text part is the native exec envelope. Body text is never parsed. */
function execResult(output: unknown): ExecResult | undefined {
  if (!Array.isArray(output)) return undefined;
  const first = objectValue(output[0]);
  if (first?.type !== 'input_text' || typeof first.text !== 'string') return undefined;
  const match =
    /^(Script completed|Script running with cell ID [A-Za-z0-9_-]+(?::\d+)?)\nWall time (\d+(?:\.\d+)?) seconds\nOutput:[\s\S]*$/.exec(
      first.text,
    );
  if (!match) return undefined;
  const durationMs = Number(match[2]) * 1000;
  if (!Number.isFinite(durationMs)) return undefined;
  return {
    status: match[1] === 'Script completed' ? 'completed' : 'running',
    durationMs,
  };
}

export function applyLegacyToolOutput(
  item: LegacyItem,
  payload: Record<string, unknown>,
  timestamp: unknown,
): void {
  if (item.type === 'commandExecution') item.aggregatedOutput = payload.output;
  else item.contentItems = payload.output;
  // Keep the content list intact for image capabilities and on-demand tool bodies.
  const result = isCustomExec(item) ? execResult(payload.output) : undefined;
  if (result) {
    item.status = result.status;
    item.durationMs = result.durationMs;
  }
  // Output receipt alone does not assert success, an exit code, or terminal execution.
  // Explicit outcome fields belong to the result, never to generated call arguments.
  if (typeof payload.status === 'string') item.status = payload.status;
  if (typeof payload.success === 'boolean') item.success = payload.success;
  if (payload.is_error === true) item.status = 'failed';
  const state = typeof item.status === 'string' ? item.status : '';
  if (
    ['completed', 'failed', 'error', 'declined', 'interrupted', 'cancelled', 'canceled'].includes(
      state,
    ) ||
    item.success === false ||
    (item.success === true && !['running', 'inProgress'].includes(state))
  ) {
    const at = recordedTime(timestamp);
    if (at !== undefined) item.completedAtMs = at;
  } else if (['running', 'inProgress'].includes(state)) {
    delete item.completedAtMs;
  }
}

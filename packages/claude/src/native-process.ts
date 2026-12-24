import type { ProjectWatchFactory } from './project-watch.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { nativeTextStream } from './stream.ts';
import {
  PierError,
  agentName,
  normalizeReplyEffortId,
  type Agent,
  type NativeSession,
  type Receipt,
  type TurnSummary,
  type ReplyImage,
  type ReplySettings,
  type StdioMcpServer,
  type NativeStreamUpdate,
} from '@ai-pier/core';
export function reportNativeError(stage: string, error: unknown) {
  channel('ai-pier.claude.native').publish({
    stage,
    code: error instanceof Error ? error.name : 'unknown',
  });
}

export const nativeResultSchema = z.object({
  type: z.literal('result'),
  subtype: z.string(),
  session_id: z.string().optional(),
  user_message_uuid: z.string().optional(),
  user_message_uuids: z.array(z.string()).optional(),
  is_error: z.boolean().optional(),
  errors: z.array(z.string()).optional(),
  result: z.string().optional(),
  num_turns: z.number().finite().optional(),
});

export interface Result extends Omit<z.infer<typeof nativeResultSchema>, 'type' | 'subtype'> {
  type?: string;
  subtype?: string;
  uuid?: string;
}
const START_KILL_GRACE_MS = 2_000;

export interface ChildHandle {
  close(): Promise<void>;
}

export function createChildHandle(
  child: ReturnType<typeof spawn>,
  isClosed: () => boolean,
  exited: Promise<void>,
): ChildHandle {
  return {
    async close() {
      if (isClosed()) return exited;
      child.stdin?.end();
      child.kill('SIGTERM');
      const kill = setTimeout(() => {
        if (!isClosed()) child.kill('SIGKILL');
      }, 2_000);
      kill.unref();
      try {
        await exited;
      } finally {
        clearTimeout(kill);
      }
    },
  };
}

export interface NativeLaunch {
  onQuotaEvent?: (raw: unknown, nativeId: string) => void;
  agent: Agent;
  permissionMode: string;
  extraArgs?: readonly string[];
  executable: string;
  env: NodeJS.ProcessEnv;
  mcpServers?: Record<string, StdioMcpServer>;
  isClosed?(): boolean;
  onSpawn?(handle?: ChildHandle): void;
  /** Init watchdog override; only regression tests shorten the default. */
  initTimeoutMs?: number;
  /** Watcher factory override; only regression tests inject synthetic watchers. */
  watchFactory?: ProjectWatchFactory;
}

/**
 * SIGTERM followed by SIGKILL after the grace window. Every fatal create/fork
 * settlement must call this so an API rejection can never leave the spawned
 * native process as an orphan. Safe when spawn never produced a pid or the
 * process already exited.
 */
export function terminateChild(
  child: ChildProcess | undefined,
  graceMs: number = START_KILL_GRACE_MS,
): Promise<void> {
  if (!child || child.pid === undefined) return Promise.resolve();
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once('close', finish);
    child.once('error', finish);
    try {
      child.kill('SIGTERM');
    } catch (error) {
      reportNativeError('terminate', error);
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch (error) {
        reportNativeError('kill', error);
      }
    }, graceMs);
    killTimer.unref?.();
  });
}

const DISALLOWED_TOOLS_MAX_ITEMS = 32;
// Enforce core's allowed tool-name charset and additionally reject a leading '-' so
// no tool entry can be interpreted by the native CLI as an option flag.
const DISALLOWED_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:][A-Za-z0-9_.:-]{0,63}$/;

export function normalizeClaudeDisallowedTools(
  tools: readonly string[] | undefined,
): string[] | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) {
    throw new PierError('invalid_request', 'disallowedTools 必须是字符串数组。', 400);
  }
  if (tools.length > DISALLOWED_TOOLS_MAX_ITEMS) {
    throw new PierError(
      'invalid_request',
      `disallowedTools 最多允许 ${DISALLOWED_TOOLS_MAX_ITEMS} 项。`,
      400,
    );
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const item of tools) {
    if (typeof item !== 'string' || !DISALLOWED_TOOL_NAME_PATTERN.test(item)) {
      throw new PierError('invalid_request', 'disallowedTools 包含非法工具名称。', 400);
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return deduped.length > 0 ? deduped : undefined;
}

export function disallowedToolsArgs(tools: readonly string[] | undefined): string[] {
  const normalized = normalizeClaudeDisallowedTools(tools);
  return normalized ? ['--disallowedTools', normalized.join(',')] : [];
}

export function mcpArgs(mcpServers: NativeLaunch['mcpServers']) {
  return mcpServers ? ['--mcp-config', JSON.stringify({ mcpServers })] : [];
}

export type NativeStartMode =
  | { kind: 'resume' }
  | { kind: 'create' }
  | { kind: 'fork'; sourceNativeId: string };

export function spawnClaudeProcess(
  { executable, env, mcpServers, permissionMode, extraArgs, onSpawn }: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  options: {
    mode: NativeStartMode;
    streamInput: boolean;
    streamOutput: boolean;
    acknowledgeInput?: boolean;
  },
) {
  const normalizedEffort = normalizeReplyEffortId(settings?.effort);
  const modeArgs =
    options.mode.kind === 'create'
      ? ['--session-id', session.nativeId]
      : options.mode.kind === 'fork'
        ? [
            '--resume',
            options.mode.sourceNativeId,
            '--fork-session',
            '--session-id',
            session.nativeId,
          ]
        : ['--resume', session.nativeId];
  const child = spawn(
    executable,
    [
      '--print',
      ...modeArgs,
      ...(settings?.model ? ['--model', settings.model] : []),
      ...(normalizedEffort ? ['--effort', normalizedEffort] : []),
      ...(options.streamInput ? ['--input-format', 'stream-json'] : []),
      '--output-format',
      'stream-json',
      '--verbose',
      ...(options.streamOutput ? ['--include-partial-messages'] : []),
      ...(options.acknowledgeInput ? ['--replay-user-messages'] : []),
      '--permission-mode',
      settings?.permissionMode ?? permissionMode,
      ...(extraArgs ?? []),
      ...mcpArgs(mcpServers),
      ...disallowedToolsArgs(settings?.disallowedTools),
    ],
    { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  onSpawn?.();
  return child;
}

export function resumeProcess(
  launch: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  streamInput: boolean,
  streamOutput: boolean,
  acknowledgeInput = false,
) {
  return spawnClaudeProcess(launch, session, settings, {
    mode: { kind: 'resume' },
    streamInput,
    streamOutput,
    acknowledgeInput,
  });
}

export function userFrame(
  nativeId: string,
  text: string,
  images: readonly ReplyImage[],
  requestId?: string,
) {
  return (
    JSON.stringify({
      type: 'user',
      ...(requestId && { uuid: requestId }),
      session_id: nativeId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...images.map((i) => ({
            type: 'image',
            source: { type: 'base64', media_type: i.mediaType, data: i.data },
          })),
        ],
      },
    }) + '\n'
  );
}

export function textProgress(nativeId: string, onStream: (event: NativeStreamUpdate) => void) {
  let failed = false;
  const publish = (event: NativeStreamUpdate) => {
    if (failed) return;
    try {
      onStream(event);
    } catch (error) {
      failed = true;
      channel('ai-pier.claude.stream').publish({
        stage: 'persist',
        code: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
  return { publish, ingest: nativeTextStream(nativeId, publish) };
}

export function turnReceipt(nativeId: string, turn: TurnSummary): Receipt {
  return { nativeId, turnId: turn.id, ...(turn.status === 'failed' && { turnStatus: 'failed' }) };
}

export function formatNativeDiagnosticLine(text: string): string | undefined {
  const maxLength = 240;
  const stackFrame =
    /^(?:at\s|node:|internal\/|Require stack:|(?:file:\/\/|[\\/]|[a-z]:[\\/]).*:\d+(?::\d+)?$)/i;
  for (const rawLine of stripVTControlCharacters(text).split(/[\r\n\u2028\u2029]/)) {
    const line = rawLine.trim();
    if (!line || stackFrame.test(line)) continue;
    const detail = line.startsWith('Error [ERR_MODULE_NOT_FOUND]:')
      ? line.split(' imported from ', 1)[0]
      : line;
    return detail.length <= maxLength ? detail : detail.slice(0, maxLength - 1) + '…';
  }
}

function formatNativeResultError(result: Result): string | undefined {
  for (const value of [...(result.errors ?? []), result.result ?? '']) {
    const detail = formatNativeDiagnosticLine(value);
    if (detail) return detail;
  }
}

export async function resultReceipt(
  result: Result | undefined,
  agent: NativeLaunch['agent'],
  nativeId: string,
  publish: (update: NativeStreamUpdate) => void,
  requestId?: string,
  confirmDelivery?: (failed: boolean) => Promise<TurnSummary | undefined>,
  interrupted = false,
): Promise<Receipt> {
  if (!result || result.type !== 'result' || result.session_id !== nativeId) {
    publish({ type: 'interrupted' });
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 回执未对应选中的原会话，请核对原会话`,
      502,
    );
  }
  const failed = !interrupted && (result.subtype !== 'success' || result.is_error === true);
  let turn: TurnSummary | undefined;
  if (confirmDelivery) {
    try {
      turn = await confirmDelivery(failed);
    } catch (error) {
      channel('ai-pier.claude.native').publish({
        agent,
        stage: 'confirm-delivery',
        requestId,
        code: error instanceof PierError ? error.code : 'history_unavailable',
      });
    }
  }
  if (turn) {
    if (turn.status === 'failed') publish({ type: 'turnFailed', turnId: turn.id });
    return turnReceipt(nativeId, turn);
  }
  if (failed) {
    publish({ type: 'interrupted' });
    const detail = formatNativeResultError(result);
    if (result.num_turns === 0)
      throw new PierError(
        'native_rejected',
        `${agentName(agent)} 拒绝了本轮消息${detail ? `：${detail}` : '。'}`,
        422,
      );
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 报告本轮失败${detail ? `（${detail}）` : ''}，尚未确认消息送达，请核对原会话`,
      502,
    );
  }
  return { nativeId };
}

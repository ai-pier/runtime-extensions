import type { ProjectWatchFactory } from './project-watch.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { nativeTextStream } from './stream.ts';
import {
  PierError,
  agentName,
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

export interface Result {
  type?: string;
  subtype?: string;
  session_id?: string;
  uuid?: string;
  user_message_uuid?: string;
  user_message_uuids?: string[];
  is_error?: boolean;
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

export function mcpArgs(mcpServers: NativeLaunch['mcpServers']) {
  return mcpServers ? ['--mcp-config', JSON.stringify({ mcpServers })] : [];
}

export function resumeProcess(
  { executable, env, mcpServers, permissionMode, extraArgs, onSpawn }: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  streamInput: boolean,
  streamOutput: boolean,
  acknowledgeInput = false,
) {
  const child = spawn(
    executable,
    [
      '--print',
      '--resume',
      session.nativeId,
      ...(settings?.model ? ['--model', settings.model] : []),
      ...(settings?.effort ? ['--effort', settings.effort] : []),
      ...(streamInput ? ['--input-format', 'stream-json'] : []),
      '--output-format',
      'stream-json',
      '--verbose',
      ...(streamOutput ? ['--include-partial-messages'] : []),
      ...(acknowledgeInput ? ['--replay-user-messages'] : []),
      '--permission-mode',
      settings?.permissionMode ?? permissionMode,
      ...(extraArgs ?? []),
      ...mcpArgs(mcpServers),
    ],
    { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  onSpawn?.();
  return child;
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
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 报告本轮失败，尚未确认消息送达，请核对原会话`,
      502,
    );
  }
  return { nativeId };
}

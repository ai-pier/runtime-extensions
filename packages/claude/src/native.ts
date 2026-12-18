import { spawn } from 'node:child_process';
import { jsonLines } from './json-lines.ts';
import { watch } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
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
interface Result {
  type?: string;
  subtype?: string;
  session_id?: string;
  uuid?: string;
  is_error?: boolean;
}
export interface NativeLaunch {
  onQuotaEvent?: (raw: unknown, nativeId: string) => void;
  agent: Agent;
  permissionMode: string;
  extraArgs?: readonly string[];
  executable: string;
  env: NodeJS.ProcessEnv;
  mcpServers?: Record<string, StdioMcpServer>;
}

function mcpArgs(mcpServers: NativeLaunch['mcpServers']) {
  return mcpServers ? ['--mcp-config', JSON.stringify({ mcpServers })] : [];
}

function resumeProcess(
  { agent, executable, env, mcpServers, permissionMode, extraArgs, onQuotaEvent }: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  streamInput: boolean,
  streamOutput: boolean,
  acknowledgeInput = false,
) {
  return spawn(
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
}

function userFrame(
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

function textProgress(nativeId: string, onStream: (event: NativeStreamUpdate) => void) {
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

async function startClaude(
  { agent, executable, env, mcpServers, permissionMode, extraArgs, onQuotaEvent }: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[],
  confirm: (failed?: boolean) => Promise<TurnSummary | undefined>,
  settings?: ReplySettings,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the new session');
  let watcher: ReturnType<typeof watch> | undefined;
  let closeNotified = false;
  const notifyClose = () => {
    if (closeNotified) return;
    closeNotified = true;
    return onClose?.();
  };
  let onChange = () => {};
  const setup = async () => {
    try {
      await mkdir(profile, { recursive: true, mode: 0o700 });
      watcher = watch(profile, { recursive: true }, () => onChange());
      return {
        activeWatcher: watcher,
        child: spawn(
          executable,
          [
            '--print',
            '--session-id',
            session.nativeId,
            ...(settings?.model ? ['--model', settings.model] : []),
            ...(settings?.effort ? ['--effort', settings.effort] : []),
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--verbose',
            ...(onStream ? ['--include-partial-messages'] : []),
            '--permission-mode',
            settings?.permissionMode ?? permissionMode,
            ...(extraArgs ?? []),
            ...mcpArgs(mcpServers),
          ],
          { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] },
        ),
      };
    } catch (error) {
      watcher?.close();
      await notifyClose();
      throw error;
    }
  };
  const { activeWatcher, child } = await setup();
  const progress = onStream && textProgress(session.nativeId, onStream);
  const accepted = new Promise<Receipt>((resolve, reject) => {
    let acknowledged = false;
    let initialized = false;
    let checking = false;
    let changed = false;
    const check = async (failed?: boolean) => {
      if (!initialized || (acknowledged && failed === undefined)) return;
      if (checking && failed === undefined) {
        changed = true;
        return;
      }
      checking = true;
      try {
        const turn = await confirm(failed);
        if (turn) {
          acknowledged = true;
          activeWatcher.close();
          resolve(turnReceipt(session.nativeId, turn));
        }
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'session_not_found')) {
          activeWatcher.close();
          reject(error);
        }
      } finally {
        checking = false;
        if (changed && !acknowledged) {
          changed = false;
          void check();
        }
      }
    };
    onChange = () => {
      void check();
    };
    activeWatcher.on('error', (error) => {
      activeWatcher.close();
      reject(error);
    });
    const fail = () => {
      if (!acknowledged) {
        activeWatcher.close();
        reject(
          new PierError(
            'delivery_unknown',
            `${agentName(agent)} 未确认首条消息，请核对原会话。`,
            502,
          ),
        );
      }
    };
    let result: Result | undefined;
    child.once('error', () => {
      void notifyClose();
      fail();
    });
    child.once('close', async () => {
      try {
        // A fast CLI may exit while the first confirmation is still reading the input.
        if (result?.session_id === session.nativeId)
          await check(result.subtype !== 'success' || result.is_error === true);
        fail();
        if (
          !result ||
          result.session_id !== session.nativeId ||
          result.subtype !== 'success' ||
          result.is_error
        )
          progress?.publish({ type: 'interrupted' });
      } finally {
        void notifyClose();
      }
    });
    const lines = jsonLines(child.stdout);
    lines.on('data', (line: string) => {
      let row: Result;
      try {
        row = JSON.parse(line);
      } catch {
        return;
      }
      progress?.ingest(row);
      if (row.type === 'result') result = row;
      if (
        !acknowledged &&
        row.type === 'system' &&
        row.subtype === 'init' &&
        row.session_id === session.nativeId
      ) {
        initialized = true;
        void check();
      }
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(userFrame(session.nativeId, text, images, requestId));
  return accepted;
}

export async function forkClaude(
  { agent, executable, env, mcpServers, permissionMode, extraArgs, onQuotaEvent }: NativeLaunch,
  sourceSession: NativeSession,
  forkedNativeId: string,
  text: string,
  images: readonly ReplyImage[],
  confirm: (actualNativeId: string, failed?: boolean) => Promise<TurnSummary | undefined>,
  options: {
    settings?: ReplySettings;
    requestId?: string;
    onForkedId?(actualNativeId: string): void;
    onStream?(actualNativeId: string, event: NativeStreamUpdate): void;
    onClose?(): void | Promise<void>;
  } = {},
): Promise<Receipt> {
  const { settings, requestId, onForkedId, onStream, onClose } = options;
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the forked session');
  let watcher: ReturnType<typeof watch> | undefined;
  let closeNotified = false;
  const notifyClose = () => {
    if (closeNotified) return;
    closeNotified = true;
    return onClose?.();
  };
  let onChange = () => {};
  const setup = async () => {
    try {
      await mkdir(profile, { recursive: true, mode: 0o700 });
      watcher = watch(profile, { recursive: true }, () => onChange());
      return {
        activeWatcher: watcher,
        child: spawn(
          executable,
          [
            '--print',
            '--resume',
            sourceSession.nativeId,
            '--fork-session',
            '--session-id',
            forkedNativeId,
            ...(settings?.model ? ['--model', settings.model] : []),
            ...(settings?.effort ? ['--effort', settings.effort] : []),
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--verbose',
            ...(onStream ? ['--include-partial-messages'] : []),
            '--permission-mode',
            settings?.permissionMode ?? permissionMode,
            ...(extraArgs ?? []),
            ...mcpArgs(mcpServers),
          ],
          { cwd: sourceSession.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
        ),
      };
    } catch (error) {
      watcher?.close();
      await notifyClose();
      throw error;
    }
  };
  const { activeWatcher, child } = await setup();
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  let actualNativeId = forkedNativeId;
  let progress: ReturnType<typeof textProgress> | undefined;
  const ensureProgress = (id: string) => {
    if (!onStream) return undefined;
    if (!progress || actualNativeId !== id) {
      progress = textProgress(id, (update) => onStream(id, update));
    }
    return progress;
  };
  const accepted = new Promise<Receipt>((resolve, reject) => {
    let acknowledged = false;
    let initialized = false;
    let checking = false;
    let changed = false;
    let reportedId = false;
    const check = async (failed?: boolean) => {
      if (!initialized || (acknowledged && failed === undefined)) return;
      if (checking && failed === undefined) {
        changed = true;
        return;
      }
      checking = true;
      try {
        const turn = await confirm(actualNativeId, failed);
        if (turn) {
          acknowledged = true;
          activeWatcher.close();
          resolve({
            ...turnReceipt(actualNativeId, turn),
            ...(requestId && { clientMessageId: requestId }),
          });
        }
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'session_not_found')) {
          activeWatcher.close();
          reject(error);
        }
      } finally {
        checking = false;
        if (changed && !acknowledged) {
          changed = false;
          void check();
        }
      }
    };
    onChange = () => {
      void check();
    };
    activeWatcher.on('error', (error) => {
      activeWatcher.close();
      reject(error);
    });
    const fail = () => {
      if (!acknowledged) {
        activeWatcher.close();
        if (/not logged in|authentication|unauthorized/i.test(stderr)) {
          reject(
            new PierError(
              `${agent}_auth_required`,
              `${agentName(agent)} 未登录或目标模型通道认证失败，请检查配置后重试。`,
              422,
            ),
          );
          return;
        }
        reject(
          new PierError(
            'delivery_unknown',
            `${agentName(agent)} 未确认 Fork 会话及首条消息，请核对会话列表。`,
            502,
          ),
        );
      }
    };
    let result: Result | undefined;
    child.once('error', () => {
      void notifyClose();
      fail();
    });
    child.once('close', async () => {
      try {
        if (result?.session_id === actualNativeId)
          await check(result.subtype !== 'success' || result.is_error === true);
        if (
          !acknowledged &&
          result &&
          result.type === 'result' &&
          result.subtype === 'success' &&
          !result.is_error &&
          result.session_id &&
          result.session_id !== sourceSession.nativeId
        ) {
          actualNativeId = result.session_id;
          if (!reportedId) {
            reportedId = true;
            onForkedId?.(actualNativeId);
          }
          acknowledged = true;
          activeWatcher.close();
          resolve({
            nativeId: actualNativeId,
            ...(requestId && { clientMessageId: requestId }),
          });
          return;
        }
        fail();
        if (
          !result ||
          result.session_id !== actualNativeId ||
          result.subtype !== 'success' ||
          result.is_error
        )
          progress?.publish({ type: 'interrupted' });
      } finally {
        void notifyClose();
      }
    });
    const lines = jsonLines(child.stdout);
    lines.on('data', (line: string) => {
      let row: Result;
      try {
        row = JSON.parse(line);
        onQuotaEvent?.(row, actualNativeId);
      } catch {
        return;
      }
      if (
        row.type === 'system' &&
        row.subtype === 'init' &&
        row.session_id &&
        row.session_id !== sourceSession.nativeId
      ) {
        actualNativeId = row.session_id;
        if (!reportedId) {
          reportedId = true;
          onForkedId?.(actualNativeId);
        }
        initialized = true;
        void check();
      }
      ensureProgress(actualNativeId)?.ingest(row);
      if (row.type === 'result') result = row;
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(userFrame(forkedNativeId, text, images, requestId));
  return accepted;
}

export async function resumeClaude(
  { agent, executable, env, mcpServers, permissionMode, extraArgs, onQuotaEvent }: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[] = [],
  settings?: ReplySettings,
  create = false,
  confirm?: (failed?: boolean) => Promise<TurnSummary | undefined>,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  confirmDelivery?: (failed: boolean) => Promise<TurnSummary | undefined>,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  if (create) {
    if (!confirm) throw new Error('The native session confirmation is required');
    return startClaude(
      { agent, executable, env, mcpServers, permissionMode, extraArgs },
      session,
      text,
      images,
      confirm,
      settings,
      requestId,
      onStream,
      onClose,
    );
  }
  // The installed binary owns both inventory and resume, including auth and project settings.
  // No shell, fork, replacement session or alternate transport on failure.
  const command = resumeProcess(
    { agent, executable, env, mcpServers, permissionMode, extraArgs },
    session,
    settings,
    !!(images.length || requestId),
    !!onStream,
  );
  let stderr = '';
  let spawnCode: string | undefined;
  command.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  command.once('error', (error) => {
    spawnCode = 'code' in error ? String(error.code) : error.name;
  });
  command.stdin.on('error', () => {});
  const input =
    images.length || requestId ? userFrame(session.nativeId, text, images, requestId) : text;
  command.stdin.end(input);
  // The CLI also emits a structured result when the model turn fails and it exits
  // nonzero. A valid receipt is still more precise than a transport status.
  let result: Result | undefined;
  let malformed = false;
  let initialized: boolean | undefined;
  let exitCode: number | null | undefined;
  let exitSignal: NodeJS.Signals | null | undefined;
  let stderrCode: string | undefined;
  const progress = onStream && textProgress(session.nativeId, onStream);
  const publish = (event: NativeStreamUpdate) => progress?.publish(event);
  const lines = jsonLines(command.stdout);
  lines.on('data', (line: string) => {
    if (!line.trim()) return;
    try {
      const row: Result = JSON.parse(line);
      onQuotaEvent?.(row, session.nativeId);
      progress?.ingest(row);
      if (row.type === 'system' && row.subtype === 'init')
        initialized = row.session_id === session.nativeId;
      if (row.type === 'result') result = row;
    } catch {
      malformed = true;
    }
  });
  try {
    [exitCode, exitSignal] = (await once(command, 'close')) as [
      number | null,
      NodeJS.Signals | null,
    ];
  } catch {
    /* A valid native result is authoritative even if the process exits unsuccessfully. */
  }
  if (
    malformed ||
    !result ||
    result.session_id !== session.nativeId ||
    result.is_error ||
    result.subtype !== 'success'
  ) {
    const patterns: [RegExp, string][] = [
      [/unknown (?:option|argument)|unexpected (?:option|argument)/i, 'invalid_option'],
      [/no (?:conversation|session) found|session.{0,30}not found/i, 'session_not_found'],
      [/cannot be launched inside|nested.*session/i, 'nested_session'],
      [/permission denied|EACCES/i, 'permission_denied'],
      [/not logged in|authentication|unauthorized/i, 'authentication'],
      [/model.{0,40}(?:not found|invalid|unavailable)/i, 'model_unavailable'],
    ];
    stderrCode =
      patterns.find(([pattern]) => pattern.test(stderr))?.[1] ?? (stderr ? 'other' : 'empty');
    channel('ai-pier.claude.native').publish({
      agent,
      stage: 'resume',
      exitCode,
      exitSignal,
      spawnCode,
      initialized,
      malformed,
      resultType: result?.subtype,
      resultMatchesSession: result?.session_id === session.nativeId,
      stderrCode,
    });
  }
  // This native rejection occurs before an initialization event or a result can
  // acknowledge the user message. Do not misreport it as a mismatched receipt.
  if (initialized === undefined && !result && !malformed && stderrCode === 'authentication') {
    publish({ type: 'interrupted' });
    throw new PierError(
      `${agent}_auth_required`,
      `${agentName(agent)} 未登录或认证配置不可用，请检查该设备的原生客户端认证后重新发送`,
      422,
    );
  }
  if (malformed) {
    publish({ type: 'interrupted' });
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 未返回有效完成回执，请核对原会话后再操作`,
      502,
    );
  }
  return resultReceipt(result, agent, session.nativeId, publish, requestId, confirmDelivery);
}

function turnReceipt(nativeId: string, turn: TurnSummary): Receipt {
  return { nativeId, turnId: turn.id, ...(turn.status === 'failed' && { turnStatus: 'failed' }) };
}

async function resultReceipt(
  result: Result | undefined,
  agent: NativeLaunch['agent'],
  nativeId: string,
  publish: (update: NativeStreamUpdate) => void,
  requestId?: string,
  confirmDelivery?: (failed: boolean) => Promise<TurnSummary | undefined>,
): Promise<Receipt> {
  if (!result || result.type !== 'result' || result.session_id !== nativeId) {
    publish({ type: 'interrupted' });
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 回执未对应选中的原会话，请核对原会话`,
      502,
    );
  }
  const failed = result.subtype !== 'success' || result.is_error === true;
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

/** One native stdin writer; a matching result closes the turn but leaves the native session loaded. */
export function openNativeContinuation(
  launch: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  onClose: () => void,
) {
  const { nativeId } = session;
  const child = resumeProcess(launch, session, settings, true, true, true);
  const lines = jsonLines(child.stdout);
  let active:
    | {
        requestId: string;
        accepted: boolean;
        resolve: (row: Result | undefined) => void;
        ingest?: (row: unknown) => void;
      }
    | undefined;
  let closing = false;
  let initialized = false;
  let stderr = '';
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      closing = true;
      active?.resolve(undefined);
      active = undefined;
      onClose();
      resolve();
    });
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  child.on('error', () => {
    closing = true;
  });
  child.stdin.on('error', () => {
    closing = true;
    child.kill();
  });
  lines.on('data', (line: string) => {
    if (!line.trim() || !active || closing) return;
    let row: Result;
    try {
      row = JSON.parse(line);
    } catch {
      closing = true;
      child.kill();
      return;
    }
    launch.onQuotaEvent?.(row, nativeId);
    if (row.type === 'system' && row.subtype === 'init') {
      initialized = row.session_id === nativeId;
      if (!initialized) {
        closing = true;
        child.kill();
        return;
      }
    }
    if (row.type === 'user' && row.session_id === nativeId && row.uuid === active.requestId)
      active.accepted = true;
    active.ingest?.(row);
    if (row.type === 'result') {
      const success = row.subtype === 'success' && !row.is_error;
      active.resolve(success && !active.accepted ? undefined : row);
    }
  });
  async function close() {
    if (!closing) {
      closing = true;
      child.stdin.end();
    }
    const kill = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try {
      await closed;
    } finally {
      clearTimeout(kill);
    }
  }
  return {
    pid: child.pid,
    get ready() {
      return (
        initialized && !closing && !active && child.exitCode === null && child.signalCode === null
      );
    },
    close,
    async send(
      text: string,
      images: readonly ReplyImage[],
      requestId: string,
      onStream: ((event: NativeStreamUpdate) => void) | undefined,
      confirmDelivery: (failed: boolean) => Promise<TurnSummary | undefined>,
    ) {
      if (active || closing)
        throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
      const progress = onStream && textProgress(nativeId, onStream);
      const publish = (event: NativeStreamUpdate) => progress?.publish(event);
      try {
        const result = await new Promise<Result | undefined>((resolve) => {
          active = { requestId, accepted: false, resolve, ingest: progress?.ingest };
          child.stdin.write(userFrame(nativeId, text, images, requestId));
        });
        if (!result && !initialized && /not logged in|authentication|unauthorized/i.test(stderr))
          throw new PierError(
            launch.agent + '_auth_required',
            agentName(launch.agent) + ' 未登录或认证配置不可用。',
            422,
          );
        // A failed native turn can report its result before flushing the
        // transcript. Release the writer before checking durable delivery.
        if (!initialized || result?.subtype !== 'success' || result.is_error) await close();
        return await resultReceipt(
          result,
          launch.agent,
          nativeId,
          publish,
          requestId,
          confirmDelivery,
        );
      } catch (error) {
        await close();
        throw error;
      } finally {
        active = undefined;
      }
    },
  };
}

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
  user_message_uuid?: string;
  user_message_uuids?: string[];
  is_error?: boolean;
}
export type TurnOutcome = { ok: true } | { ok: false; interrupted: boolean };

function resultMatchesRequest(row: Result, requestId: string): boolean | undefined {
  const hasArray = Array.isArray(row.user_message_uuids);
  const hasSingle = typeof row.user_message_uuid === 'string';
  if (!hasArray && !hasSingle) return undefined;
  if (hasArray && row.user_message_uuids!.includes(requestId)) return true;
  if (hasSingle && row.user_message_uuid === requestId) return true;
  return false;
}

export interface ChildHandle {
  close(): Promise<void>;
}

function createChildHandle(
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

function turnOutcome(result: Result | undefined, nativeId: string): TurnOutcome {
  if (!result || result.session_id !== nativeId) return { ok: false, interrupted: true };
  return result.subtype === 'success' && !result.is_error
    ? { ok: true }
    : { ok: false, interrupted: false };
}

export interface NativeLaunch {
  agent: Agent;
  permissionMode: string;
  extraArgs?: readonly string[];
  executable: string;
  env: NodeJS.ProcessEnv;
  mcpServers?: Record<string, StdioMcpServer>;
  isClosed?(): boolean;
  onSpawn?(handle?: ChildHandle): void;
  onTurnEnd?(nativeId: string, outcome: TurnOutcome): void;
}

function mcpArgs(mcpServers: NativeLaunch['mcpServers']) {
  return mcpServers ? ['--mcp-config', JSON.stringify({ mcpServers })] : [];
}

function resumeProcess(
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

function endInitialTurn(
  launch: NativeLaunch,
  nativeId: string,
  requestId: string | undefined,
  result: Result | undefined,
  progress: ReturnType<typeof textProgress> | undefined,
) {
  const outcome = turnOutcome(result, nativeId);
  if (!outcome.ok)
    progress?.publish(
      !outcome.interrupted && requestId
        ? { type: 'turnFailed', turnId: requestId }
        : { type: 'interrupted' },
    );
  launch.onTurnEnd?.(nativeId, outcome);
}

async function startClaude(
  launch: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[],
  confirm: () => Promise<boolean>,
  settings?: ReplySettings,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const { agent, executable, env, mcpServers, permissionMode, extraArgs } = launch;
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the new session');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  if (launch.isClosed?.()) {
    throw new PierError('runtime_unavailable', `${agentName(agent)} 适配器已关闭。`, 503);
  }
  let onChange = () => {};
  const watcher = watch(profile, { recursive: true }, () => onChange());
  const child = spawn(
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
  );
  let closed = false;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  launch.onSpawn?.(createChildHandle(child, () => closed, exited));
  const progress = onStream && textProgress(session.nativeId, onStream);
  const accepted = new Promise<Receipt>((resolve, reject) => {
    let acknowledged = false;
    let initialized = false;
    let checking = false;
    let changed = false;
    const check = async () => {
      if (!initialized || acknowledged) return;
      if (checking) {
        changed = true;
        return;
      }
      checking = true;
      try {
        if (await confirm()) {
          acknowledged = true;
          watcher.close();
          resolve({ nativeId: session.nativeId });
        }
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'session_not_found')) {
          watcher.close();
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
    watcher.on('error', (error) => {
      watcher.close();
      reject(error);
    });
    const fail = () => {
      if (!acknowledged) {
        watcher.close();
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
    const onExit = () => {
      if (closed) return;
      closed = true;
      void Promise.resolve(onClose?.()).then(
        () => resolveExit(),
        () => resolveExit(),
      );
      fail();
      if (!result) endInitialTurn(launch, session.nativeId, requestId, undefined, progress);
    };
    child.on('error', onExit);
    child.once('close', onExit);
    const lines = jsonLines(child.stdout);
    lines.on('data', (line: string) => {
      let row: Result;
      try {
        row = JSON.parse(line);
      } catch {
        return;
      }
      progress?.ingest(row);
      if (row.type === 'result' && !result) {
        result = row;
        endInitialTurn(launch, session.nativeId, requestId, row, progress);
      }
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
  launch: NativeLaunch,
  sourceSession: NativeSession,
  forkedNativeId: string,
  text: string,
  images: readonly ReplyImage[],
  confirm: (actualNativeId: string) => Promise<boolean>,
  options: {
    settings?: ReplySettings;
    requestId?: string;
    onForkedId?(actualNativeId: string): void;
    onStream?(actualNativeId: string, event: NativeStreamUpdate): void;
    onClose?(): void | Promise<void>;
  } = {},
): Promise<Receipt> {
  const { agent, executable, env, mcpServers, permissionMode, extraArgs } = launch;
  const { settings, requestId, onForkedId, onStream, onClose } = options;
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the forked session');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  if (launch.isClosed?.()) {
    throw new PierError('runtime_unavailable', `${agentName(agent)} 适配器已关闭。`, 503);
  }
  let onChange = () => {};
  const watcher = watch(profile, { recursive: true }, () => onChange());
  const child = spawn(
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
  );
  let closed = false;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  launch.onSpawn?.(createChildHandle(child, () => closed, exited));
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
    const check = async () => {
      if (!initialized || acknowledged) return;
      if (checking) {
        changed = true;
        return;
      }
      checking = true;
      try {
        if (await confirm(actualNativeId)) {
          acknowledged = true;
          watcher.close();
          resolve({
            nativeId: actualNativeId,
            ...(requestId && { clientMessageId: requestId }),
          });
        }
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'session_not_found')) {
          watcher.close();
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
    watcher.on('error', (error) => {
      watcher.close();
      reject(error);
    });
    const fail = () => {
      if (!acknowledged) {
        watcher.close();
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
    const onExit = () => {
      if (closed) return;
      closed = true;
      void Promise.resolve(onClose?.()).then(
        () => resolveExit(),
        () => resolveExit(),
      );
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
          endInitialTurn(launch, actualNativeId, requestId, result, progress);
        }
        acknowledged = true;
        watcher.close();
        resolve({
          nativeId: actualNativeId,
          ...(requestId && { clientMessageId: requestId }),
        });
        return;
      }
      fail();
      if (!result || !reportedId)
        endInitialTurn(launch, actualNativeId, requestId, result, progress);
    };
    child.on('error', onExit);
    child.once('close', onExit);
    const lines = jsonLines(child.stdout);
    lines.on('data', (line: string) => {
      let row: Result;
      try {
        row = JSON.parse(line);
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
      if (row.type === 'result' && !result) {
        result = row;
        if (reportedId) endInitialTurn(launch, actualNativeId, requestId, row, progress);
      }
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(userFrame(forkedNativeId, text, images, requestId));
  return accepted;
}

export async function resumeClaude(
  launch: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[] = [],
  settings?: ReplySettings,
  create = false,
  confirm?: () => Promise<boolean>,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  confirmDelivery?: (requestId: string) => Promise<boolean>,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const { agent } = launch;
  if (create) {
    if (!confirm) throw new Error('The native session confirmation is required');
    return startClaude(
      launch,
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
    launch,
    session,
    settings,
    !!(images.length || requestId),
    !!onStream,
  );
  let closed = false;
  const finishClose = () => {
    if (closed) return;
    closed = true;
    void onClose?.();
  };
  command.once('close', finishClose);
  let stderr = '';
  let spawnCode: string | undefined;
  command.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  command.on('error', (error) => {
    spawnCode = 'code' in error ? String(error.code) : error.name;
    finishClose();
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

async function resultReceipt(
  result: Result | undefined,
  agent: NativeLaunch['agent'],
  nativeId: string,
  publish: (update: NativeStreamUpdate) => void,
  requestId?: string,
  confirmDelivery?: (requestId: string) => Promise<boolean>,
): Promise<Receipt> {
  if (!result || result.type !== 'result' || result.session_id !== nativeId) {
    publish({ type: 'interrupted' });
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 回执未对应选中的原会话，请核对原会话`,
      502,
    );
  }
  if (result.subtype !== 'success' || result.is_error) {
    let confirmed = false;
    if (requestId && confirmDelivery) {
      try {
        confirmed = await confirmDelivery(requestId);
      } catch (error) {
        channel('ai-pier.claude.native').publish({
          agent,
          stage: 'confirm-delivery',
          requestId,
          code: error instanceof PierError ? error.code : 'history_unavailable',
        });
      }
    }
    if (requestId && confirmed) {
      publish({ type: 'turnFailed', turnId: requestId });
      return { nativeId, turnId: requestId, turnStatus: 'failed' };
    }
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
  onClose: () => void | Promise<void>,
  hooks?: { onTurnEnd?(outcome: TurnOutcome & { requestId: string }): void | Promise<void> },
) {
  const { nativeId } = session;
  const child = resumeProcess(launch, session, settings, true, true, true);
  const lines = jsonLines(child.stdout);
  let active:
    | {
        requestId: string;
        accepted: boolean;
        resolve: (row: Result | 'accepted' | undefined) => void;
        progress?: ReturnType<typeof textProgress>;
      }
    | undefined;
  let closing = false;
  let initialized = false;
  let stderr = '';
  async function finish(result?: Result) {
    const turn = active;
    if (!turn) return;
    active = undefined;
    if (!turn.accepted) return turn.resolve(result);
    const outcome = turnOutcome(result, nativeId);
    if (!outcome.ok) {
      turn.progress?.publish(
        outcome.interrupted
          ? { type: 'interrupted' }
          : { type: 'turnFailed', turnId: turn.requestId },
      );
      await close();
    }
    await hooks?.onTurnEnd?.({ ...outcome, requestId: turn.requestId });
  }
  let settledClose = false;
  const closed = new Promise<void>((resolve) => {
    const onExit = () => {
      if (settledClose) return;
      settledClose = true;
      closing = true;
      void Promise.resolve(onClose()).then(
        () => resolve(),
        () => resolve(),
      );
      void finish();
    };
    child.once('close', onExit);
    child.on('error', onExit);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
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
    if (row.type === 'system' && row.subtype === 'init') {
      initialized = row.session_id === nativeId;
      if (!initialized) {
        closing = true;
        child.kill();
        return;
      }
      stderr = '';
    }
    if (
      initialized &&
      row.type === 'user' &&
      row.session_id === nativeId &&
      row.uuid === active.requestId
    ) {
      active.accepted = true;
      active.resolve('accepted');
    }
    active.progress?.ingest(row);
    if (row.type === 'result') {
      if (resultMatchesRequest(row, active.requestId) === false) return;
      void finish(row);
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
      confirmDelivery: (id: string) => Promise<boolean>,
    ) {
      if (active || closing)
        throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
      const progress = onStream && textProgress(nativeId, onStream);
      const publish = (event: NativeStreamUpdate) => progress?.publish(event);
      try {
        const result = await new Promise<Result | 'accepted' | undefined>((resolve) => {
          active = { requestId, accepted: false, resolve, progress };
          child.stdin.write(userFrame(nativeId, text, images, requestId));
        });
        if (result === 'accepted') return { nativeId, clientMessageId: requestId };
        if (!result && !initialized && /not logged in|authentication|unauthorized/i.test(stderr)) {
          publish({ type: 'interrupted' });
          throw new PierError(
            launch.agent + '_auth_required',
            agentName(launch.agent) + ' 未登录或认证配置不可用。',
            422,
          );
        }
        // A failed or un-replayed native turn can report its result before flushing
        // the transcript. Release the writer before verifying durable delivery.
        const outcome = turnOutcome(result, nativeId);
        const explicitlyMatched = result ? resultMatchesRequest(result, requestId) : undefined;
        if (!initialized || !outcome.ok || explicitlyMatched !== true) await close();
        if (outcome.ok && explicitlyMatched !== true) {
          let confirmed = false;
          try {
            confirmed = await confirmDelivery(requestId);
          } catch (error) {
            channel('ai-pier.claude.native').publish({
              agent: launch.agent,
              stage: 'confirm-delivery',
              requestId,
              code: error instanceof PierError ? error.code : 'history_unavailable',
            });
          }
          if (!confirmed) {
            publish({ type: 'interrupted' });
            throw new PierError(
              'delivery_unknown',
              `${agentName(launch.agent)} 未确认消息送达，请核对原会话`,
              502,
            );
          }
        }
        const receipt = await resultReceipt(
          result,
          launch.agent,
          nativeId,
          publish,
          requestId,
          confirmDelivery,
        );
        await hooks?.onTurnEnd?.({ ...outcome, requestId });
        return receipt;
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

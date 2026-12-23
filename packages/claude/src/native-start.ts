import { spawn, type ChildProcess } from 'node:child_process';
import { jsonLines } from './json-lines.ts';
import { mkdir } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import {
  createProjectWatcher,
  resolveProjectDirectory,
  toWatchFailure,
  type ProjectWatcher,
} from './project-watch.ts';
import {
  PierError,
  agentName,
  normalizeReplyEffortId,
  type NativeSession,
  type Receipt,
  type TurnSummary,
  type ReplyImage,
  type ReplySettings,
  type NativeStreamUpdate,
} from '@ai-pier/core';
import {
  createChildHandle,
  disallowedToolsArgs,
  reportNativeError,
  mcpArgs,
  textProgress,
  terminateChild,
  turnReceipt,
  userFrame,
  type Result,
  type NativeLaunch,
} from './native-process.ts';
const START_INIT_TIMEOUT_MS = 30_000;
export async function startClaude(
  launch: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[],
  confirm: (failed?: boolean) => Promise<TurnSummary | undefined>,
  settings?: ReplySettings,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const {
    agent,
    executable,
    env,
    mcpServers,
    permissionMode,
    extraArgs,
    onQuotaEvent,
    watchFactory,
  } = launch;
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the new session');
  const createWatcher = watchFactory ?? createProjectWatcher;
  let watcher: ProjectWatcher | undefined;
  let spawnedChild: ChildProcess | undefined;
  let earlyWatchError: unknown;
  let hasEarlyWatchError = false;
  let watchErrorHandler: ((error: unknown) => void) | undefined;
  let closeNotified = false;
  let closed = false;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const notifyClose = () => {
    if (closeNotified) return exited;
    closeNotified = true;
    closed = true;
    return Promise.resolve(onClose?.()).then(
      () => resolveExit(),
      (error) => {
        reportNativeError('release', error);
        resolveExit();
      },
    );
  };
  let onChange: (() => void) | undefined;
  const setup = async () => {
    try {
      // Transcripts land in exactly one project directory (<profile>/projects/<encoded cwd>).
      // Watch only that directory, never the whole profile recursively.
      const projectDir = await resolveProjectDirectory(profile, session.cwd);
      await mkdir(projectDir, { recursive: true, mode: 0o700 });
      if (launch.isClosed?.()) {
        throw new PierError('runtime_unavailable', `${agentName(agent)} 适配器已关闭。`, 503);
      }
      watcher = createWatcher(projectDir, () => onChange?.());
      watcher.on('error', (error) => {
        if (watchErrorHandler) watchErrorHandler(error);
        else {
          earlyWatchError = error;
          hasEarlyWatchError = true;
        }
      });
      const normalizedEffort = normalizeReplyEffortId(settings?.effort);
      const spawned = spawn(
        executable,
        [
          '--print',
          '--session-id',
          session.nativeId,
          ...(settings?.model ? ['--model', settings.model] : []),
          ...(normalizedEffort ? ['--effort', normalizedEffort] : []),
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
          ...disallowedToolsArgs(settings?.disallowedTools),
        ],
        { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      spawnedChild = spawned;
      launch.onSpawn?.(createChildHandle(spawned, () => closed, exited));
      return { activeWatcher: watcher, child: spawned };
    } catch (error) {
      watcher?.close();
      if (spawnedChild) await terminateChild(spawnedChild);
      await notifyClose();
      throw toWatchFailure(error);
    }
  };
  const { activeWatcher, child } = await setup();
  const progress = onStream && textProgress(session.nativeId, onStream);
  const accepted = new Promise<Receipt>((resolve, reject) => {
    let acknowledged = false;
    let initialized = false;
    let checking = false;
    let changed = false;
    let settled = false;
    let spawnErrorCode: string | undefined;
    let initTimer: NodeJS.Timeout | undefined;
    let initTimedOut = false;
    const clearInitTimer = () => {
      if (initTimer) {
        clearTimeout(initTimer);
        initTimer = undefined;
      }
    };
    // Single fatal settlement: close the watcher, reap the spawned process
    // (SIGTERM -> SIGKILL), and only then reject. This prevents a rejected
    // create from leaving an orphan CLI running the model.
    const settleFatal = (error: unknown) => {
      if (settled || acknowledged) return;
      settled = true;
      clearInitTimer();
      activeWatcher.close();
      void terminateChild(child).then(
        () => reject(error),
        (cause) => reject(new AggregateError([error, cause], 'Native process cleanup failed')),
      );
    };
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
          settleFatal(error);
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
    watchErrorHandler = (error) => settleFatal(toWatchFailure(error));
    if (hasEarlyWatchError) watchErrorHandler(earlyWatchError);
    const fail = () => {
      if (acknowledged || settled) return;
      clearInitTimer();
      // The executable never spawned: canonical missing-CLI signal, not a delivery doubt.
      if (spawnErrorCode === 'ENOENT') {
        settleFatal(
          new PierError(
            'cli_not_installed',
            `未检测到本机 ${agentName(agent)} CLI，安装后即可使用（或检查 PATH）。`,
            503,
            'warning',
          ),
        );
        return;
      }
      // No init frame means the CLI never became ready; the first frame cannot be
      // treated as delivered, so this is a start failure rather than delivery_unknown.
      if (!initialized || initTimedOut) {
        settleFatal(
          initTimedOut
            ? new PierError(
                'claude_init_timeout',
                `${agentName(agent)} 启动后长时间未完成初始化，请检查 CLI 状态后重试。`,
                504,
              )
            : new PierError(
                'claude_start_failed',
                `${agentName(agent)} 未能完成启动初始化，请检查 CLI 安装与登录状态后重试。`,
                503,
              ),
        );
        return;
      }
      settleFatal(
        new PierError(
          'delivery_unknown',
          `${agentName(agent)} 未确认首条消息，请核对原会话。`,
          502,
        ),
      );
    };
    let result: Result | undefined;
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error?.code;
      void notifyClose();
      fail();
    });
    child.once('close', async () => {
      clearInitTimer();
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
        onQuotaEvent?.(row, session.nativeId);
      } catch (error) {
        reportNativeError('start-frame', error);
        return;
      }
      progress?.ingest(row);
      if (row.type === 'result' && !result) {
        result = row;
      }
      if (
        !acknowledged &&
        row.type === 'system' &&
        row.subtype === 'init' &&
        row.session_id === session.nativeId
      ) {
        initialized = true;
        clearInitTimer();
        void check();
      }
    });
    initTimer = setTimeout(() => {
      if (initialized || acknowledged) return;
      initTimedOut = true;
      channel('ai-pier.claude.native').publish({
        agent,
        stage: 'init-timeout',
        timeoutMs: launch.initTimeoutMs ?? START_INIT_TIMEOUT_MS,
      });
      fail();
    }, launch.initTimeoutMs ?? START_INIT_TIMEOUT_MS);
    initTimer.unref?.();
  });
  child.stdin.on('error', (error) => reportNativeError('stdin', error));
  child.stdin.end(userFrame(session.nativeId, text, images, requestId));
  return accepted;
}

export async function forkClaude(
  launch: NativeLaunch,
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
  const {
    agent,
    executable,
    env,
    mcpServers,
    permissionMode,
    extraArgs,
    onQuotaEvent,
    watchFactory,
  } = launch;
  const { settings, requestId, onForkedId, onStream, onClose } = options;
  const profile = env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the forked session');
  const createWatcher = watchFactory ?? createProjectWatcher;
  let watcher: ProjectWatcher | undefined;
  let spawnedChild: ChildProcess | undefined;
  let earlyWatchError: unknown;
  let hasEarlyWatchError = false;
  let watchErrorHandler: ((error: unknown) => void) | undefined;
  let closeNotified = false;
  let closed = false;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const notifyClose = () => {
    if (closeNotified) return exited;
    closeNotified = true;
    closed = true;
    return Promise.resolve(onClose?.()).then(
      () => resolveExit(),
      (error) => {
        reportNativeError('release', error);
        resolveExit();
      },
    );
  };
  let onChange: (() => void) | undefined;
  const setup = async () => {
    try {
      const projectDir = await resolveProjectDirectory(profile, sourceSession.cwd);
      await mkdir(projectDir, { recursive: true, mode: 0o700 });
      if (launch.isClosed?.()) {
        throw new PierError('runtime_unavailable', `${agentName(agent)} 适配器已关闭。`, 503);
      }
      watcher = createWatcher(projectDir, () => onChange?.());
      watcher.on('error', (error) => {
        if (watchErrorHandler) watchErrorHandler(error);
        else {
          earlyWatchError = error;
          hasEarlyWatchError = true;
        }
      });
      const normalizedEffort = normalizeReplyEffortId(settings?.effort);
      const spawned = spawn(
        executable,
        [
          '--print',
          '--resume',
          sourceSession.nativeId,
          '--fork-session',
          '--session-id',
          forkedNativeId,
          ...(settings?.model ? ['--model', settings.model] : []),
          ...(normalizedEffort ? ['--effort', normalizedEffort] : []),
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
          ...disallowedToolsArgs(settings?.disallowedTools),
        ],
        { cwd: sourceSession.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      spawnedChild = spawned;
      launch.onSpawn?.(createChildHandle(spawned, () => closed, exited));
      return { activeWatcher: watcher, child: spawned };
    } catch (error) {
      watcher?.close();
      if (spawnedChild) await terminateChild(spawnedChild);
      await notifyClose();
      throw toWatchFailure(error);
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
    let settled = false;
    const settleFatal = (error: unknown) => {
      if (settled || acknowledged) return;
      settled = true;
      activeWatcher.close();
      void terminateChild(child).then(
        () => reject(error),
        (cause) => reject(new AggregateError([error, cause], 'Native process cleanup failed')),
      );
    };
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
          settleFatal(error);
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
    watchErrorHandler = (error) => settleFatal(toWatchFailure(error));
    if (hasEarlyWatchError) watchErrorHandler(earlyWatchError);
    const fail = () => {
      if (acknowledged || settled) return;
      if (/not logged in|authentication|unauthorized/i.test(stderr)) {
        settleFatal(
          new PierError(
            `${agent}_auth_required`,
            `${agentName(agent)} 未登录或目标模型通道认证失败，请检查配置后重试。`,
            422,
          ),
        );
        return;
      }
      settleFatal(
        new PierError(
          'delivery_unknown',
          `${agentName(agent)} 未确认 Fork 会话及首条消息，请核对会话列表。`,
          502,
        ),
      );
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
      } catch (error) {
        reportNativeError('start-frame', error);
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
      }
    });
  });
  child.stdin.on('error', (error) => reportNativeError('stdin', error));
  child.stdin.end(userFrame(forkedNativeId, text, images, requestId));
  return accepted;
}

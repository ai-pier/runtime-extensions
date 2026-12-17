import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { PierError } from '@ai-pier/core';

const diagnostics = channel('ai-pier.agy.transport');
const EXIT_DRAIN_MS = 250;
const STDERR_TAIL_CHARS = 2048;

export interface AgyRpc {
  readonly supportsFork?: boolean;
  readonly closed?: boolean;
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown>;
  notify?(method: string, params?: Record<string, unknown>): void;
  respond?(id: string | number, result: unknown): void;
  respondError?(id: string | number, code: number, message: string): void;
  observe?(listener: (frame: Record<string, unknown> | null) => void): () => void;
  close?(): Promise<void>;
}

export interface ConnectAgyOptions {
  profile: string;
  executable: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  skipPermissions?: boolean;
}

interface PendingCall {
  method: string;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer?: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

function mapRpcError(method: string, error: { code?: number; message?: string }) {
  const code = error.code;
  const message = error.message ?? '';
  if (code === -32000 || /authentication required/i.test(message)) {
    return new PierError(
      'agy_auth_required',
      'Agy CLI 未登录或凭据已失效，请先在本机执行 agy login。',
      503,
    );
  }
  if (code === -32002 || /session not found/i.test(message)) {
    return new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }
  if (code === -32601 && method === 'session/fork') {
    return new PierError(
      'fork_unavailable',
      '当前本机 Agy CLI 版本不支持原生 session/fork，请升级 agy CLI。',
      409,
    );
  }
  if (code === -32602) {
    return new PierError('invalid_request', `Agy CLI 拒绝了 ${method} 参数。`, 400);
  }
  return new PierError(
    'agy_protocol',
    `Agy CLI 执行 ${method} 失败${code !== undefined ? ` (${code})` : ''}。`,
    502,
  );
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error && error.code !== undefined) {
    return String(error.code);
  }
  if (error instanceof Error && error.name) return error.name;
  return fallback;
}

export async function connectAgy(
  options: ConnectAgyOptions,
  onClose?: () => void,
): Promise<AgyRpc> {
  const geminiDir = dirname(options.profile);
  const appDataDir = basename(options.profile);
  const args = [
    'acp',
    '--disable-telemetry',
    ...(options.skipPermissions ? ['--dangerously-skip-permissions'] : []),
    '--gemini-dir',
    geminiDir,
    '--app-data-dir',
    appDataDir,
  ];
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(options.executable, args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    diagnostics.publish({ stage: 'spawn', code: errorCodeOf(error, 'spawn_failed') });
    throw new PierError('agy_unavailable', '无法启动 Agy CLI ACP 服务。', 503);
  }

  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
  });

  // Guard stdin against unhandled async stream errors before spawn completes.
  const ignoreEarlyStdinError = () => {};
  child.stdin.on('error', ignoreEarlyStdinError);

  let exitInfo: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
  try {
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const cleanup = () => {
        child.off('spawn', onSpawn);
        child.off('error', onError);
        child.off('exit', onExit);
      };
      const onSpawn = () => {
        cleanup();
        resolveSpawn();
      };
      const onError = (error: NodeJS.ErrnoException) => {
        cleanup();
        rejectSpawn(error);
      };
      const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        exitInfo = { exitCode, signal };
        rejectSpawn(new Error(`Agy CLI exited before spawn (${exitCode ?? signal ?? 'unknown'})`));
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
      child.once('exit', onExit);
    });
  } catch (error) {
    const code = errorCodeOf(error, 'spawn_failed');
    diagnostics.publish({
      stage: 'spawn',
      code,
      ...(exitInfo && { exitCode: exitInfo.exitCode, signal: exitInfo.signal }),
    });
    if (code === 'ENOENT') {
      throw new PierError('agy_unavailable', '未找到 Agy CLI 可执行文件，请检查安装与 PATH。', 503);
    }
    throw new PierError('agy_unavailable', '无法启动 Agy CLI ACP 服务。', 503);
  }

  let nextId = 1;
  let closed = false;
  let exited = false;
  let closedNotified = false;
  let exitDrainTimer: NodeJS.Timeout | undefined;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, PendingCall>();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

  const isDead = () => closed || exited || child.exitCode !== null || child.signalCode !== null;

  const notifyClose = () => {
    if (closedNotified) return;
    closedNotified = true;
    closed = true;
    if (exitDrainTimer) {
      clearTimeout(exitDrainTimer);
      exitDrainTimer = undefined;
    }
    lines.close();
    for (const [id, call] of pending) {
      clearTimeout(call.timer);
      call.cleanupAbort?.();
      pending.delete(id);
      call.reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
    }
    for (const listener of [...observers]) {
      try {
        listener(null);
      } catch {
        // Ignore observer listener errors during teardown.
      }
    }
    onClose?.();
  };

  child.stdin.off('error', ignoreEarlyStdinError);
  child.stdin.on('error', (error) => {
    diagnostics.publish({ stage: 'stdin', code: errorCodeOf(error, 'stdin_error') });
    notifyClose();
  });
  child.once('error', (error) => {
    diagnostics.publish({ stage: 'process', code: errorCodeOf(error, 'process_error') });
    notifyClose();
  });
  child.once('exit', (exitCode, signal) => {
    exited = true;
    exitInfo = { exitCode, signal };
    diagnostics.publish({ stage: 'exit', exitCode, signal });
    if (!closedNotified && !exitDrainTimer) {
      // Allow buffered stdout frames to finish parsing before rejecting pending requests,
      // while ensuring a grandchild inheriting stdio cannot hold this transport open forever.
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = undefined;
        notifyClose();
      }, EXIT_DRAIN_MS);
      exitDrainTimer.unref();
    }
  });
  child.once('close', (exitCode, signal) => {
    exited = true;
    exitInfo ??= { exitCode, signal };
    diagnostics.publish({ stage: 'close', exitCode, signal });
    notifyClose();
  });
  lines.once('close', () => {
    notifyClose();
  });

  lines.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      diagnostics.publish({ stage: 'parse', code: 'invalid_json' });
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
    const record = frame as Record<string, unknown>;
    const hasMethod = typeof record.method === 'string';
    const hasId = typeof record.id === 'number' || typeof record.id === 'string';

    // Response to one of our outgoing client requests.
    if (!hasMethod && hasId && typeof record.id === 'number') {
      const call = pending.get(record.id);
      if (!call) return;
      pending.delete(record.id);
      clearTimeout(call.timer);
      call.cleanupAbort?.();
      if ('error' in record && record.error && typeof record.error === 'object') {
        call.reject(mapRpcError(call.method, record.error as { code?: number; message?: string }));
      } else {
        call.resolve(record.result);
      }
      return;
    }

    // Server notification or server-to-client request (e.g. session/request_permission).
    if (hasMethod) {
      for (const listener of [...observers]) {
        try {
          listener(record);
        } catch (error) {
          diagnostics.publish({
            stage: 'observer',
            method: record.method,
            code: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    }
  });

  function writeFrame(payload: Record<string, unknown>) {
    if (isDead() || child.stdin.destroyed || !child.stdin.writable) {
      notifyClose();
      throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
    }
    child.stdin.write(JSON.stringify(payload) + '\n', (error) => {
      if (error) {
        diagnostics.publish({ stage: 'stdin-write', code: errorCodeOf(error, 'write_error') });
        notifyClose();
      }
    });
  }

  function detectForkSupport(initResult: unknown): boolean | undefined {
    if (!initResult || typeof initResult !== 'object' || Array.isArray(initResult)) {
      return undefined;
    }
    const agentCaps = (initResult as Record<string, unknown>).agentCapabilities;
    if (!agentCaps || typeof agentCaps !== 'object' || Array.isArray(agentCaps)) {
      return undefined;
    }
    const caps = agentCaps as Record<string, unknown>;
    const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities;
    if (!sessionCaps || typeof sessionCaps !== 'object' || Array.isArray(sessionCaps)) {
      return undefined;
    }
    const forkCap = (sessionCaps as Record<string, unknown>).fork;
    return forkCap !== undefined && forkCap !== null && forkCap !== false;
  }

  let supportsFork: boolean | undefined;

  const rpc: AgyRpc = {
    get supportsFork() {
      return supportsFork;
    },
    get closed() {
      return isDead();
    },
    request(method, params = {}, reqOptions) {
      if (isDead()) {
        notifyClose();
        return Promise.reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const call: PendingCall = { method, resolve, reject };
        if (reqOptions?.timeoutMs && reqOptions.timeoutMs > 0) {
          call.timer = setTimeout(() => {
            if (!pending.delete(id)) return;
            call.cleanupAbort?.();
            reject(new PierError('agy_timeout', `Agy CLI ${method} 请求超时。`, 504));
          }, reqOptions.timeoutMs);
          call.timer.unref();
        }
        if (reqOptions?.signal) {
          if (reqOptions.signal.aborted) {
            clearTimeout(call.timer);
            reject(new PierError('agy_aborted', `Agy CLI ${method} 请求已取消。`, 499));
            return;
          }
          const onAbort = () => {
            if (!pending.delete(id)) return;
            clearTimeout(call.timer);
            reject(new PierError('agy_aborted', `Agy CLI ${method} 请求已取消。`, 499));
          };
          reqOptions.signal.addEventListener('abort', onAbort, { once: true });
          call.cleanupAbort = () => reqOptions.signal?.removeEventListener('abort', onAbort);
        }
        pending.set(id, call);
        try {
          writeFrame({ jsonrpc: '2.0', id, method, params });
        } catch (error) {
          pending.delete(id);
          clearTimeout(call.timer);
          call.cleanupAbort?.();
          reject(error);
        }
      });
    },
    notify(method, params = {}) {
      writeFrame({ jsonrpc: '2.0', method, params });
    },
    respond(id, result) {
      writeFrame({ jsonrpc: '2.0', id, result });
    },
    respondError(id, code, message) {
      writeFrame({ jsonrpc: '2.0', id, error: { code, message } });
    },
    observe(listener) {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    close() {
      if (closePromise) return closePromise;
      // Transition state and invoke onClose BEFORE awaiting child exit so concurrent callers
      // never acquire a closing transport during the graceful shutdown window.
      notifyClose();
      try {
        child.stdin.end();
      } catch {
        // Ignore close errors on already-closed stdin.
      }
      closePromise = new Promise<void>((resolveClose) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveClose();
          return;
        }
        let killTimer: NodeJS.Timeout | undefined;
        const done = () => {
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          child.off('exit', done);
          child.off('close', done);
          resolveClose();
        };
        const termTimer = setTimeout(() => {
          child.kill('SIGTERM');
          killTimer = setTimeout(() => {
            child.kill('SIGKILL');
            done();
          }, 1500);
          killTimer.unref();
        }, 1500);
        termTimer.unref();
        child.once('exit', done);
        child.once('close', done);
      });
      return closePromise;
    },
  };

  try {
    const initResult = await rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'ai-pier-agy', version: '0.1.0' },
      },
      { timeoutMs: 15_000 },
    );
    supportsFork = detectForkSupport(initResult);
    diagnostics.publish({ stage: 'connected' });
    return rpc;
  } catch (error) {
    await rpc.close?.();
    if (error instanceof PierError && error.code === 'agy_disconnected') {
      diagnostics.publish({
        stage: 'initialize',
        code: 'early_exit',
        ...(exitInfo && { exitCode: exitInfo.exitCode, signal: exitInfo.signal }),
        ...(stderrTail.trim() && { stderr: stderrTail.trim() }),
      });
      throw new PierError(
        'agy_unavailable',
        'Agy CLI ACP 服务启动后异常退出，请检查 agy CLI 状态。',
        503,
      );
    }
    throw error;
  }
}

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { PierError } from '@ai-pier/core';
import { jsonLines } from './json-lines.ts';
import {
  acpInitializeResult,
  acpSessionInitResult,
  decodeAcp,
  type AcpSessionInitResult,
} from './protocol.ts';

export interface AcpAgentCapabilities extends Record<string, unknown> {
  loadSession?: boolean;
  load_session?: boolean;
  listSessions?: boolean;
  list_sessions?: boolean;
  sessionCapabilities?: Record<string, unknown>;
  session_capabilities?: Record<string, unknown>;
  promptCapabilities?: Record<string, unknown>;
  mcpCapabilities?: Record<string, unknown> | false | null;
}

export interface NegotiatedAcpCapabilities {
  raw: AcpAgentCapabilities;
  supportsLoadSession: boolean;
  supportsListSessions: boolean;
  supportsForkSession: boolean;
  supportsResumeSession: boolean;
  supportsCloseSession: boolean;
  supportsNewSession: boolean;
  supportsImageInput: boolean;
  supportsStdioMcp: boolean;
  advertisedModes?: NonNullable<AcpSessionInitResult['modes']>;
}

export interface AcpRpc {
  readonly protocolVersion?: number;
  readonly agentCapabilities?: AcpAgentCapabilities;
  readonly capabilities?: NegotiatedAcpCapabilities;
  readonly agentInfo?: { name?: string; version?: string };
  readonly initializeResult?: AcpSessionInitResult;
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

interface RpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface ConnectAcpOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  clientCapabilities?: Record<string, unknown>;
  clientInfo?: { name: string; version: string };
  labels?: {
    name?: string;
    errorPrefix?: string;
    authHint?: string;
    diagnosticsChannel?: string;
    mapError?: (method: string, error: RpcError) => PierError | undefined;
  };
}

interface PendingCall {
  method: string;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer?: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

function isCapEnabled(value: unknown) {
  return value !== undefined && value !== null && value !== false;
}

function negotiateCapabilities(
  caps: AcpAgentCapabilities,
  modes: AcpSessionInitResult['modes'],
): NegotiatedAcpCapabilities {
  const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities;
  const promptCaps = caps.promptCapabilities;
  const mcpCaps = caps.mcpCapabilities;
  const advertisedModes =
    modes ??
    acpSessionInitResult.shape.modes.safeParse(
      Array.isArray(caps.modes) ? { availableModes: caps.modes } : caps.modes,
    ).data;
  return {
    raw: caps,
    supportsLoadSession:
      caps.loadSession === true || caps.load_session === true || isCapEnabled(sessionCaps?.load),
    supportsListSessions:
      isCapEnabled(sessionCaps?.list) || caps.listSessions === true || caps.list_sessions === true,
    supportsForkSession: isCapEnabled(sessionCaps?.fork),
    supportsResumeSession: isCapEnabled(sessionCaps?.resume),
    supportsCloseSession: isCapEnabled(sessionCaps?.close),
    supportsNewSession: sessionCaps?.new !== false,
    supportsImageInput: promptCaps?.image === true,
    supportsStdioMcp: mcpCaps != null && mcpCaps !== false && mcpCaps.stdio !== false,
    advertisedModes: advertisedModes ?? undefined,
  };
}

const nonSessionResourcePattern =
  /\b(working directory|directory|cwd|workspace|file|path|folder)\b/i;
const sessionMissingPattern =
  /\b(?:session\b[^.\n]*\b(?:not found|does not exist|missing)|unknown session|no such session)\b/i;

function mapSessionError(method: string, { code, message = '', data }: RpcError) {
  if (method !== 'session/load' && method !== 'session/resume') return;
  if (code === -32601 || /not supported|unsupported/i.test(message)) {
    return new PierError('session_resume_unavailable', '当前 ACP Agent 不支持恢复会话。', 409);
  }
  if (code === -32602) return;
  const hasNonSessionData =
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    ('path' in data || 'cwd' in data || 'directory' in data) &&
    !('sessionId' in data);
  if (nonSessionResourcePattern.test(message) || hasNonSessionData) {
    return new PierError('invalid_directory', '原会话的工作目录不可访问。', 409);
  }
  if (sessionMissingPattern.test(message)) {
    return new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }
}

const EXIT_DRAIN_MS = 250;
const STDERR_TAIL_CHARS = 2048;

function errorCodeOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error && error.code !== undefined) {
    return String(error.code);
  }
  if (error instanceof Error && error.name) return error.name;
  return fallback;
}

export async function connectAcp(
  options: ConnectAcpOptions,
  onClose?: () => void,
): Promise<AcpRpc> {
  const {
    name = 'Agent',
    errorPrefix = 'acp',
    authHint = `${name} 未登录或凭据已失效，请先在本机登录。`,
    diagnosticsChannel = 'ai-pier.acp.transport',
    mapError = mapSessionError,
  } = options.labels ?? {};
  const diagnostics = channel(diagnosticsChannel);
  // Labels such as "Gemini CLI" already carry the suffix; avoid "CLI CLI".
  const displayName = /cli$/i.test(name.trim()) ? name : `${name} CLI`;

  function mapRpcError(method: string, error: RpcError) {
    const { code, message = '' } = error;
    const mapped = mapError(method, error);
    if (mapped) return mapped;
    if (code === -32000 || /authentication required/i.test(message)) {
      return new PierError(`${errorPrefix}_auth_required`, authHint, 503);
    }
    if (code === -32002 || /session not found/i.test(message)) {
      return new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
    }
    if (code === -32602) {
      return new PierError('invalid_request', `${name} 拒绝了 ${method} 参数。`, 400);
    }
    return new PierError(
      `${errorPrefix}_protocol`,
      `${name} 执行 ${method} 失败${code !== undefined ? ` (${code})` : ''}。`,
      502,
    );
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(options.command, [...options.args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
  } catch (error) {
    diagnostics.publish({ stage: 'spawn', code: errorCodeOf(error, 'spawn_failed') });
    throw new PierError(`${errorPrefix}_unavailable`, `无法启动 ${name} ACP 服务。`, 503);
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
        rejectSpawn(new Error(`${name} exited before spawn (${exitCode ?? signal ?? 'unknown'})`));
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
      // Canonical optional-capability signal: catalog surfaces render this as a
      // gentle warning, while create/reply still fail with this clear code.
      throw new PierError(
        'cli_not_installed',
        `未检测到本机 ${displayName}，安装后即可使用（或检查 PATH）。`,
        503,
        'warning',
      );
    }
    throw new PierError(`${errorPrefix}_unavailable`, `无法启动 ${name} ACP 服务。`, 503);
  }

  let nextId = 1;
  let closed = false;
  let exited = false;
  let closedNotified = false;
  let exitDrainTimer: NodeJS.Timeout | undefined;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, PendingCall>();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();

  const lines = jsonLines(child.stdout);
  const isDead = () => closed || exited || child.exitCode !== null || child.signalCode !== null;

  const notifyClose = () => {
    if (closedNotified) return;
    closedNotified = true;
    closed = true;
    if (exitDrainTimer) {
      clearTimeout(exitDrainTimer);
      exitDrainTimer = undefined;
    }
    lines.destroy();
    for (const [id, call] of pending) {
      clearTimeout(call.timer);
      call.cleanupAbort?.();
      pending.delete(id);
      call.reject(new PierError(`${errorPrefix}_disconnected`, `${name} ACP 连接已关闭。`, 503));
    }
    for (const listener of [...observers]) {
      try {
        listener(null);
      } catch (error) {
        diagnostics.publish({
          stage: 'observer',
          code: error instanceof Error ? error.name : 'unknown',
        });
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
  lines.on('error', (error) => {
    diagnostics.publish({ stage: 'stdout-reader', code: errorCodeOf(error, 'reader_error') });
    notifyClose();
  });
  lines.on('data', (raw: string) => {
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
        call.reject(mapRpcError(call.method, record.error as RpcError));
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
      throw new PierError(`${errorPrefix}_disconnected`, `${name} ACP 连接已关闭。`, 503);
    }
    child.stdin.write(JSON.stringify(payload) + '\n', (error) => {
      if (error) {
        diagnostics.publish({ stage: 'stdin-write', code: errorCodeOf(error, 'write_error') });
        notifyClose();
      }
    });
  }

  const rpc: AcpRpc = {
    get closed() {
      return isDead();
    },
    request(method, params = {}, reqOptions) {
      if (isDead()) {
        notifyClose();
        return Promise.reject(
          new PierError(`${errorPrefix}_disconnected`, `${name} ACP 连接已关闭。`, 503),
        );
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const call: PendingCall = { method, resolve, reject };
        if (reqOptions?.timeoutMs && reqOptions.timeoutMs > 0) {
          call.timer = setTimeout(() => {
            if (!pending.delete(id)) return;
            call.cleanupAbort?.();
            reject(new PierError(`${errorPrefix}_timeout`, `${name} ${method} 请求超时。`, 504));
          }, reqOptions.timeoutMs);
          call.timer.unref();
        }
        if (reqOptions?.signal) {
          if (reqOptions.signal.aborted) {
            clearTimeout(call.timer);
            reject(new PierError(`${errorPrefix}_aborted`, `${name} ${method} 请求已取消。`, 499));
            return;
          }
          const onAbort = () => {
            if (!pending.delete(id)) return;
            clearTimeout(call.timer);
            reject(new PierError(`${errorPrefix}_aborted`, `${name} ${method} 请求已取消。`, 499));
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
        clientCapabilities: options.clientCapabilities ?? {},
        clientInfo: options.clientInfo ?? { name: 'ai-pier-acp', version: '0.1.0' },
      },
      { timeoutMs: 15_000 },
    );
    const init = decodeAcp(acpInitializeResult, initResult, 'initialize', {
      errorCode: `${errorPrefix}_protocol`,
      label: name,
    });
    const caps = init.agentCapabilities ?? {};
    const capabilities = negotiateCapabilities(caps, init.modes);
    const sessions = caps.sessionCapabilities ?? caps.session_capabilities;
    diagnostics.publish({ stage: 'connected' });
    return {
      ...rpc,
      get closed() {
        return isDead();
      },
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo ?? undefined,
      agentCapabilities: caps,
      capabilities,
      initializeResult: { ...init, modes: capabilities.advertisedModes },
      // Agents predating sessionCapabilities may still implement session/fork.
      supportsFork:
        sessions && typeof sessions === 'object' && !Array.isArray(sessions)
          ? capabilities.supportsForkSession
          : undefined,
    };
  } catch (error) {
    await rpc.close?.();
    if (error instanceof PierError && error.code === `${errorPrefix}_disconnected`) {
      diagnostics.publish({
        stage: 'initialize',
        code: 'early_exit',
        ...(exitInfo && { exitCode: exitInfo.exitCode, signal: exitInfo.signal }),
        ...(stderrTail.trim() && { stderr: stderrTail.trim() }),
      });
      throw new PierError(
        `${errorPrefix}_unavailable`,
        `${name} ACP 服务启动后异常退出，请检查 ${name} 状态。`,
        503,
      );
    }
    throw error;
  }
}

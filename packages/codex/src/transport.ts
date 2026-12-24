import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import WebSocket from 'ws';
import { JSONRPCClient } from 'json-rpc-2.0';
import { PierError } from '@ai-pier/core';
import { codexClientName } from './native-context.ts';
import { jsonLines } from './json-lines.ts';

export interface CodexRpc {
  /** Whether this connection opted in to experimental RPCs. */
  experimentalApi?: boolean;
  /** True when `connectCodex` fell back to `stdio://` because no control socket was present. */
  fallbackStdio?: boolean;
  /** Number of in-flight outbound JSON-RPC requests on this connection. */
  pendingRequestCount?(): number;
  /** Monotonic count of outbound JSON-RPC requests issued on this connection. */
  requestCount?(): number;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  observe?(listener: (frame: unknown) => void): () => void;
  openObserver?(disconnected: () => void): Promise<CodexRpc>;
  respond?(id: number | string, result: unknown): Promise<void>;
  close?(): Promise<void>;
}

export interface ConnectionOptions {
  home: string;
  executable: string;
  endpoint?: string;
  experimentalApi?: boolean;
  extraArgs?: readonly string[];
  extraEnv?: Readonly<Record<string, string>>;
  forceStdio?: boolean;
  /** Override per-request RPC timeout in ms (defaults to 30_000). */
  requestTimeoutMs?: number;
}

const TIMEOUT_MS = 30_000;
const STOP_KILL_MS = 2_000;
const DELIVERY_UNCERTAIN_METHODS = new Set([
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'thread/queue/add',
]);
/** Slow disk-walk or upstream network RPCs that must not evict on a single timeout. */
const SLOW_OR_NETWORK_METHODS = new Set(['account/rateLimits/read', 'thread/list']);
const DEAD_CONTROL_SOCKET_CODES = new Set([
  'ECONNREFUSED',
  'ENOENT',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
]);
const diagnostics = channel('ai-pier.codex.transport');

function isDeadControlSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && DEAD_CONTROL_SOCKET_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : '';
  return /socket hang up|opening handshake has timed out|ECONNREFUSED|ENOENT|ECONNRESET/i.test(
    message,
  );
}

/** JSON-RPC -32601 or a server-side "method not found" means this build/account lacks the quota RPC. */
export function isUnsupportedMethod(code: unknown, detail: string): boolean {
  return (
    code === -32601 || /method not found|unknown method|method .{0,40} not supported/i.test(detail)
  );
}

/** HTTP 429 or explicit rate-limit RPC detail means the quota read was throttled. */
export function isRateLimitedQuotaError(code: unknown, detail: string): boolean {
  return (
    code === 429 ||
    /(?:(?:http(?:\/\d(?:\.\d)?)?|status|code|error)(?:\s+(?:status|code))?[\s:=(\[#-]{1,4}429\b(?!\s*(?:ms|s|sec|secs|seconds|b|kb|mb)\b)|\b429\s+too\s+many\b|too many requests|rate[- ]?limit(?:ed|\s+exceeded))/i.test(
      detail,
    )
  );
}

/** Local RPC timeout or an upstream timeout reported over JSON-RPC. */
export function isTimeoutRpcError(code: unknown, detail: string): boolean {
  return (
    code === 408 ||
    code === 504 ||
    ((code === 0 || code == null) && /request timeout/i.test(detail)) ||
    /\b(?:timed?\s*out|timeout|deadline exceeded|etimedout)\b/i.test(detail)
  );
}

const SOCKS_PROXY_RE = /^\s*socks(?:4a?|5h?)?:\/\//i;
const PROXY_ENV_KEYS = new Set(['all_proxy', 'http_proxy', 'https_proxy']);

/**
 * Codex's built-in Rust HTTP client intercepts `socks*://` proxy env vars but
 * sends an HTTP CONNECT tunnel against the SOCKS port (`TunnelUnexpectedEof`).
 * Strip only `socks*://` entries from inherited env while keeping `http://`/`https://`
 * proxies, `NO_PROXY`, and caller-supplied `extraEnv` intact.
 */
export function sanitizeCodexChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (!PROXY_ENV_KEYS.has(key.toLowerCase())) continue;
    const value = env[key];
    if (typeof value === 'string' && SOCKS_PROXY_RE.test(value)) {
      delete env[key];
    }
  }
  return { ...env, CODEX_HOME: home, ...(extraEnv ?? {}) };
}

export async function controlSocketEndpoint(home: string): Promise<string | undefined> {
  const socket = join(home, 'app-server-control', 'app-server-control.sock');
  try {
    if (!(await stat(socket)).isSocket()) throw new Error('control path is not a Unix socket');
    return 'unix://' + (await realpath(socket));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function nativeEndpoint(options: ConnectionOptions) {
  if (options.forceStdio) return 'stdio://';
  if (options.endpoint) return options.endpoint;
  return (await controlSocketEndpoint(options.home)) ?? 'stdio://';
}

function websocketEndpoint(endpoint: string) {
  if (endpoint.startsWith('unix://')) {
    const socket = endpoint.slice('unix://'.length);
    if (isAbsolute(socket) && !socket.includes(':')) return 'ws+unix://' + socket + ':/';
  } else {
    const url = new URL(endpoint);
    if (
      url.protocol === 'ws:' &&
      ['127.0.0.1', '[::1]'].includes(url.hostname) &&
      !url.username &&
      !url.password
    )
      return url.href;
  }
  throw new PierError(
    'codex_endpoint',
    'Codex endpoint must be a local Unix socket or loopback WebSocket.',
    400,
  );
}

interface Wire {
  send(frame: string): Promise<void>;
  stop(force?: boolean): void | Promise<void>;
}

async function openWire(
  options: ConnectionOptions,
  endpoint: string,
  onFrame: (frame: string) => void,
  onEnd: () => void,
  pending: () => { method: string; threadId?: string }[],
): Promise<Wire> {
  if (endpoint === 'stdio://') {
    const child = spawn(
      options.executable,
      ['app-server', ...(options.extraArgs ?? []), '--listen', 'stdio://'],
      {
        env: sanitizeCodexChildEnv(process.env, options.home, options.extraEnv),
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const stopped = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
    });
    let stopStarted = false;
    function endStdio() {
      onEnd();
      void stop();
    }
    child.on('error', onEnd);
    child.on('close', onEnd);
    child.stdin.on('error', endStdio);
    child.stdout.on('error', endStdio);
    const lines = jsonLines(child.stdout);
    lines.on('data', onFrame);
    lines.on('error', endStdio);
    // Drain the final JSONL frame first. EOF ends the RPC channel even if the child still reads stdin.
    lines.once('end', endStdio);
    try {
      await once(child, 'spawn');
    } catch (error) {
      // Only a failed stdio spawn means the executable itself is missing.
      // ENOENT raised later (missing CODEX_HOME, a missing Unix socket) is a
      // transport/environment fault and must not be reported as a missing CLI.
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        throw new PierError(
          'cli_not_installed',
          '未检测到本机 Codex CLI，请运行 `npm i -g @openai/codex` 安装（或检查 PATH）。',
          503,
          'warning',
        );
      }
      throw error;
    }
    function stop() {
      if (stopStarted) return stopped;
      stopStarted = true;
      if (child.stdin.writable) child.stdin.end();
      child.kill('SIGTERM');
      // A native app-server that ignores SIGTERM must not pin close() forever.
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        lines.destroy();
        child.stdout.destroy();
        child.stdin.destroy();
      }, STOP_KILL_MS);
      killTimer.unref();
      void stopped.then(() => clearTimeout(killTimer));
      return stopped;
    }
    return {
      send: (frame) =>
        new Promise((resolve, reject) => {
          child.stdin.write(frame + '\n', (error) => (error ? reject(error) : resolve()));
        }),
      stop,
    };
  }
  const socket = new WebSocket(websocketEndpoint(endpoint), { handshakeTimeout: 5_000 });
  let opened = false;
  socket.on('message', (data) => {
    if (opened) onFrame(data.toString());
  });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    const onOpen = () => {
      opened = true;
      socket.off('error', onHandshakeError);
      socket.off('close', onHandshakeClose);
      resolveOpen();
    };
    const onHandshakeError = (error: Error) => {
      socket.off('open', onOpen);
      socket.off('close', onHandshakeClose);
      diagnostics.publish({
        stage: 'socket-error',
        code: 'code' in error ? error.code : error.name,
        pending: pending(),
      });
      // Prevent late secondary error events during terminate() from escaping unhandled.
      socket.on('error', () => {});
      socket.terminate();
      rejectOpen(error);
    };
    const onHandshakeClose = (code: number) => {
      socket.off('open', onOpen);
      socket.off('error', onHandshakeError);
      diagnostics.publish({ stage: 'socket-close', code });
      rejectOpen(
        Object.assign(new Error(`WebSocket closed before open (${code})`), {
          code: 'ECONNRESET',
        }),
      );
    };
    socket.once('open', onOpen);
    socket.once('error', onHandshakeError);
    socket.once('close', onHandshakeClose);
  });
  socket.on('error', (error) => {
    diagnostics.publish({
      stage: 'socket-error',
      code: 'code' in error ? error.code : error.name,
      pending: pending(),
    });
    onEnd();
  });
  socket.on('close', (code) => {
    diagnostics.publish({ stage: 'socket-close', code });
    onEnd();
  });
  return {
    send: (frame) =>
      new Promise((resolve, reject) =>
        socket.send(frame, (error) => (error ? reject(error) : resolve())),
      ),
    stop: (force = false) => {
      if (force) socket.terminate();
      else socket.close();
    },
  };
}

/** One initialized connection per adapter. Pending calls are never replayed after transport loss. */
export async function connectCodex(
  options: ConnectionOptions,
  disconnected: () => void,
): Promise<CodexRpc> {
  const requestTimeoutMs =
    options.requestTimeoutMs && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : TIMEOUT_MS;
  let wire: Wire | undefined;
  let ended = false;
  let protocolError = false;
  let inboundSeq = 0;
  let responseSeq = 0;
  let consecutiveSilentTimeouts = 0;
  let lastSilentTimeoutAt = 0;
  const requests = new Map<number, { method: string; threadId?: string }>();
  let requestNumber = 0;
  const observers = new Set<(frame: unknown) => void>();
  const client = new JSONRPCClient((message) => {
    if (ended || !wire) throw new Error('Codex transport is closed');
    // Codex uses JSON-RPC envelopes without a jsonrpc marker.
    const { jsonrpc: _version, ...native } = message;
    return wire.send(JSON.stringify(native));
  });
  const onEnd = () => {
    if (ended) return;
    ended = true;
    client.rejectAllPendingRequests(
      protocolError
        ? 'Codex transport received malformed JSON frame'
        : 'Codex transport disconnected',
    );
    for (const observer of observers) observer(null);
    observers.clear();
    disconnected();
  };
  const evictWedgedTransport = (method: string) => {
    if (ended) return;
    diagnostics.publish({
      stage: 'timeout-evict',
      method,
      consecutiveTimeouts: consecutiveSilentTimeouts,
    });
    onEnd();
    void wire?.stop(true);
  };
  const onFrame = (frame: string) => {
    try {
      const msg = JSON.parse(frame);
      if (msg && typeof msg.method === 'string') {
        inboundSeq += 1;
        consecutiveSilentTimeouts = 0;
        lastSilentTimeoutAt = 0;
        for (const observer of observers) observer(msg);
      } else if (
        msg &&
        msg.id !== undefined &&
        !msg.method &&
        ('result' in msg || 'error' in msg)
      ) {
        inboundSeq += 1;
        responseSeq += 1;
        consecutiveSilentTimeouts = 0;
        lastSilentTimeoutAt = 0;
        client.receive({ ...msg, jsonrpc: '2.0' });
      }
    } catch (error) {
      diagnostics.publish({
        stage: 'frame-processing',
        code: error instanceof Error ? error.name : 'unknown',
        ...(error && typeof error === 'object' && 'code' in error
          ? { nativeCode: String(error.code) }
          : {}),
      });
      protocolError = true;
      onEnd();
      void wire?.stop();
    }
  };
  const rpc: CodexRpc = {
    experimentalApi: options.experimentalApi,
    pendingRequestCount: () => requests.size,
    requestCount: () => requestNumber,
    async request(method, params) {
      if (ended)
        throw protocolError
          ? new PierError('codex_protocol', 'Codex app-server sent a malformed JSON frame.', 502)
          : new PierError('codex_disconnected', 'Codex app-server connection was closed.', 503);
      const request = ++requestNumber;
      const startedAt = performance.now();
      const startInboundSeq = inboundSeq;
      const startResponseSeq = responseSeq;
      requests.set(request, {
        method,
        ...(typeof params.threadId === 'string' && { threadId: params.threadId }),
      });
      try {
        return await client.timeout(requestTimeoutMs).request(method, params);
      } catch (error) {
        const code = (error as { code?: number }).code;
        const detail = error instanceof Error ? error.message : 'RPC failed';
        const isLocalTimeout =
          !ended && (code === 0 || code == null) && /request timeout/i.test(detail);
        const isWrite = DELIVERY_UNCERTAIN_METHODS.has(method);
        if (isLocalTimeout) {
          const silentDuringRequest = inboundSeq === startInboundSeq;
          const noResponseDuringRequest = responseSeq === startResponseSeq;
          const isSlowOrNetwork = SLOW_OR_NETWORK_METHODS.has(method);
          if (silentDuringRequest) {
            if (consecutiveSilentTimeouts === 0 || startedAt >= lastSilentTimeoutAt) {
              consecutiveSilentTimeouts += 1;
              lastSilentTimeoutAt = performance.now();
            }
          }
          let hasOtherInFlightWrite = false;
          for (const [reqId, entry] of requests) {
            if (reqId !== request && DELIVERY_UNCERTAIN_METHODS.has(entry.method)) {
              hasOtherInFlightWrite = true;
              break;
            }
          }
          // Non-initialize eviction requires complete transport silence during the timed-out
          // call and no other in-flight write RPC, so streaming turns, abandoned slow
          // thread/list scans, or concurrent slow reads never tear down a healthy process.
          const shouldEvict =
            method === 'initialize' ||
            (silentDuringRequest &&
              noResponseDuringRequest &&
              !hasOtherInFlightWrite &&
              ((!isWrite && !isSlowOrNetwork) || consecutiveSilentTimeouts >= 2));
          if (shouldEvict) evictWedgedTransport(method);
        }
        // json-rpc-2.0 uses code 0 for local disconnect, timeout and write errors.
        if (isWrite && (code === 0 || code == null)) {
          throw new PierError(
            'delivery_unknown',
            '提交操作后未收到 Codex 原生回执，请核对原会话',
            502,
          );
        }
        if (
          !isLocalTimeout &&
          (code === 0 || code == null) &&
          (ended || /transport is closed|websocket is not open/i.test(detail))
        ) {
          if (protocolError) {
            throw new PierError(
              'codex_protocol',
              'Codex app-server sent a malformed JSON frame.',
              502,
            );
          }
          throw new PierError('codex_disconnected', 'Codex app-server connection was closed.', 503);
        }
        if (method === 'account/rateLimits/read' && code === 429)
          throw new PierError(
            'quota_rate_limited',
            'Codex account quota read is rate limited.',
            429,
          );
        if (
          isLocalTimeout ||
          (method === 'account/rateLimits/read' &&
            (code === 408 || code === 504 || isTimeoutRpcError(code, detail)))
        ) {
          throw new PierError(
            'codex_timeout',
            `Codex ${method} timed out.`,
            504,
            undefined,
            typeof code === 'number' ? { rpcCode: code } : undefined,
          );
        }
        if (method === 'account/rateLimits/read' && isRateLimitedQuotaError(code, detail))
          throw new PierError(
            'quota_rate_limited',
            'Codex account quota read is rate limited.',
            429,
          );
        if (method === 'account/rateLimits/read' && isUnsupportedMethod(code, detail))
          throw new PierError(
            'quota_unsupported',
            'Codex app-server does not provide account quota reads on this account.',
            501,
          );
        if (
          method.startsWith('thread/queue/') &&
          (code === -32601 ||
            /unknown variant|method not found|user message queue is unavailable|not supported by the configured thread store|requires experimental/i.test(
              detail,
            ))
        )
          throw new PierError('queue_unavailable', '当前 Codex 实例不支持原生排队。', 409);
        if (
          method === 'thread/read' &&
          /thread not found|no rollout found|unknown thread/i.test(detail)
        ) {
          throw new PierError('session_not_found', '没有找到这段 Codex 会话。', 404);
        }
        if (method === 'thread/resume' && /already has an active writer/i.test(detail))
          throw new PierError(
            'codex_writer_busy',
            '原 Codex 客户端仍持有这段会话，请在那里继续。',
            409,
          );
        throw new PierError(
          'codex_rpc',
          `Codex ${method} failed (${code ?? 'transport'}): ${detail}`,
          502,
          undefined,
          typeof code === 'number' ? { rpcCode: code } : undefined,
        );
      } finally {
        requests.delete(request);
      }
    },
    observe(listener) {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    async respond(id, result) {
      if (!wire || ended) throw new PierError('codex_disconnected', '审批连接已关闭。', 503);
      await wire.send(JSON.stringify({ id, result }));
    },
    async close() {
      onEnd();
      await wire?.stop();
    },
  };
  try {
    const autoDiscovered = !options.forceStdio && !options.endpoint;
    let endpoint = await nativeEndpoint(options);
    if (endpoint === 'stdio://' && autoDiscovered) {
      rpc.fallbackStdio = true;
    }
    try {
      wire = await openWire(options, endpoint, onFrame, onEnd, () => [...requests.values()]);
    } catch (error) {
      if (autoDiscovered && endpoint !== 'stdio://' && isDeadControlSocketError(error)) {
        diagnostics.publish({
          stage: 'control-socket-fallback',
          code: (error as NodeJS.ErrnoException | null)?.code ?? 'unavailable',
        });
        endpoint = 'stdio://';
        rpc.fallbackStdio = true;
        wire = await openWire(options, endpoint, onFrame, onEnd, () => [...requests.values()]);
      } else {
        throw error;
      }
    }
    const hello = await rpc.request('initialize', {
      clientInfo: { name: codexClientName, version: '0.1.0' },
      ...(options.experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
    });
    const actual = (hello as { codexHome?: string })?.codexHome;
    if (!actual || (await realpath(actual)) !== (await realpath(options.home))) {
      throw new PierError(
        'codex_home_mismatch',
        'Codex app-server belongs to a different CODEX_HOME.',
        503,
      );
    }
    await wire.send(JSON.stringify({ method: 'initialized' }));
    if (endpoint !== 'stdio://') {
      rpc.openObserver = (onClose) => connectCodex({ ...options, endpoint }, onClose);
    }
    return rpc;
  } catch (error) {
    onEnd();
    await wire?.stop();
    if (error instanceof PierError) throw error;
    throw new PierError(
      'codex_unavailable',
      `无法连接本机 Codex：${(error as Error).message}`,
      503,
    );
  }
}

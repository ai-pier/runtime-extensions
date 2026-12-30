import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import split2 from 'split2';
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient, type JSONRPCID } from 'json-rpc-2.0';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import {
  dshInitializeResultSchema,
  dshPermissionRequestParamsSchema,
  dshPromptResultSchema,
  dshSessionListResultSchema,
  dshSessionNewResultSchema,
  dshSessionResumeResultSchema,
  dshSessionUpdateParamsSchema,
  dshSetConfigResultSchema,
  mapJsonRpcError,
  type DshAcpStdioMcpServer,
  type DshNegotiatedCapabilities,
  type DshPermissionRequestParams,
  type DshPermissionResponse,
  type DshSessionUpdateParams,
} from './acp-protocol.ts';
import { cliNotInstalledError } from './config.ts';

export {
  parseDshConfigOptions,
  stripConfigCurrentValues,
  toDshAcpMcpServers,
  type DshAcpStdioMcpServer,
  type DshConfigOption,
  type DshNegotiatedCapabilities,
  type DshPermissionRequestParams,
  type DshPermissionResponse,
  type DshSessionUpdateParams,
  type ParsedDshConfigCatalog,
} from './acp-protocol.ts';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;
const CLOSE_GRACE_MS = 1_500;

export interface DshAcpClientHandlers {
  onUpdate(params: DshSessionUpdateParams): void;
  onPermissionRequest(params: DshPermissionRequestParams): Promise<DshPermissionResponse>;
  onDisconnect(reason: string): void;
}

export interface DshAcpClientOptions {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  requestTimeoutMs?: number;
  handlers: DshAcpClientHandlers;
}

export class DshAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rpcClient: JSONRPCClient;
  private readonly rpc: JSONRPCServerAndClient;
  private readonly handlers: DshAcpClientHandlers;
  private readonly requestTimeoutMs: number;
  private readonly activeTimers = new Set<NodeJS.Timeout>();
  private readonly pendingIds = new Set<JSONRPCID>();
  private nextRequestId = 1;
  private closed = false;
  private disconnectedNotified = false;
  private closePromise: Promise<void> | undefined;
  private _capabilities: DshNegotiatedCapabilities = {
    protocolVersion: 1,
    supportsImageInput: false,
    supportsHttpMcp: false,
    supportsResume: true,
    supportsList: true,
    supportsClose: true,
    agentName: 'deepseek-harness-acp',
  };

  private constructor(
    child: ChildProcessWithoutNullStreams,
    handlers: DshAcpClientHandlers,
    requestTimeoutMs: number,
  ) {
    this.child = child;
    this.handlers = handlers;
    this.requestTimeoutMs = requestTimeoutMs;

    const server = new JSONRPCServer();
    server.addMethod('session/update', (rawParams: unknown) => {
      const parsed = dshSessionUpdateParamsSchema.safeParse(rawParams);
      if (parsed.success) this.handlers.onUpdate(parsed.data);
      return undefined;
    });
    server.addMethod('session/request_permission', async (rawParams: unknown) => {
      const parsed = dshPermissionRequestParamsSchema.safeParse(rawParams);
      if (!parsed.success) return { outcome: { outcome: 'cancelled' } };
      return this.handlers.onPermissionRequest(parsed.data);
    });

    this.rpcClient = new JSONRPCClient(
      (payload) => {
        if (this.closed || !this.child.stdin.writable) {
          return Promise.reject(
            new PierError('dsh_disconnected', 'DeepSeek Harness ACP 连接已关闭。', 503),
          );
        }
        return new Promise<void>((resolveWrite, rejectWrite) => {
          this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', (err) => {
            if (err) rejectWrite(new PierError('dsh_disconnected', 'ACP stdin closed.', 503));
            else resolveWrite();
          });
        });
      },
      () => this.nextRequestId++,
    );

    this.rpc = new JSONRPCServerAndClient(server, this.rpcClient);

    // Drain stderr without leaking raw subprocess stderr into caller-facing error messages.
    this.child.stderr.resume();

    const lineStream = this.child.stdout.pipe(split2());
    lineStream.on('data', (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame: unknown;
      try {
        frame = JSON.parse(trimmed);
      } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      if (frame && typeof frame === 'object') {
        const rec = frame as { id?: unknown; result?: unknown; error?: unknown };
        if (
          (rec.result !== undefined || rec.error !== undefined) &&
          (typeof rec.id === 'number' || typeof rec.id === 'string')
        ) {
          this.pendingIds.delete(rec.id);
        }
        void this.rpc
          .receiveAndSend(frame as Parameters<JSONRPCServerAndClient['receiveAndSend']>[0])
          .catch((error: unknown) => {
            if (!this.closed) {
              process.emitWarning(`DSH ACP receiveAndSend failed: ${String(error)}`, {
                code: 'DSH_ACP',
              });
            }
          });
      }
    });
    lineStream.on('error', () => {
      this.handleDisconnect('stdout_stream_error');
    });

    this.child.stdin.on('error', () => {
      this.handleDisconnect('stdin_stream_error');
    });
    this.child.once('error', (error: NodeJS.ErrnoException) => {
      this.handleDisconnect(`process_error:${error.code ?? 'unknown'}`);
    });
    this.child.once('exit', (code, signal) => {
      const summary = code !== null ? `exit_code:${code}` : `signal:${signal ?? 'unknown'}`;
      this.handleDisconnect(summary);
    });
  }

  get capabilities(): DshNegotiatedCapabilities {
    return this._capabilities;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get pendingRequestCount(): number {
    return this.pendingIds.size;
  }

  get activeTimerCount(): number {
    return this.activeTimers.size;
  }

  static async connect(options: DshAcpClientOptions): Promise<DshAcpClient> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, [...options.args], {
        cwd: options.cwd ?? process.cwd(),
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'ENOENT') throw cliNotInstalledError();
      if (code === 'EACCES' || code === 'EPERM') {
        throw new PierError(
          'dsh_unavailable',
          'DeepSeek Harness 可执行文件缺少执行权限，请检查权限配置。',
          503,
        );
      }
      throw new PierError('dsh_unavailable', '无法启动 DeepSeek Harness ACP 服务。', 503);
    }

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
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        rejectSpawn(new Error(`startup_exit:${code ?? signal ?? 'unknown'}`));
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
      child.once('exit', onExit);
    }).catch((error: unknown) => {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'ENOENT') throw cliNotInstalledError();
      if (code === 'EACCES' || code === 'EPERM') {
        throw new PierError(
          'dsh_unavailable',
          'DeepSeek Harness 可执行文件缺少执行权限，请检查权限配置。',
          503,
        );
      }
      const msg = error instanceof Error ? error.message : '';
      if (msg.startsWith('startup_exit:')) {
        const detail = msg.slice('startup_exit:'.length);
        throw new PierError(
          'dsh_unavailable',
          `DeepSeek Harness ACP 启动异常退出（${detail}），请检查本机 dsh 安装与登录状态。`,
          503,
        );
      }
      throw new PierError('dsh_unavailable', '无法启动 DeepSeek Harness ACP 服务。', 503);
    });

    const instance = new DshAcpClient(
      child,
      options.handlers,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    try {
      await instance.initialize();
      return instance;
    } catch (error) {
      await instance.close();
      throw error;
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.disconnectedNotified) return;
    this.disconnectedNotified = true;
    this.closed = true;
    for (const timer of this.activeTimers) clearTimeout(timer);
    this.activeTimers.clear();
    this.pendingIds.clear();
    this.rpc.rejectAllPendingRequests(`DeepSeek Harness ACP disconnected (${reason})`);
    this.handlers.onDisconnect(reason);
  }

  async request<T>(
    method: string,
    params: Record<string, unknown>,
    schema: z.ZodType<T>,
    options?: { timeoutMs?: number; onAssignedId?: (id: JSONRPCID) => void },
  ): Promise<T> {
    if (this.closed) {
      throw new PierError('dsh_disconnected', 'DeepSeek Harness ACP 连接已关闭。', 503);
    }
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const assignedId = this.nextRequestId;
    this.pendingIds.add(assignedId);
    options?.onAssignedId?.(assignedId);

    let timer: NodeJS.Timeout | undefined;
    try {
      const raw = await new Promise<unknown>((resolveReq, rejectReq) => {
        timer = setTimeout(() => {
          this.pendingIds.delete(assignedId);
          // Evict the timed-out request from json-rpc-2.0's internal idToResolveMap as well.
          this.rpcClient.receive({
            jsonrpc: '2.0',
            id: assignedId,
            error: { code: -32001, message: 'request_timeout' },
          });
          rejectReq(new PierError('request_timeout', `DeepSeek Harness ${method} 请求超时。`, 504));
        }, timeoutMs);
        timer.unref();
        this.activeTimers.add(timer);
        Promise.resolve(this.rpc.request(method, params)).then(resolveReq, rejectReq);
      });
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        const invalidId = parsed.error.issues.some((i) => i.message === 'invalid nativeId format');
        if (invalidId) {
          throw new PierError('invalid_native_id', 'DeepSeek Harness 返回了非法会话标识。', 502);
        }
        throw new PierError(
          'dsh_protocol',
          `DeepSeek Harness 返回了无法识别的 ${method} 响应。`,
          502,
        );
      }
      return parsed.data;
    } catch (error) {
      throw mapJsonRpcError(method, error);
    } finally {
      this.pendingIds.delete(assignedId);
      if (timer) {
        clearTimeout(timer);
        this.activeTimers.delete(timer);
      }
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    this.rpc.notify(method, params);
  }

  private async initialize(): Promise<void> {
    const res = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'ai-pier-runtime-dsh', version: '0.1.0' },
      },
      dshInitializeResultSchema,
    );
    const caps = res.agentCapabilities;
    this._capabilities = {
      protocolVersion: res.protocolVersion ?? 1,
      supportsImageInput: caps?.promptCapabilities?.image === true,
      supportsHttpMcp: caps?.mcpCapabilities?.http === true,
      supportsResume: caps?.sessionCapabilities?.resume !== undefined,
      supportsList: caps?.sessionCapabilities?.list !== undefined,
      supportsClose: caps?.sessionCapabilities?.close !== undefined,
      agentName: res.agentInfo?.name ?? 'deepseek-harness-acp',
      ...(res.agentInfo?.version && { agentVersion: res.agentInfo.version }),
    };
  }

  newSession(cwd: string, mcpServers: readonly DshAcpStdioMcpServer[]) {
    return this.request('session/new', { cwd, mcpServers }, dshSessionNewResultSchema);
  }

  resumeSession(sessionId: string, cwd: string, mcpServers: readonly DshAcpStdioMcpServer[]) {
    return this.request(
      'session/resume',
      { sessionId, cwd, mcpServers },
      dshSessionResumeResultSchema,
    );
  }

  listSessions(cwd?: string, cursor?: string) {
    return this.request(
      'session/list',
      { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) },
      dshSessionListResultSchema,
    );
  }

  setConfigOption(sessionId: string, configId: 'model' | 'reasoning_effort', value: string) {
    return this.request(
      'session/set_config_option',
      { sessionId, configId, value },
      dshSetConfigResultSchema,
    );
  }

  prompt(
    sessionId: string,
    blocks: readonly Record<string, unknown>[],
    onAssignedId?: (id: JSONRPCID) => void,
  ) {
    return this.request('session/prompt', { sessionId, prompt: blocks }, dshPromptResultSchema, {
      timeoutMs: PROMPT_TIMEOUT_MS,
      onAssignedId,
    });
  }

  cancelSession(sessionId: string, requestId?: JSONRPCID): void {
    this.notify('session/cancel', { sessionId });
    if (requestId !== undefined) this.notify('$/cancel_request', { id: requestId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (this.closed) return;
    await this.request('session/close', { sessionId }, z.record(z.string(), z.unknown()), {
      timeoutMs: 3_000,
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      const wasOpen = !this.closed;
      this.closed = true;
      for (const timer of this.activeTimers) clearTimeout(timer);
      this.activeTimers.clear();
      this.pendingIds.clear();
      this.rpc.rejectAllPendingRequests('DeepSeek Harness ACP client closing');
      if (wasOpen && this.child.stdin.writable) this.child.stdin.end();
      if (this.child.exitCode === null && this.child.signalCode === null) {
        await new Promise<void>((resolveExit) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(termTimer);
            clearTimeout(killTimer);
            this.child.off('exit', finish);
            resolveExit();
          };
          this.child.once('exit', finish);
          const termTimer = setTimeout(() => {
            if (this.child.exitCode === null && this.child.signalCode === null) {
              this.child.kill('SIGTERM');
            }
          }, 200);
          const killTimer = setTimeout(() => {
            if (this.child.exitCode === null && this.child.signalCode === null) {
              this.child.kill('SIGKILL');
            }
            finish();
          }, CLOSE_GRACE_MS);
          termTimer.unref();
          killTimer.unref();
        });
      }
      this.handleDisconnect('client_closed');
    })();
    return this.closePromise;
  }
}

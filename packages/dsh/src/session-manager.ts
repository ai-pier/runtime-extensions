import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Approval,
  type Decision,
  type NativeChange,
  type NativeStreamUpdate,
  type PierMcpAccess,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type SessionMcpProvider,
  type SessionMcpScope,
} from '@ai-pier/core';
import {
  DshAcpClient,
  parseDshConfigOptions,
  stripConfigCurrentValues,
  toDshAcpMcpServers,
  type DshAcpStdioMcpServer,
  type DshConfigOption,
} from './acp-client.ts';
import { assertValidDshNativeId, type DshConfig } from './config.ts';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DshIdleReaper,
  interruptActiveTurn,
  ReapingClientTracker,
  reapQuiescentClient,
  teardownLiveSessions,
} from './idle-reaper.ts';
import {
  applyApprovalDecision,
  applyLiveSettings,
  assertSupportedStaticSettings,
  currentModelWireValue,
  disconnectAllLiveSessions,
  enqueuePermissionRequest,
  formatPromptBlocks,
  prevalidateCreateSettings,
  probeDshModelsIsolated,
  settlePromptError,
  settlePromptSuccess,
  validateWorkingDirectory,
} from './live-controls.ts';
import {
  allocateNextLiveTurn,
  applyLiveSessionUpdate,
  createLiveTurnState,
  mergeColdAndLive,
  type LiveSessionState,
} from './live-projection.ts';
import type { DshTranscriptSnapshot } from './transcript.ts';

export class DshSessionManager {
  private readonly config: DshConfig;
  private readonly mcp?: SessionMcpProvider;
  private readonly publish: (change: NativeChange) => void;
  private readonly observerId = randomUUID();
  private readonly sessions = new Map<string, LiveSessionState>();
  private readonly activatingBySession = new Map<string, Promise<void>>();
  private client?: DshAcpClient;
  private connecting?: Promise<DshAcpClient>;
  private lastKnownSupportsImageInput = false;
  private readonly reapTracker = new ReapingClientTracker();
  private readonly idleReaper: DshIdleReaper;
  /** Default create-time model/effort catalog (never overwritten by per-session model switches). */
  private defaultCreateCatalogOptions?: DshConfigOption[];
  /** Per-model stripped config options keyed by wire value to isolate model-specific effort sets. */
  private readonly catalogByModelWireValue = new Map<string, DshConfigOption[]>();
  private closed = false;

  constructor(options: {
    config: DshConfig;
    mcp?: SessionMcpProvider;
    publish: (change: NativeChange) => void;
  }) {
    this.config = options.config;
    this.mcp = options.mcp;
    this.publish = options.publish;
    this.idleReaper = new DshIdleReaper({
      timeoutMs: options.config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      canReap: () => this.canReapIdleClient(),
      onReap: () => this.reapIdleClient(),
    });
  }

  private canReapIdleClient(): boolean {
    if (this.closed || this.connecting || this.activatingBySession.size > 0) return false;
    if (!this.client || this.client.isClosed || this.client.pendingRequestCount > 0) return false;
    for (const s of this.sessions.values()) {
      if (s.busy || s.activeTurn) return false;
    }
    return true;
  }

  private reapIdleClient(): Promise<void> {
    const client = this.client;
    if (!client || client.isClosed || !this.canReapIdleClient()) return Promise.resolve();
    this.client = undefined;
    return this.reapTracker.track(client, reapQuiescentClient(client, this.sessions.values()));
  }

  get supportsImageInput(): boolean {
    return this.client && !this.client.isClosed
      ? this.client.capabilities.supportsImageInput === true
      : this.lastKnownSupportsImageInput;
  }

  get supportsPierMcp(): boolean {
    return Boolean(this.mcp);
  }

  get pendingRequestCount(): number {
    return this.client?.pendingRequestCount ?? 0;
  }

  get activeTimerCount(): number {
    return this.client?.activeTimerCount ?? 0;
  }

  get hasActiveClient(): boolean {
    return Boolean(this.client && !this.client.isClosed);
  }

  getSession(nativeId: string): LiveSessionState | undefined {
    return this.sessions.get(nativeId);
  }

  listLiveSessions(): LiveSessionState[] {
    return [...this.sessions.values()];
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PierError('dsh_disconnected', 'DeepSeek Harness 适配器已关闭。', 503);
    }
  }

  private recordDefaultCatalogTemplate(options: readonly DshConfigOption[] | undefined): void {
    const stripped = stripConfigCurrentValues(options);
    if (!stripped) return;
    this.defaultCreateCatalogOptions = stripped;
    const wire = currentModelWireValue(options);
    if (wire) this.catalogByModelWireValue.set(wire, stripped);
  }

  private recordModelCatalogTemplate(
    modelWireValue: string | undefined,
    options: readonly DshConfigOption[] | undefined,
  ): void {
    const stripped = stripConfigCurrentValues(options);
    if (stripped && modelWireValue) this.catalogByModelWireValue.set(modelWireValue, stripped);
  }

  private async ensureClient(cwd?: string): Promise<DshAcpClient> {
    this.assertOpen();
    this.idleReaper.cancel();
    if (this.client && !this.client.isClosed) return this.client;
    if (!this.connecting) {
      let boundClient: DshAcpClient | undefined;
      this.connecting = DshAcpClient.connect({
        command: this.config.command,
        args: this.config.args,
        env: this.config.childEnv,
        cwd,
        requestTimeoutMs: this.config.requestTimeoutMs,
        handlers: {
          onUpdate: (params) => {
            if (!boundClient || this.client !== boundClient) return;
            const session = this.sessions.get(params.sessionId);
            if (!session) return;
            applyLiveSessionUpdate(session, params, this.observerId, this.publish, (opts) => {
              this.recordModelCatalogTemplate(currentModelWireValue(opts), opts);
            });
          },
          onPermissionRequest: (params) => {
            if (!boundClient || this.client !== boundClient) {
              return Promise.resolve({ outcome: { outcome: 'cancelled' } });
            }
            return enqueuePermissionRequest(
              this.sessions.get(params.sessionId),
              params,
              this.publish,
            );
          },
          onDisconnect: (reason) => {
            if (boundClient && this.reapTracker.isReaping(boundClient)) return;
            if (boundClient && this.client && this.client !== boundClient) return;
            this.client = undefined;
            this.activatingBySession.clear();
            this.idleReaper.cancel();
            disconnectAllLiveSessions(this.sessions.values(), this.publish, reason);
          },
        },
      })
        .then((connected) => {
          boundClient = connected;
          this.client = connected;
          this.lastKnownSupportsImageInput = connected.capabilities.supportsImageInput === true;
          this.connecting = undefined;
          return connected;
        })
        .catch((error) => {
          this.connecting = undefined;
          throw error;
        });
    }
    return this.connecting;
  }

  private mcpServersFor(
    access: PierMcpAccess | undefined,
    scope?: SessionMcpScope,
  ): DshAcpStdioMcpServer[] {
    if (!access) return [];
    if (!this.mcp) {
      throw new PierError(
        'pier_mcp_unavailable',
        '当前 DeepSeek Harness 实例未启用 Pier MCP。',
        409,
      );
    }
    return toDshAcpMcpServers(this.mcp.servers(access, scope));
  }

  async createModels(cwd: string): Promise<ReplyModels> {
    this.assertOpen();
    if (this.defaultCreateCatalogOptions) {
      const parsed = parseDshConfigOptions(
        this.defaultCreateCatalogOptions,
        this.supportsImageInput,
      );
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    await validateWorkingDirectory(cwd);
    return probeDshModelsIsolated(this.config, cwd, (opts) =>
      this.recordDefaultCatalogTemplate(opts),
    );
  }

  private async ensureSessionActivated(
    client: DshAcpClient,
    session: LiveSessionState,
  ): Promise<void> {
    if (session.activatedOnClient) return;
    const inflight = this.activatingBySession.get(session.nativeId);
    if (inflight) {
      await inflight;
      return;
    }
    const promise = (async () => {
      if (!session.cwd) {
        throw new PierError('session_resume_unavailable', '会话缺少工作目录，无法恢复。', 409);
      }
      const mcpServers = this.mcpServersFor(this.mcp?.access(session.nativeId), {
        nativeId: session.nativeId,
      });
      const resumed = await client.resumeSession(session.nativeId, session.cwd, mcpServers);
      session.activatedOnClient = true;
      session.configOptions = resumed.configOptions;
      this.recordModelCatalogTemplate(
        currentModelWireValue(resumed.configOptions),
        resumed.configOptions,
      );
    })();
    this.activatingBySession.set(session.nativeId, promise);
    try {
      await promise;
    } finally {
      if (this.activatingBySession.get(session.nativeId) === promise) {
        this.activatingBySession.delete(session.nativeId);
      }
    }
  }

  async replyModels(nativeId: string, cwd: string, title = ''): Promise<ReplyModels> {
    this.assertOpen();
    assertValidDshNativeId(nativeId);
    const live = this.sessions.get(nativeId);
    if (live?.configOptions) {
      const parsed = parseDshConfigOptions(live.configOptions, this.supportsImageInput);
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    const client = await this.ensureClient(cwd || undefined);
    const entry = this.upsertLiveSession(nativeId, cwd, title);
    try {
      await this.ensureSessionActivated(client, entry);
      const parsed = parseDshConfigOptions(
        entry.configOptions,
        client.capabilities.supportsImageInput,
      );
      if (parsed.replyModels.models.length === 0) {
        throw new PierError(
          'reply_settings_unavailable',
          'DeepSeek Harness 未返回可用模型列表。',
          409,
        );
      }
      return parsed.replyModels;
    } finally {
      this.idleReaper.schedule();
    }
  }

  private upsertLiveSession(nativeId: string, cwd: string, title: string): LiveSessionState {
    let existing = this.sessions.get(nativeId);
    if (!existing) {
      const now = new Date().toISOString();
      existing = {
        nativeId,
        cwd,
        title,
        updatedAt: now,
        recencyAt: now,
        activatedOnClient: false,
        busy: false,
        consumedColdTurnCount: 0,
        completedTurns: [],
      };
      this.sessions.set(nativeId, existing);
    } else {
      if (cwd) existing.cwd = cwd;
      if (title && !existing.title) existing.title = title;
    }
    return existing;
  }

  private async runPrompt(
    client: DshAcpClient,
    session: LiveSessionState,
    text: string,
    images: readonly ReplyImage[],
    settings: ReplySettings | undefined,
    coldTurnIndexBeforeStart: number,
    persistedMaxTurnNumber: number,
    hasColdStorage: boolean,
    requestId?: string,
  ): Promise<Receipt> {
    const blocks = formatPromptBlocks(text, images, client.capabilities.supportsImageInput);
    await applyLiveSettings(
      client,
      session,
      settings,
      (wire, opts) => this.recordModelCatalogTemplate(wire, opts),
      (wire) => this.catalogByModelWireValue.get(wire),
    );

    const { turnId, turnNumber } = allocateNextLiveTurn(
      session,
      persistedMaxTurnNumber,
      hasColdStorage,
    );
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const turn = createLiveTurnState({
      turnId,
      turnNumber,
      startedAt,
      userText: text,
      coldTurnIndexBeforeStart,
      requestId,
    });
    session.activeTurn = turn;
    session.updatedAt = startedAt;
    session.recencyAt = startedAt;
    session.lastTurnTimeMs = startedAtMs;
    session.lastTerminalStatus = undefined;
    session.staleApproval = undefined;
    session.lastFailure = undefined;

    // Issue session/prompt BEFORE emitting turn.started so a synchronous interrupt()
    // inside a turn.started observer sees an already-dispatched promptRequestId.
    const promptPromise = client.prompt(session.nativeId, blocks, (id) => {
      turn.promptRequestId = id;
    });
    this.publish({
      nativeId: session.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type: 'turn.started', turnId },
    });

    // Settle the long-running ACP session/prompt in the background so create()/send()
    // return Receipt immediately and never lock the host SendJournal against interrupt().
    void promptPromise.then(
      (result) => {
        settlePromptSuccess(session, turn, result.stopReason, this.publish);
        this.idleReaper.schedule();
      },
      (error: unknown) => {
        settlePromptError(session, turn, error, this.publish);
        this.idleReaper.schedule();
      },
    );

    return {
      nativeId: session.nativeId,
      turnId,
      ...(requestId && { clientMessageId: requestId }),
    };
  }

  async create(
    cwd: string,
    text: string,
    images: readonly ReplyImage[] = [],
    settings?: ReplySettings,
    options?: {
      pierMcp?: PierMcpAccess;
      requestId?: string;
      onStream?: (nativeId: string, update: NativeStreamUpdate) => void;
    },
  ): Promise<Receipt> {
    this.assertOpen();
    assertSupportedStaticSettings(settings);
    if (text.length === 0 && images.length === 0) {
      throw new PierError('invalid_request', '消息内容不能为空。', 400);
    }
    await validateWorkingDirectory(cwd);
    await prevalidateCreateSettings({
      config: this.config,
      cwd,
      settings,
      supportsImages: this.supportsImageInput,
      getDefaultCatalog: () => this.defaultCreateCatalogOptions,
      getModelCatalog: (wire) => this.catalogByModelWireValue.get(wire),
      onDefaultCatalog: (opts) => this.recordDefaultCatalogTemplate(opts),
      onModelCatalog: (wire, opts) => this.recordModelCatalogTemplate(wire, opts),
    });
    const client = await this.ensureClient(cwd);
    try {
      formatPromptBlocks(text, images, client.capabilities.supportsImageInput);
      const createScope = options?.requestId ? { requestId: options.requestId } : undefined;
      const mcpServers = this.mcpServersFor(options?.pierMcp, createScope);
      const created = await client.newSession(cwd, mcpServers);
      const nativeId = assertValidDshNativeId(created.sessionId, 502);
      const session = this.upsertLiveSession(nativeId, cwd, text.trim().slice(0, 160));
      session.activatedOnClient = true;
      session.configOptions = created.configOptions;
      this.recordDefaultCatalogTemplate(created.configOptions);
      session.busy = true;
      try {
        const receipt = await this.runPrompt(
          client,
          session,
          text,
          images,
          settings,
          0,
          0,
          false,
          options?.requestId,
        );
        if (options?.pierMcp && this.mcp) {
          this.mcp.remember(nativeId, options.pierMcp, createScope);
        }
        this.publish({ nativeId, scope: 'session' });
        return receipt;
      } catch (error) {
        if (!session.activeTurn) {
          this.sessions.delete(nativeId);
          await client.closeSession(nativeId).catch((closeError: unknown) => {
            process.emitWarning(`DSH session/close cleanup failed: ${String(closeError)}`, {
              code: 'DSH_ACP',
            });
          });
        }
        throw error;
      } finally {
        session.busy = false;
      }
    } finally {
      this.idleReaper.schedule();
    }
  }

  async send(
    nativeId: string,
    cwd: string,
    title: string,
    text: string,
    images: readonly ReplyImage[] = [],
    settings?: ReplySettings,
    context?: {
      requestId: string;
      delivery?: { mode: 'steer' | 'queue'; turnId?: string };
      onStream?: (update: NativeStreamUpdate) => void;
    },
    coldTurnCountBeforeStart = 0,
    persistedMaxTurnNumber = coldTurnCountBeforeStart,
    hasColdStorage = false,
  ): Promise<Receipt> {
    this.assertOpen();
    assertValidDshNativeId(nativeId);
    if (context?.delivery) {
      throw new PierError(
        'turn_delivery_unavailable',
        'DeepSeek Harness ACP 不支持原生运行中插话或队列，请由宿主排队。',
        409,
      );
    }
    assertSupportedStaticSettings(settings);
    const session = this.upsertLiveSession(nativeId, cwd, title);
    if (session.busy || session.activeTurn) {
      throw new PierError('session_in_use', '当前 DeepSeek Harness 会话正在执行中。', 409);
    }
    session.busy = true;
    try {
      const client = await this.ensureClient(session.cwd || undefined);
      await this.ensureSessionActivated(client, session);
      return await this.runPrompt(
        client,
        session,
        text,
        images,
        settings,
        coldTurnCountBeforeStart,
        persistedMaxTurnNumber,
        hasColdStorage,
        context?.requestId,
      );
    } finally {
      session.busy = false;
      this.idleReaper.schedule();
    }
  }

  async interrupt(nativeId: string, turnId: string): Promise<void> {
    this.assertOpen();
    assertValidDshNativeId(nativeId);
    const session = this.sessions.get(nativeId);
    const turn = session?.activeTurn;
    const matchesTurn = Boolean(turn) && turn!.status === 'running' && turn!.turnId === turnId;
    if (!session || !turn || !matchesTurn) {
      throw new PierError('turn_not_active', '指定轮次未在运行或已结束。', 409);
    }
    const client = this.client;
    if (!client || client.isClosed) {
      throw new PierError('dsh_disconnected', 'DeepSeek Harness ACP 连接已断开。', 503);
    }
    await interruptActiveTurn({
      client,
      session,
      turn,
      timeoutMs: this.config.interruptTimeoutMs,
      publish: this.publish,
    });
  }

  inspectApprovals(nativeId: string): Approval[] {
    assertValidDshNativeId(nativeId);
    const turn = this.sessions.get(nativeId)?.activeTurn;
    if (!turn) return [];
    return [...turn.approvals.values()].map((entry) => entry.card);
  }

  decideApproval(nativeId: string, key: string, decision: Decision): void {
    this.assertOpen();
    assertValidDshNativeId(nativeId);
    applyApprovalDecision(this.sessions.get(nativeId), nativeId, key, decision, this.publish);
  }

  mergeWithLive(nativeId: string, cold: DshTranscriptSnapshot | undefined) {
    return mergeColdAndLive(nativeId, cold, this.sessions.get(nativeId), this.supportsImageInput);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.idleReaper.dispose();
    const activeClient =
      this.client ??
      (await this.connecting?.catch((error: unknown) => {
        process.emitWarning(`DSH connect failed during close: ${String(error)}`, {
          code: 'DSH_ACP',
        });
        return undefined;
      }));
    this.client = undefined;
    this.connecting = undefined;
    this.activatingBySession.clear();

    await teardownLiveSessions(activeClient, this.sessions.values());
    this.sessions.clear();
    await activeClient?.close();
    await this.reapTracker.waitAll();
  }
}

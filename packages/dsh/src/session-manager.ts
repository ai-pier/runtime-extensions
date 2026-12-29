import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  classifyTurnFailure,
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
  toDshAcpMcpServers,
  type DshAcpStdioMcpServer,
  type DshConfigOption,
} from './acp-client.ts';
import type { DshConfig } from './config.ts';
import {
  applyLiveSettings,
  disconnectAllLiveSessions,
  enqueuePermissionRequest,
  formatPromptBlocks,
} from './live-controls.ts';
import {
  applyLiveSessionUpdate,
  mergeColdAndLive,
  type LiveSessionState,
  type LiveTurnState,
} from './live-projection.ts';
import type { DshTranscriptSnapshot } from './transcript.ts';

export class DshSessionManager {
  private readonly config: DshConfig;
  private readonly mcp?: SessionMcpProvider;
  private readonly publish: (change: NativeChange) => void;
  private readonly observerId = randomUUID();
  private readonly sessions = new Map<string, LiveSessionState>();
  private client?: DshAcpClient;
  private connecting?: Promise<DshAcpClient>;
  private cachedConfigOptions?: DshConfigOption[];
  private closed = false;

  constructor(options: {
    config: DshConfig;
    mcp?: SessionMcpProvider;
    publish: (change: NativeChange) => void;
  }) {
    this.config = options.config;
    this.mcp = options.mcp;
    this.publish = options.publish;
  }

  get supportsImageInput(): boolean {
    return this.client?.capabilities.supportsImageInput === true;
  }

  get supportsPierMcp(): boolean {
    return Boolean(this.mcp);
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

  private async ensureClient(cwd?: string): Promise<DshAcpClient> {
    this.assertOpen();
    if (this.client && !this.client.isClosed) return this.client;
    if (!this.connecting) {
      this.connecting = DshAcpClient.connect({
        command: this.config.command,
        args: this.config.args,
        env: this.config.childEnv,
        cwd,
        handlers: {
          onUpdate: (params) => {
            const session = this.sessions.get(params.sessionId);
            if (!session) return;
            applyLiveSessionUpdate(session, params, this.observerId, this.publish, (opts) => {
              this.cachedConfigOptions = opts;
            });
          },
          onPermissionRequest: (params) =>
            enqueuePermissionRequest(this.sessions.get(params.sessionId), params, this.publish),
          onDisconnect: () => {
            this.client = undefined;
            disconnectAllLiveSessions(this.sessions.values(), this.publish);
          },
        },
      })
        .then((connected) => {
          this.client = connected;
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

  private async validateCwd(cwd: string): Promise<void> {
    if (!cwd || !cwd.trim()) {
      throw new PierError('invalid_request', '工作目录不能为空。', 400);
    }
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw new PierError('invalid_request', `工作目录不是有效文件夹：${cwd}`, 400);
      }
    } catch (error) {
      if (error instanceof PierError) throw error;
      throw new PierError('invalid_request', `工作目录不存在或不可访问：${cwd}`, 400);
    }
  }

  async createModels(cwd: string): Promise<ReplyModels> {
    this.assertOpen();
    if (this.cachedConfigOptions) {
      const parsed = parseDshConfigOptions(this.cachedConfigOptions, this.supportsImageInput);
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    await this.validateCwd(cwd);
    const client = await this.ensureClient(cwd);
    const created = await client.newSession(cwd, []);
    this.cachedConfigOptions = created.configOptions;
    await client.closeSession(created.sessionId).catch((error: unknown) => {
      process.emitWarning(`DSH probe session/close failed: ${String(error)}`, { code: 'DSH_ACP' });
    });
    const parsed = parseDshConfigOptions(
      created.configOptions,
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
  }

  async replyModels(nativeId: string, cwd: string): Promise<ReplyModels> {
    this.assertOpen();
    const live = this.sessions.get(nativeId);
    if (live?.configOptions) {
      const parsed = parseDshConfigOptions(live.configOptions, this.supportsImageInput);
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    if (this.cachedConfigOptions) {
      const parsed = parseDshConfigOptions(this.cachedConfigOptions, this.supportsImageInput);
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    const client = await this.ensureClient(cwd || undefined);
    if (!live?.activatedOnClient && cwd) {
      const mcpServers = this.mcpServersFor(this.mcp?.access(nativeId), { nativeId });
      const resumed = await client.resumeSession(nativeId, cwd, mcpServers);
      const entry = this.upsertLiveSession(nativeId, cwd, '');
      entry.activatedOnClient = true;
      entry.configOptions = resumed.configOptions;
      this.cachedConfigOptions = resumed.configOptions;
      const parsed = parseDshConfigOptions(
        resumed.configOptions,
        client.capabilities.supportsImageInput,
      );
      if (parsed.replyModels.models.length > 0) return parsed.replyModels;
    }
    throw new PierError('reply_settings_unavailable', 'DeepSeek Harness 未返回可用模型列表。', 409);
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
    requestId?: string,
    onStream?: (update: NativeStreamUpdate) => void,
  ): Promise<Receipt> {
    const blocks = formatPromptBlocks(text, images, client.capabilities.supportsImageInput);
    await applyLiveSettings(client, session, settings, (opts) => {
      this.cachedConfigOptions = opts;
    });

    const turnId = `live-turn-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const turn: LiveTurnState = {
      turnId,
      startedAt,
      userText: text,
      ...(requestId && { clientMessageId: requestId }),
      coldTurnIndexBeforeStart,
      status: 'running',
      cancelling: false,
      onStream,
      entries: [],
      toolByCallId: new Map(),
      assistantByKey: new Map(),
      approvals: new Map(),
      completion,
      resolveCompletion,
    };
    session.activeTurn = turn;
    session.updatedAt = startedAt;
    session.recencyAt = startedAt;
    session.staleApproval = undefined;
    this.publish({
      nativeId: session.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type: 'turn.started', turnId },
    });

    try {
      const result = await client.prompt(session.nativeId, blocks, (id) => {
        turn.promptRequestId = id;
      });
      const completedAt = new Date().toISOString();
      const wasCancelled = turn.cancelling || result.stopReason === 'cancelled';
      turn.status = wasCancelled ? 'interrupted' : 'completed';
      turn.completedAt = completedAt;
      session.updatedAt = completedAt;
      if (!wasCancelled) {
        session.lastFailure = undefined;
        const lastEntry = turn.entries.at(-1);
        if (lastEntry?.kind === 'assistant' && lastEntry.item.kind === 'text') {
          lastEntry.item.phase = 'final_answer';
        }
        if (turn.activeStreamMessageId) {
          turn.onStream?.({
            type: 'complete',
            messageId: turn.activeStreamMessageId,
            sourceMessageId: turn.activeStreamMessageId,
          });
        }
      } else {
        turn.onStream?.({ type: 'interrupted' });
      }
      for (const pending of turn.approvals.values()) {
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      }
      turn.approvals.clear();
      if (session.activeTurn === turn) {
        session.completedTurns.push(turn);
        session.activeTurn = undefined;
      }
      turn.resolveCompletion();
      this.publish({
        nativeId: session.nativeId,
        scope: 'messages',
        changedTurn: turnId,
        transition: { type: wasCancelled ? 'turn.interrupted' : 'turn.completed', turnId },
      });
      return {
        nativeId: session.nativeId,
        turnId,
        ...(requestId && { clientMessageId: requestId }),
      };
    } catch (error) {
      const completedAt = new Date().toISOString();
      if (session.activeTurn === turn) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof PierError ? error.code : 'turn_failed';
        turn.status = turn.cancelling ? 'interrupted' : 'failed';
        turn.completedAt = completedAt;
        if (!turn.cancelling) {
          turn.failure = classifyTurnFailure({
            code,
            text: message,
            observedAt: completedAt,
            agent: 'dsh',
          });
          session.lastFailure = turn.failure;
          turn.onStream?.({ type: 'turnFailed', turnId });
        } else {
          turn.onStream?.({ type: 'interrupted' });
        }
        for (const pending of turn.approvals.values()) {
          pending.resolve({ outcome: { outcome: 'cancelled' } });
        }
        turn.approvals.clear();
        session.completedTurns.push(turn);
        session.activeTurn = undefined;
        turn.resolveCompletion();
        this.publish({
          nativeId: session.nativeId,
          scope: 'messages',
          changedTurn: turnId,
          transition: { type: turn.cancelling ? 'turn.interrupted' : 'turn.failed', turnId },
        });
      }
      throw error;
    }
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
    await this.validateCwd(cwd);
    const client = await this.ensureClient(cwd);
    const createScope = options?.requestId ? { requestId: options.requestId } : undefined;
    const mcpServers = this.mcpServersFor(options?.pierMcp, createScope);
    const created = await client.newSession(cwd, mcpServers);
    const nativeId = created.sessionId;
    if (options?.pierMcp && this.mcp) {
      this.mcp.remember(nativeId, options.pierMcp, createScope);
    }
    const session = this.upsertLiveSession(nativeId, cwd, text.trim().slice(0, 160));
    session.activatedOnClient = true;
    session.configOptions = created.configOptions;
    this.cachedConfigOptions = created.configOptions;
    session.busy = true;
    this.publish({ nativeId, scope: 'session' });
    try {
      const streamCb = options?.onStream;
      return await this.runPrompt(
        client,
        session,
        text,
        images,
        settings,
        0,
        options?.requestId,
        streamCb ? (update) => streamCb(nativeId, update) : undefined,
      );
    } finally {
      session.busy = false;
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
  ): Promise<Receipt> {
    this.assertOpen();
    if (context?.delivery) {
      throw new PierError(
        'turn_delivery_unavailable',
        'DeepSeek Harness ACP 不支持原生运行中插话或队列，请由宿主排队。',
        409,
      );
    }
    const session = this.upsertLiveSession(nativeId, cwd, title);
    if (session.busy || session.activeTurn) {
      throw new PierError('session_in_use', '当前 DeepSeek Harness 会话正在执行中。', 409);
    }
    session.busy = true;
    try {
      const client = await this.ensureClient(session.cwd || undefined);
      if (!session.activatedOnClient) {
        if (!session.cwd) {
          throw new PierError('session_resume_unavailable', '会话缺少工作目录，无法恢复。', 409);
        }
        const mcpServers = this.mcpServersFor(this.mcp?.access(nativeId), { nativeId });
        const resumed = await client.resumeSession(nativeId, session.cwd, mcpServers);
        session.activatedOnClient = true;
        session.configOptions = resumed.configOptions;
        this.cachedConfigOptions = resumed.configOptions;
      }
      return await this.runPrompt(
        client,
        session,
        text,
        images,
        settings,
        coldTurnCountBeforeStart,
        context?.requestId,
        context?.onStream,
      );
    } finally {
      session.busy = false;
    }
  }

  async interrupt(nativeId: string, turnId: string): Promise<void> {
    this.assertOpen();
    const session = this.sessions.get(nativeId);
    const turn = session?.activeTurn;
    if (!session || !turn || turn.turnId !== turnId || turn.status !== 'running') {
      throw new PierError('turn_not_active', '指定轮次未在运行或已结束。', 409);
    }
    const client = this.client;
    if (!client || client.isClosed) {
      throw new PierError('dsh_disconnected', 'DeepSeek Harness ACP 连接已断开。', 503);
    }
    turn.cancelling = true;
    for (const pending of turn.approvals.values()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
    turn.approvals.clear();
    client.cancelSession(nativeId, turn.promptRequestId);
    await Promise.race([
      turn.completion,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        timer.unref();
      }),
    ]);
  }

  inspectApprovals(nativeId: string): Approval[] {
    const turn = this.sessions.get(nativeId)?.activeTurn;
    if (!turn) return [];
    return [...turn.approvals.values()].map((entry) => entry.card);
  }

  decideApproval(nativeId: string, key: string, decision: Decision): void {
    this.assertOpen();
    const session = this.sessions.get(nativeId);
    const turn = session?.activeTurn;
    const pending = turn?.approvals.get(key);
    if (!session || !turn || !pending) {
      throw new PierError('approval_stale', '原生审批已结束或连接已变更。', 409);
    }
    const optionId = pending.optionFor[decision];
    if (!optionId) {
      throw new PierError(
        'approval_choice_unsupported',
        `DeepSeek Harness 当前审批不支持 "${decision}" 决策。`,
        409,
      );
    }
    turn.approvals.delete(key);
    pending.resolve({ outcome: { outcome: 'selected', optionId } });
    this.publish({ nativeId, scope: 'session' });
  }

  mergeWithLive(nativeId: string, cold: DshTranscriptSnapshot | undefined) {
    return mergeColdAndLive(nativeId, cold, this.sessions.get(nativeId), this.supportsImageInput);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const activeClient = this.client ?? (await this.connecting?.catch(() => undefined));
    this.client = undefined;
    this.connecting = undefined;

    for (const session of this.sessions.values()) {
      const turn = session.activeTurn;
      if (turn) {
        for (const pending of turn.approvals.values()) {
          pending.resolve({ outcome: { outcome: 'cancelled' } });
        }
        turn.approvals.clear();
        turn.resolveCompletion();
      }
      if (activeClient && !activeClient.isClosed && session.activatedOnClient) {
        await activeClient.closeSession(session.nativeId).catch((error: unknown) => {
          process.emitWarning(`DSH session/close during teardown failed: ${String(error)}`, {
            code: 'DSH_ACP',
          });
        });
      }
    }
    this.sessions.clear();
    await activeClient?.close();
  }
}

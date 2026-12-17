import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import {
  PierError,
  validateReplySettings,
  type Adapter,
  type NativeChange,
  type NativeDetail,
  type NativeSession,
  type NativeStreamUpdate,
  type PermissionMode,
  type PierMcpAccess,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type SessionMcpProvider,
  type SessionMcpScope,
} from '@ai-pier/core';
import {
  acpPromptResult,
  acpSessionInitResult,
  acpSessionListResult,
  acpSessionUpdateNotice,
  assignTurnInputSourceMessageId,
  buildAcpPromptParams,
  buildHistoryPage,
  buildPendingApproval,
  buildSnapshotFromAcpUpdates,
  buildTurnRanges,
  connectAcp,
  decodeAcp,
  decodeBase64Image,
  extractAdditionalDirectories,
  mergeSnapshots,
  normalizeTimestamp,
  observeSnapshot,
  paginateSnapshot,
  parseModelsFromAcp,
  parsePermissionModesFromAcp,
  resolveAcpSelection,
  resolveStoredToolBody,
  toAcpMcpServers,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
  type NegotiatedAcpCapabilities,
  type PendingAcpApproval,
  type TranscriptSnapshot,
} from './core.ts';
import { AcpLocatorStore, type AcpLocatorRecord } from './locator.ts';

export interface AcpAdapterOptions {
  id: string;
  label: string;
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  stateDir: string;
  source: string;
  mcp?: SessionMcpProvider;
  /** Isolate ACP child processes by Pier MCP access tier (required for OpenCode's per-cwd MCP sharing). */
  isolateMcpByAccess?: boolean;
}

type McpTier = 'none' | 'read' | 'read-write';

interface Turn {
  id: string;
  startedAt: string;
  requestId?: string;
  cancelling: boolean;
  admitted: boolean;
  admitResolve?: () => void;
  admitReject?: (error: unknown) => void;
  approvals: Map<string, PendingAcpApproval>;
  updates: AcpSessionUpdate[];
  onStream?: (update: NativeStreamUpdate) => void;
  stream?: { id: string; text: string; phase?: 'commentary' | 'final_answer' };
}

interface ManagedSession {
  rawSessionId: string;
  info: NativeSession;
  additionalDirectories: string[];
  config: AcpSessionInitResult;
  snapshot: TranscriptSnapshot;
  historyComplete: boolean;
  rpc?: AcpRpc;
  loading?: Promise<void>;
  replay?: AcpSessionUpdate[];
  configuring?: boolean;
  turn?: Turn;
}

const cancelled = { outcome: { outcome: 'cancelled' } };

function summary({ info, turn }: ManagedSession): NativeSession {
  const first = turn?.approvals.values().next().value;
  return {
    ...info,
    activity: first
      ? { state: 'waiting-approval', since: first.createdAt }
      : turn
        ? { state: 'running', since: turn.startedAt }
        : { state: 'idle' },
  };
}

function identity({ info: { nativeId, cwd } }: ManagedSession) {
  return { nativeId, cwd };
}

function snapshotFor(
  entry: ManagedSession,
  status: 'running' | 'failed' | 'interrupted' | 'completed' = 'running',
) {
  const { snapshot, turn, info } = entry;
  if (!turn) return snapshot;
  const openStreamId = status === 'running' && turn.onStream ? turn.stream?.id : undefined;
  const updates = openStreamId
    ? turn.updates.filter(
        (update) =>
          !(update.sessionUpdate === 'agent_message_chunk' && update.messageId === openStreamId),
      )
    : turn.updates;
  const live = buildSnapshotFromAcpUpdates(info.nativeId, updates, snapshot.ranges.length, turn.id);
  const firstRange = live.ranges[0];
  if (firstRange) {
    for (let idx = firstRange.start; idx < firstRange.end; idx++) {
      const msg = live.messages[idx];
      if (msg.role !== 'user') break;
      msg.at = turn.startedAt;
    }
    if (turn.requestId) {
      assignTurnInputSourceMessageId(live.messages, firstRange, turn.requestId);
    }
  }
  live.ranges = buildTurnRanges(
    live.messages,
    new Map([
      [
        turn.id,
        {
          status,
          startedAt: turn.startedAt,
          ...(status !== 'running' && { completedAt: info.updatedAt }),
        },
      ],
    ]),
  );
  return mergeSnapshots(snapshot, live);
}

function settingsUnavailable(): never {
  throw new PierError('reply_settings_unavailable', 'ACP Agent 未提供此模型或思考深度设置。', 409);
}

function emitStream(onStream: Turn['onStream'], update: NativeStreamUpdate) {
  if (!onStream) return;
  try {
    onStream(update);
  } catch {
    // Ignore stream consumer errors.
  }
}

function closeStream(turn: Turn) {
  if (!turn.stream) return;
  const messageId = turn.stream.id;
  turn.stream = undefined;
  emitStream(turn.onStream, { type: 'complete', messageId, sourceMessageId: messageId });
}

export function createAcpAdapter(options: AcpAdapterOptions): Adapter {
  const { mcp, source, label } = options;
  const locators = new AcpLocatorStore(options.stateDir);
  const managed = new Map<string, ManagedSession>();
  const listeners = new Set<(change: NativeChange) => void>();
  const observerId = randomUUID();
  const connections = new Map<McpTier, Promise<AcpRpc>>();
  const liveRpcs = new Map<McpTier, AcpRpc>();
  let capabilities: NegotiatedAcpCapabilities | undefined;
  let initModes: PermissionMode[] = [];
  let models: ReplyModels | undefined;
  let closed = false;

  function tierFor(access?: PierMcpAccess): McpTier {
    if (!options.isolateMcpByAccess) return 'none';
    return access ?? 'none';
  }

  function publish(change: NativeChange) {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch {
        // Ignore observer listener failures.
      }
    }
  }

  function catalog(config: AcpSessionInitResult) {
    const result = parseModelsFromAcp(config);
    for (const model of result.models)
      model.acceptsImages = capabilities?.supportsImageInput === true;
    result.controls = {
      model: !!result.models.length,
      effort: result.models.some((m) => m.efforts.length > 0),
    };
    return result;
  }

  function mergedPermissionModes(): PermissionMode[] {
    const byId = new Map<string, PermissionMode>();
    for (const mode of initModes) byId.set(mode.id, mode);
    for (const entry of managed.values()) {
      for (const mode of parsePermissionModesFromAcp(entry.config)) {
        if (!byId.has(mode.id)) {
          byId.set(mode.id, { ...mode, isDefault: false });
        }
      }
    }
    return [...byId.values()];
  }

  function recordConfig(config: AcpSessionInitResult, entry?: ManagedSession) {
    if (entry) {
      const hasModeOption = config.configOptions?.some(
        (o) => o.id === 'mode' || o.category === 'mode',
      );
      config = { ...entry.config, ...(hasModeOption && { modes: undefined }), ...config };
      entry.config = config;
    } else if (config.modes || config.configOptions) {
      initModes = parsePermissionModesFromAcp(config);
    }
    if (config.models || config.configOptions) models = catalog(config);
  }

  async function openRpc(tier: McpTier = 'none'): Promise<AcpRpc> {
    if (closed) throw new PierError('acp_disconnected', 'ACP 适配器已关闭。', 503);
    let pending = connections.get(tier);
    if (!pending) {
      let createdRpc: AcpRpc | undefined;
      pending = connectAcp(
        {
          command: options.command,
          args: options.args,
          env: options.env,
          labels: { name: label },
        },
        () => {
          if (connections.get(tier) === pending) connections.delete(tier);
          if (createdRpc && liveRpcs.get(tier) === createdRpc) liveRpcs.delete(tier);
          if (liveRpcs.size === 0) capabilities = undefined;
          for (const entry of managed.values()) {
            if (createdRpc && entry.rpc === createdRpc) {
              entry.rpc = undefined;
              entry.historyComplete = false;
            }
          }
        },
      )
        .then((rpc) => {
          createdRpc = rpc;
          liveRpcs.set(tier, rpc);
          capabilities = rpc.capabilities;
          if (tier === 'none' || (!initModes.length && !models)) {
            if (tier === 'none') {
              initModes = [];
              models = undefined;
            }
            recordConfig(rpc.initializeResult ?? {});
          }
          rpc.observe!((frame) => {
            if (frame) handleFrame(rpc, frame);
          });
          return rpc;
        })
        .catch((error) => {
          if (connections.get(tier) === pending) connections.delete(tier);
          throw error;
        });
      connections.set(tier, pending);
    }
    return pending;
  }

  function manage({
    publicNativeId: nativeId,
    rawSessionId,
    cwd,
    additionalDirectories,
  }: AcpLocatorRecord) {
    let entry = managed.get(rawSessionId);
    if (!entry) {
      entry = {
        rawSessionId,
        info: { nativeId, cwd, title: '', updatedAt: normalizeTimestamp(null) },
        additionalDirectories: [...additionalDirectories],
        snapshot: buildSnapshotFromAcpUpdates(nativeId, []),
        historyComplete: false,
        config: {},
      };
      managed.set(rawSessionId, entry);
    }
    entry.info.cwd = cwd;
    entry.additionalDirectories = [...additionalDirectories];
    return entry;
  }

  function find(nativeId: string) {
    const record = locators.findByPublicId(source, nativeId);
    if (!record) throw new PierError('session_not_found', '没有找到这段 ACP 会话。', 404);
    return manage(record);
  }

  function mcpParams(access?: PierMcpAccess, scope?: SessionMcpScope) {
    return {
      mcpServers:
        capabilities?.supportsStdioMcp && mcp && access
          ? toAcpMcpServers(mcp.servers(access, scope))
          : [],
    };
  }

  function admitTurn(entry: ManagedSession, turn: Turn) {
    if (turn.admitted) return;
    turn.admitted = true;
    if (turn.requestId && entry.historyComplete) {
      try {
        locators.recordTurnRequest(source, entry.info.nativeId, turn.id, turn.requestId);
      } catch {
        // Best-effort replay hint: live turn is already admitted and holds requestId in memory.
      }
    }
    publish({
      nativeId: entry.info.nativeId,
      scope: 'messages',
      changedTurn: turn.id,
      transition: { type: 'turn.started', turnId: turn.id },
    });
    turn.admitResolve?.();
  }

  async function restore(entry: ManagedSession, rpc: AcpRpc, forSend: boolean) {
    const {
      rawSessionId: sessionId,
      info: { nativeId, cwd },
    } = entry;
    const extraDirs = entry.additionalDirectories.filter(
      (dir) => !cwd || resolvePath(dir) !== resolvePath(cwd),
    );
    if (extraDirs.length > 0) {
      throw new PierError(
        'session_additional_directories_unsupported',
        '该原生 ACP 会话包含未在 Pier 授权范围内的附加目录，已拒绝恢复以避免清空原会话的目录配置。',
        409,
      );
    }
    const method = capabilities?.supportsLoadSession
      ? 'session/load'
      : forSend && capabilities?.supportsResumeSession
        ? 'session/resume'
        : undefined;
    if (!method)
      throw new PierError('session_resume_unavailable', 'ACP Agent 不支持恢复这段会话。', 409);
    const replay: AcpSessionUpdate[] = [];
    entry.replay = replay;
    entry.config = rpc.initializeResult ?? {};
    try {
      const raw = await rpc.request(
        method,
        { sessionId, cwd, ...mcpParams(mcp?.access(nativeId), { nativeId }) },
        { timeoutMs: 25_000 },
      );
      const result = decodeAcp(acpSessionInitResult, raw, method);
      if (result.sessionId && result.sessionId !== sessionId)
        throw new PierError('source_identity_mismatch', '原生会话身份不一致。', 502);
      recordConfig(result, entry);
      if (method === 'session/load') {
        const turnRequests = locators.findByPublicId(source, nativeId)?.turnRequests;
        entry.snapshot = buildSnapshotFromAcpUpdates(nativeId, replay, 0, undefined, turnRequests);
        entry.historyComplete = true;
        entry.info.title ||=
          entry.snapshot.messages.find((m) => m.role === 'user')?.text.slice(0, 100) ?? '';
      } else {
        entry.historyComplete = false;
      }
      entry.rpc = rpc;
    } catch (error) {
      if (error instanceof PierError && error.code === 'session_not_found') {
        locators.remove(source, nativeId);
        managed.delete(sessionId);
      }
      throw error;
    } finally {
      entry.replay = undefined;
    }
  }

  async function resolveRecord(nativeId: string): Promise<AcpLocatorRecord> {
    let record = locators.findByPublicId(source, nativeId);
    if (!record) {
      await openRpc();
      if (capabilities?.supportsListSessions) {
        await list();
        record = locators.findByPublicId(source, nativeId);
      }
    }
    if (!record) throw new PierError('session_not_found', '没有找到这段 ACP 会话。', 404);
    return record;
  }

  async function load(nativeId: string, forSend = false) {
    const record = await resolveRecord(nativeId);
    const rpc = await openRpc(tierFor(mcp?.access(record.publicNativeId)));
    const entry = manage(record);
    if (!entry.turn && entry.rpc !== rpc) {
      entry.loading ??= restore(entry, rpc, forSend).finally(() => {
        entry.loading = undefined;
      });
      await entry.loading;
    }
    if (!forSend && !entry.historyComplete) {
      throw new PierError(
        'session_resume_unavailable',
        'ACP Agent 未回放完整历史，无法读取权威历史快照。',
        409,
      );
    }
    return entry;
  }

  async function list(reportIssue?: (error: PierError) => void) {
    const rpc = await openRpc('none');
    const found = new Map<string, ManagedSession>();
    if (capabilities?.supportsListSessions) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const raw = await rpc.request('session/list', cursor ? { cursor } : {}, {
          timeoutMs: 15_000,
        });
        const page = decodeAcp(acpSessionListResult, raw, 'session/list');
        for (const item of page.sessions) {
          const cwd = item.cwd || locators.findByRawId(source, item.sessionId)?.cwd || '';
          const additionalDirs = extractAdditionalDirectories(item);
          const entry = manage(locators.register(source, item.sessionId, cwd, additionalDirs));
          if (item.title) entry.info.title = item.title;
          const updated = normalizeTimestamp(item.updatedAt);
          if (updated > entry.info.updatedAt) {
            if (!entry.turn && !entry.loading && entry.rpc && capabilities?.supportsLoadSession) {
              // Native client appended new turns while idle: invalidate cached snapshot so next read/send reloads.
              entry.rpc = undefined;
              entry.historyComplete = false;
            }
            entry.info.updatedAt = updated;
          }
          found.set(item.sessionId, entry);
        }
        cursor = page.nextCursor ?? undefined;
        if (!cursor) break;
        if (seen.has(cursor)) {
          const err = new PierError('acp_protocol', `${label} 返回了重复的分页游标。`, 502);
          if (!reportIssue) throw err;
          reportIssue(err);
          break;
        }
        seen.add(cursor);
      } while (cursor);
      for (const [id, entry] of managed) if (entry.rpc) found.set(id, entry);
    } else {
      for (const record of locators.listBySource(source)) {
        const live = managed.get(record.rawSessionId);
        const expectedRpc = liveRpcs.get(tierFor(mcp?.access(record.publicNativeId)));
        if (live?.rpc && live.rpc === expectedRpc) {
          found.set(record.rawSessionId, live);
          continue;
        }
        if (capabilities?.supportsLoadSession) {
          try {
            found.set(record.rawSessionId, await load(record.publicNativeId));
          } catch (error) {
            if (error instanceof PierError && error.code === 'session_not_found') continue;
            if (
              error instanceof PierError &&
              (error.code === 'acp_auth_required' ||
                error.code === 'acp_disconnected' ||
                error.code === 'acp_unavailable')
            ) {
              throw error;
            }
            if (!reportIssue) throw error;
            reportIssue(
              error instanceof PierError
                ? error
                : new PierError('acp_protocol', `${label} 恢复部分会话失败。`, 502),
            );
          }
        } else if (capabilities?.supportsResumeSession) {
          found.set(record.rawSessionId, manage(record));
        }
      }
    }
    return Array.from(found.values(), summary);
  }

  function handleFrame(rpc: AcpRpc, frame: Record<string, unknown>) {
    const { id, method } = frame;
    if (typeof id === 'number' || typeof id === 'string') {
      if (method !== 'session/request_permission') {
        rpc.respondError!(id, -32601, 'Method not found');
        return;
      }
      const rawId = (frame.params as { sessionId?: string } | undefined)?.sessionId;
      const entry = rawId ? managed.get(rawId) : undefined;
      const turn = entry?.turn;
      const pending = buildPendingApproval(frame, entry?.info.cwd, label);
      if (!turn || turn.cancelling || !pending || entry?.rpc !== rpc) {
        rpc.respond!(id, cancelled);
        return;
      }
      admitTurn(entry, turn);
      turn.approvals.set(pending.card.key, pending);
      publish({ nativeId: entry.info.nativeId, scope: 'session' });
      return;
    }

    const parsed = acpSessionUpdateNotice.safeParse(frame);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data.params;
    const entry = managed.get(sessionId);
    if (!entry) return;
    if (entry.rpc && entry.rpc !== rpc && !entry.replay) return;
    const { info, turn } = entry;
    const { nativeId } = info;
    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      if (typeof update.title === 'string') info.title = update.title;
      if (typeof update.updatedAt === 'string')
        info.updatedAt = normalizeTimestamp(update.updatedAt);
    } else if (kind === 'config_option_update') {
      const result = decodeAcp(acpSessionInitResult, update, kind);
      recordConfig(result, entry);
    } else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      setCurrentMode(entry, update.currentModeId);
    } else if (
      kind === 'user_message_chunk' ||
      kind === 'agent_message_chunk' ||
      kind === 'agent_thought_chunk' ||
      kind === 'tool_call' ||
      kind === 'tool_call_update' ||
      kind === 'plan'
    ) {
      if (entry.replay) {
        entry.replay.push(update);
        return;
      }
      if (turn) admitTurn(entry, turn);
      if (!turn || kind === 'user_message_chunk') return;
      info.updatedAt = new Date().toISOString();
      const turnId = turn.id;
      if (kind === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        const chunk =
          content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
        const messageId =
          typeof update.messageId === 'string' && update.messageId
            ? update.messageId
            : (turn.stream?.id ?? `${turnId}-msg-${turn.updates.length}`);
        const explicitPhase =
          update.phase === 'commentary' || update.phase === 'final_answer'
            ? update.phase
            : undefined;
        turn.updates.push({ ...update, messageId });
        if (!chunk) return;
        if (turn.stream?.id !== messageId) {
          closeStream(turn);
          turn.stream = { id: messageId, text: '', ...(explicitPhase && { phase: explicitPhase }) };
          emitStream(turn.onStream, { type: 'start', messageId });
        } else if (explicitPhase) {
          turn.stream.phase = explicitPhase;
        }
        turn.stream.text += chunk;
        if (turn.onStream) emitStream(turn.onStream, { type: 'delta', messageId, text: chunk });
        else
          publish({
            nativeId,
            scope: 'messages',
            liveText: {
              turnId,
              itemId: messageId,
              observerId,
              fromStart: true,
              text: turn.stream.text,
              ...(turn.stream.phase && { phase: turn.stream.phase }),
            },
          });
        return;
      }
      closeStream(turn);
      turn.updates.push(update);
      const change: NativeChange = { nativeId, scope: 'messages', changedTurn: turnId };
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        change.transition = {
          type: ['completed', 'failed', 'cancelled'].includes(String(update.status))
            ? 'item.completed'
            : 'item.started',
          turnId,
          itemId: String(update.toolCallId),
          nativeType: 'toolCall',
        };
      }
      publish(change);
      return;
    } else {
      // Ignore non-content metadata updates (e.g. available_commands_update, usage_update)
      // so they neither pollute history replay nor split live assistant text streams.
      return;
    }
    if (!entry.replay) publish({ nativeId, scope: 'session' });
  }

  function setCurrentMode(entry: ManagedSession, currentModeId: string) {
    const hasModeOption = entry.config.configOptions?.some(
      (item) => item.id === 'mode' || item.category === 'mode',
    );
    if (hasModeOption) {
      recordConfig(
        {
          configOptions: entry.config.configOptions?.map((item) =>
            item.id === 'mode' || item.category === 'mode'
              ? { ...item, currentValue: currentModeId }
              : item,
          ),
        },
        entry,
      );
      return;
    }
    const availableModes = entry.config.modes?.availableModes ?? [];
    recordConfig({ modes: { currentModeId, availableModes } }, entry);
  }

  async function applySessionSettings(
    entry: ManagedSession,
    settings: ReplySettings,
    hasImages: boolean,
  ) {
    const { rawSessionId: sessionId, config } = entry;
    const current = catalog(config);
    if ((settings.model || settings.effort) && !current.models.length) settingsUnavailable();
    validateReplySettings(current, settings, hasImages);
    const { model, effort, permissionMode } = resolveAcpSelection(current, settings);
    const option = (id: string) =>
      entry.config.configOptions?.find((item) => item.id === id || item.category === id);
    const request = (method: string, params: Record<string, unknown>) =>
      entry.rpc!.request(method, { sessionId, ...params }, { timeoutMs: 10_000 });
    async function setOption(configId: string, value: string) {
      const raw = await request('session/set_config_option', { configId, value });
      const result = decodeAcp(acpSessionInitResult, raw, 'session/set_config_option');
      recordConfig(
        {
          configOptions:
            result.configOptions ??
            entry.config.configOptions?.map((item) =>
              item.id === configId ? { ...item, currentValue: value } : item,
            ),
        },
        entry,
      );
    }
    if (permissionMode && permissionMode !== current.current?.permissionMode) {
      if (!parsePermissionModesFromAcp(config).some((mode) => mode.id === permissionMode))
        throw new PierError('permission_mode_unavailable', 'ACP Agent 不支持此权限模式。', 409);
      const modeOption = option('mode');
      if (modeOption) await setOption(modeOption.id, permissionMode);
      else {
        await request('session/set_mode', { modeId: permissionMode });
        setCurrentMode(entry, permissionMode);
      }
    }
    const modelOption = option('model');
    if (modelOption) {
      if (model && model !== current.current?.model) await setOption(modelOption.id, model);
    } else if (model || effort) {
      const selected = current.models.find((item) => item.id === (model ?? current.current?.model));
      if (!selected || !config.models) settingsUnavailable();
      const level =
        effort ??
        (selected.id === current.current?.model ? current.current.effort : undefined) ??
        selected.defaultEffort;
      const modelId = level ? `${selected.id}-${level}` : selected.id;
      if (!config.models.availableModels.some((item) => item.modelId === modelId))
        settingsUnavailable();
      if (modelId !== config.models.currentModelId) {
        await request('session/set_model', { modelId });
        recordConfig({ models: { ...config.models, currentModelId: modelId } }, entry);
      }
    }
    const afterModel = catalog(entry.config);
    if (effort && modelOption && effort !== afterModel.current?.effort) {
      const effortOption = option('thought_level');
      if (!effortOption) settingsUnavailable();
      await setOption(effortOption.id, effort);
    }
  }

  function checkImages(images: readonly ReplyImage[]) {
    if (images.length && !capabilities?.supportsImageInput)
      throw new PierError('image_input_unavailable', 'ACP Agent 不支持图片输入。', 409);
  }

  async function prompt(
    entry: ManagedSession,
    text: string,
    images: readonly ReplyImage[],
    settings?: ReplySettings,
    requestId?: string,
    onStream?: Turn['onStream'],
  ): Promise<Receipt> {
    if (entry.turn || entry.configuring)
      throw new PierError('send_in_progress', '这段会话已有轮次正在执行。', 409);
    if (settings) {
      entry.configuring = true;
      try {
        await applySessionSettings(entry, settings, images.length > 0);
      } finally {
        entry.configuring = false;
      }
    }
    const { info, rawSessionId, rpc } = entry;
    if (!rpc) throw new PierError('acp_disconnected', 'ACP 连接已关闭。', 503);
    const { nativeId } = info;
    const turnId = entry.historyComplete
      ? `turn-${entry.snapshot.ranges.length}`
      : `turn-${entry.snapshot.ranges.length}-${randomUUID().slice(0, 8)}`;
    const params = buildAcpPromptParams(rawSessionId, text, images);
    const startedAt = new Date().toISOString();
    info.updatedAt = startedAt;

    const turn: Turn = {
      id: turnId,
      startedAt,
      requestId,
      onStream,
      cancelling: false,
      admitted: false,
      approvals: new Map(),
      updates: (params.prompt.length ? params.prompt : [{ type: 'text', text }]).map((content) => ({
        sessionUpdate: 'user_message_chunk',
        content,
      })),
    };
    entry.turn = turn;

    const admission = new Promise<void>((resolveAdmit, rejectAdmit) => {
      turn.admitResolve = resolveAdmit;
      turn.admitReject = rejectAdmit;
    });

    let immediateError: unknown;
    const pending = rpc.request('session/prompt', params);

    function finish(status: 'failed' | 'interrupted' | 'completed', recordSnapshot = true) {
      info.updatedAt = new Date().toISOString();
      if (recordSnapshot) entry.snapshot = snapshotFor(entry, status);
      turn.approvals.clear();
      entry.turn = undefined;
      closeStream(turn);
      if (!recordSnapshot) {
        publish({ nativeId, scope: 'session' });
        return;
      }
      if (status === 'interrupted') emitStream(onStream, { type: 'interrupted' });
      else if (status === 'failed') emitStream(onStream, { type: 'turnFailed', turnId });
      publish({
        nativeId,
        scope: 'messages',
        changedTurn: turnId,
        transition: { type: `turn.${status}`, turnId },
      });
      publish({ nativeId, scope: 'session' });
    }

    pending.then(
      (raw) => {
        try {
          const { stopReason } = decodeAcp(acpPromptResult, raw, 'session/prompt');
          admitTurn(entry, turn);
          finish(
            stopReason === 'cancelled' || stopReason === 'canceled' ? 'interrupted' : 'completed',
          );
        } catch (error) {
          const wasAdmitted = turn.admitted;
          immediateError = error;
          if (!turn.admitted) {
            turn.admitted = true;
            turn.admitReject?.(error);
          }
          finish('failed', wasAdmitted);
        }
      },
      (error) => {
        const wasAdmitted = turn.admitted;
        immediateError = error;
        if (!turn.admitted) {
          turn.admitted = true;
          turn.admitReject?.(error);
        }
        finish('failed', wasAdmitted);
      },
    );

    // Wait briefly for the first ACP event, immediate completion/rejection, or settle window
    // so early protocol rejections (e.g. -32602) never return a false completed delivery receipt.
    const settleTimer = setTimeout(() => admitTurn(entry, turn), 180);
    settleTimer.unref();
    try {
      await admission;
    } finally {
      clearTimeout(settleTimer);
    }
    if (immediateError) throw immediateError;
    return { nativeId, turnId, ...(requestId && { clientMessageId: requestId }) };
  }

  const create: NonNullable<Adapter['create']> = async (
    cwd,
    text,
    images = [],
    settings,
    creation,
  ) => {
    const access = creation?.pierMcp;
    const rpc = await openRpc(tierFor(access));
    if (capabilities?.supportsNewSession === false)
      throw new PierError('create_unavailable', 'ACP Agent 不支持创建会话。', 409);
    checkImages(images);
    if (access && !(mcp && capabilities?.supportsStdioMcp))
      throw new PierError('pier_mcp_unavailable', '当前来源不支持 Pier MCP。', 409);
    const createScope = creation?.requestId ? { requestId: creation.requestId } : undefined;
    const raw = await rpc.request(
      'session/new',
      { cwd, ...mcpParams(access, createScope) },
      { timeoutMs: 25_000 },
    );
    const result = decodeAcp(acpSessionInitResult, raw, 'session/new');
    if (!result.sessionId) throw new PierError('acp_protocol', 'ACP Agent 未返回会话 ID。', 502);
    const entry = manage(locators.register(source, result.sessionId, cwd, []));
    entry.rpc = rpc;
    entry.historyComplete = true;
    entry.info.title = text.trim().slice(0, 100);
    const { nativeId } = entry.info;
    if (access) mcp!.remember(nativeId, access, createScope);
    entry.config = rpc.initializeResult ?? {};
    recordConfig(result, entry);
    publish({ nativeId, scope: 'session' });
    const stream = creation?.onStream;
    return prompt(
      entry,
      text,
      images,
      settings,
      creation?.requestId,
      stream && ((update) => stream(nativeId, update)),
    );
  };

  function detail(
    entry: ManagedSession,
    page: Pick<NativeDetail, 'messages' | 'turns' | 'history'>,
  ): NativeDetail {
    const { turn } = entry;
    const available = catalog(entry.config);
    return {
      session: summary(entry),
      access: turn?.approvals.size
        ? { mode: 'read-only', reason: `${label} 正在等待原生审批。` }
        : turn
          ? { mode: 'read-only', reason: `${label} 正在执行当前轮次。` }
          : { mode: 'reply' },
      ...page,
      canReview: !!turn?.approvals.size,
      canConfigureReply:
        !turn && (!!available.models.length || !!parsePermissionModesFromAcp(entry.config).length),
      ...(available.current && { replySelection: available.current }),
      ...(turn && { interruptibleTurnId: turn.id }),
    };
  }

  return {
    agent: options.id,
    get supportsImageInput() {
      return capabilities?.supportsImageInput === true;
    },
    get supportsPierMcp() {
      return Boolean(mcp && capabilities?.supportsStdioMcp);
    },
    get create() {
      return capabilities?.supportsNewSession === false ? undefined : create;
    },
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    async permissionModes(nativeId?: string) {
      if (nativeId) {
        const entry = await load(nativeId, true);
        return parsePermissionModesFromAcp(entry.config);
      }
      await openRpc();
      return mergedPermissionModes();
    },
    async createModels() {
      await openRpc();
      return models?.models.length ? models : settingsUnavailable();
    },
    async replyModels(nativeId) {
      const result = catalog((await load(nativeId)).config);
      return result.models.length ? result : settingsUnavailable();
    },
    list,
    async locate(nativeId) {
      const record = await resolveRecord(nativeId);
      return { nativeId: record.publicNativeId, cwd: record.cwd };
    },
    async lookup(nativeId) {
      return summary(await load(nativeId));
    },
    async read(nativeId, readOptions) {
      const entry = await load(nativeId);
      const snapshot = snapshotFor(entry);
      return detail(
        entry,
        paginateSnapshot(
          nativeId,
          snapshot,
          readOptions?.recentTurns ?? snapshot.ranges.length,
          undefined,
          readOptions?.toolBodies,
        ),
      );
    },
    async readObserved(nativeId, request) {
      const entry = await load(nativeId);
      const { observation, ...page } = observeSnapshot(snapshotFor(entry), request);
      return { detail: detail(entry, page), history: observation };
    },
    async readHistory(nativeId, request) {
      const entry = await load(nativeId);
      return buildHistoryPage(identity(entry), snapshotFor(entry), request);
    },
    async readToolBody(nativeId, ref) {
      const entry = await load(nativeId);
      return resolveStoredToolBody(identity(entry), snapshotFor(entry), ref);
    },
    async readImage(nativeId, key) {
      const entry = await load(nativeId);
      return decodeBase64Image(snapshotFor(entry).images.get(key)?.base64);
    },
    async send(nativeId, text, images = [], settings, context) {
      if (images.length) {
        await openRpc(tierFor(mcp?.access(nativeId)));
        checkImages(images);
      }
      const entry = await load(nativeId, true);
      return prompt(entry, text, images, settings, context?.requestId, context?.onStream);
    },
    async inspectApprovals(nativeId) {
      const { turn } = find(nativeId);
      return turn ? Array.from(turn.approvals.values(), (pending) => pending.card) : [];
    },
    async decideApproval(nativeId, key, decision) {
      const { turn, rpc } = find(nativeId);
      const pending = turn?.approvals.get(key);
      const optionId = pending?.optionFor[decision];
      if (!turn || !pending || !optionId || !rpc)
        throw new PierError('approval_stale', '原生审批已结束或执行实例已变更。', 409);
      rpc.respond!(pending.requestId, { outcome: { outcome: 'selected', optionId } });
      turn.approvals.delete(key);
      publish({ nativeId, scope: 'session' });
    },
    async interrupt(nativeId, turnId) {
      const { turn, rpc, rawSessionId } = find(nativeId);
      if (!turn || turn.id !== turnId || !rpc)
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      turn.cancelling = true;
      rpc.notify!('session/cancel', { sessionId: rawSessionId });
      for (const pending of turn.approvals.values()) rpc.respond!(pending.requestId, cancelled);
      turn.approvals.clear();
      publish({ nativeId, scope: 'session' });
    },
    async observe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      try {
        const pending = [...connections.values()];
        connections.clear();
        liveRpcs.clear();
        await Promise.allSettled(
          pending.map(async (p) => {
            const rpc = await p.catch(() => undefined);
            await rpc?.close?.();
          }),
        );
      } finally {
        managed.clear();
        locators.close();
      }
    },
  };
}

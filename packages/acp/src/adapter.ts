import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import {
  PierError,
  type Adapter,
  type DetailReadOptions,
  type HistoryObservationRequest,
  type NativeObservation,
  type NativeChange,
  type PermissionMode,
  type PierMcpAccess,
  type ReplyImage,
  type ReplyModels,
  type SessionMcpProvider,
  type SessionMcpScope,
} from '@ai-pier/core';
import {
  acpSessionInitResult,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  connectAcp,
  decodeAcp,
  decodeBase64Image,
  parseModelsFromAcp,
  parsePermissionModesFromAcp,
  resolveStoredToolBody,
  toAcpMcpServers,
  type AcpRpc,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
  type NegotiatedAcpCapabilities,
} from './core.ts';
import { AcpLocatorStore, type AcpLocatorRecord } from './locator.ts';
import { listAcpSessions } from './list-sessions.ts';
import { createManagedSessionStore } from './managed-store.ts';
import {
  type ManagedSession,
  applyCurrentModeUpdate,
  buildDetailObservation,
  cancelled,
  summary,
  identity,
  snapshotFor,
  settingsUnavailable,
} from './session.ts';
import { assertSupportedAcpSettings, createPromptHandler } from './prompt.ts';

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

export function createAcpAdapter(options: AcpAdapterOptions): Adapter {
  const { mcp, source, label } = options;
  const locators = new AcpLocatorStore(options.stateDir);
  const store = createManagedSessionStore(locators, source);
  const managed = store.cache;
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
      } catch (error) {
        process.emitWarning(String(error), { code: 'ACP_OBSERVER' });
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
        if (!byId.has(mode.id)) byId.set(mode.id, { ...mode, isDefault: false });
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

  const {
    handleFrame,
    prompt,
    setPermissionMode: applyLivePermissionMode,
  } = createPromptHandler({
    label,
    source,
    observerId,
    locators,
    managed: store.asReadonlyMap,
    publish,
    catalog,
    recordConfig,
    readPreferredMode: store.readPreferredMode,
    rememberPreferredMode: store.rememberPreferredMode,
    routeInFlightLoadUpdate: store.routeInFlightLoadUpdate,
    reconnectForSettings: async (entry) => {
      const rpc = await openRpc(tierFor(mcp?.access(entry.info.nativeId)));
      const rpcCaps = rpc.capabilities;
      if (!rpcCaps?.supportsLoadSession && !rpcCaps?.supportsResumeSession) {
        throw new PierError('session_resume_unavailable', 'ACP Agent 不支持重连恢复会话。', 409);
      }
      await restore(entry, rpc, true);
    },
  });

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
          if (createdRpc) store.clearProbedForRpc(createdRpc);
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

  function manage(record: AcpLocatorRecord) {
    return store.manage(record, capabilities);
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
    const rpcCaps = rpc.capabilities;
    const method = rpcCaps?.supportsLoadSession
      ? 'session/load'
      : forSend && rpcCaps?.supportsResumeSession
        ? 'session/resume'
        : undefined;
    if (!method)
      throw new PierError('session_resume_unavailable', 'ACP Agent 不支持恢复这段会话。', 409);
    if (!store.isAttached(entry)) {
      entry.historyComplete = false;
      throw new PierError('session_not_found', 'ACP 会话缓存已失效，请重试。', 409);
    }
    if (method === 'session/load') {
      entry.config = rpc.initializeResult ?? {};
      try {
        const loaded = await store.runSingleFlightLoad(rpc, sessionId, async () => {
          const raw = await rpc.request(
            'session/load',
            { sessionId, cwd, ...mcpParams(mcp?.access(nativeId), { nativeId }) },
            { timeoutMs: 25_000 },
          );
          const result = decodeAcp(acpSessionInitResult, raw, 'session/load');
          if (result.sessionId && result.sessionId !== sessionId)
            throw new PierError('source_identity_mismatch', '原生会话身份不一致。', 502);
          return result;
        });
        if (!store.isAttached(entry) || rpc.closed === true) {
          entry.historyComplete = false;
          throw new PierError('acp_disconnected', 'ACP 会话在恢复过程中已失效或断开。', 503);
        }
        for (const event of loaded.configEvents) {
          if (event.kind === 'config_option_update') {
            recordConfig(event.config, entry);
          } else {
            recordConfig(applyCurrentModeUpdate(entry.config, event.currentModeId), entry);
          }
        }
        recordConfig(loaded.result, entry);
        const turnRequests = locators.findByPublicId(source, nativeId)?.turnRequests;
        entry.snapshot = buildSnapshotFromAcpUpdates(
          nativeId,
          loaded.replay,
          0,
          undefined,
          turnRequests,
        );
        entry.historyComplete = true;
        if (loaded.title) entry.info.title = loaded.title;
        entry.info.title ||=
          entry.snapshot.messages.find((m) => m.role === 'user')?.text.slice(0, 100) ?? '';
        if (loaded.updatedAt && loaded.updatedAt > entry.info.updatedAt) {
          entry.info.updatedAt = loaded.updatedAt;
        }
        if (entry.info.title || loaded.updatedAt) {
          locators.updateMetadata(source, nativeId, {
            ...(entry.info.title && { title: entry.info.title }),
            ...(loaded.updatedAt && { updatedAt: loaded.updatedAt }),
          });
        }
        entry.rpc = rpc;
        store.rememberProbed(rpc, sessionId, summary(entry));
      } catch (error) {
        entry.historyComplete = false;
        if (error instanceof PierError && error.code === 'session_not_found') {
          store.forget(sessionId, nativeId);
        }
        throw error;
      }
      return;
    }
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
      if (!store.isAttached(entry) || rpc.closed === true) {
        entry.historyComplete = false;
        throw new PierError('acp_disconnected', 'ACP 会话在恢复过程中已失效或断开。', 503);
      }
      recordConfig(result, entry);
      entry.historyComplete = false;
      entry.rpc = rpc;
      store.rememberProbed(rpc, sessionId, summary(entry));
    } catch (error) {
      entry.historyComplete = false;
      if (error instanceof PierError && error.code === 'session_not_found') {
        store.forget(sessionId, nativeId);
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
      entry.loading ??= restore(entry, rpc, forSend).finally(() => (entry.loading = undefined));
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

  function list(reportIssue?: (error: PierError) => void) {
    return listAcpSessions(
      {
        label,
        source,
        locators,
        store,
        liveRpcs,
        openRpc,
        tierFor,
        accessFor: (nativeId) => mcp?.access(nativeId),
        mcpParams,
        getCapabilities: () => capabilities,
        hasInitConfig: () => Boolean(initModes.length || models),
        recordConfig,
      },
      reportIssue,
    );
  }

  function checkImages(images: readonly ReplyImage[]) {
    if (images.length && !capabilities?.supportsImageInput)
      throw new PierError('image_input_unavailable', 'ACP Agent 不支持图片输入。', 409);
  }

  const create: NonNullable<Adapter['create']> = async (
    cwd,
    text,
    images = [],
    settings,
    creation,
  ) => {
    assertSupportedAcpSettings(settings);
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
    const title = text.trim().slice(0, 100);
    const createdAt = new Date().toISOString();
    const record = locators.register(source, result.sessionId, cwd, [], {
      title,
      updatedAt: createdAt,
      resetSessionState: true,
    });
    const entry = store.createFresh(record, capabilities);
    entry.rpc = rpc;
    entry.historyComplete = true;
    entry.info.title = title;
    entry.info.updatedAt = createdAt;
    const { nativeId } = entry.info;
    if (access) mcp!.remember(nativeId, access, createScope);
    entry.config = rpc.initializeResult ?? {};
    recordConfig(result, entry);
    store.rememberProbed(rpc, entry.rawSessionId, summary(entry));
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

  function readDetail(
    entry: ManagedSession,
    selection?: DetailReadOptions | { observe: HistoryObservationRequest },
  ): NativeObservation {
    return buildDetailObservation(entry, label, catalog, selection);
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
    async setPermissionMode(nativeId: string, mode: string) {
      const record = await resolveRecord(nativeId);
      const initial = manage(record);
      initial.permissionSwitching = (initial.permissionSwitching ?? 0) + 1;
      try {
        let entry = initial;
        if (
          (!entry.rpc || entry.rpc.closed === true) &&
          !parsePermissionModesFromAcp(entry.config).length &&
          !mergedPermissionModes().length
        ) {
          entry = await load(nativeId, true);
        }
        return await applyLivePermissionMode(entry, mode, mergedPermissionModes());
      } finally {
        initial.permissionSwitching = Math.max(0, (initial.permissionSwitching ?? 1) - 1);
      }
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
      return readDetail(await load(nativeId), readOptions).detail;
    },
    async readObserved(nativeId, request) {
      return readDetail(await load(nativeId), { observe: request });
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
      assertSupportedAcpSettings(settings);
      if (images.length) {
        await openRpc(tierFor(mcp?.access(nativeId)));
        checkImages(images);
      }
      const priorEntry = locators.findByPublicId(source, nativeId);
      const existing = priorEntry ? managed.get(priorEntry.rawSessionId) : undefined;
      const wasAlreadyBound = Boolean(existing?.rpc && existing.rpc.closed !== true);
      const entry = await load(nativeId, true);
      return prompt(
        entry,
        text,
        images,
        settings,
        context?.requestId,
        context?.onStream,
        wasAlreadyBound,
      );
    },
    async inspectApprovals(nativeId) {
      const { turn } = find(nativeId);
      return turn ? Array.from(turn.approvals.values(), (pending) => pending.card) : [];
    },
    async decideApproval(nativeId, key, decision) {
      const { turn, rpc } = find(nativeId);
      const pending = turn?.approvals.get(key);
      if (!turn || !pending || !rpc)
        throw new PierError('approval_stale', '原生审批已结束或执行实例已变更。', 409);
      const optionId = pending.optionFor[decision];
      if (!optionId)
        throw new PierError(
          'approval_choice_unsupported',
          `当前原生审批不支持 "${decision}" 决策。`,
          409,
        );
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
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      try {
        const pending = [...connections.values()];
        connections.clear();
        liveRpcs.clear();
        const onCloseErr = (error: unknown) => {
          process.emitWarning(String(error), { code: 'ACP_CLOSE' });
        };
        await Promise.allSettled(pending.map(async (p) => (await p.catch(onCloseErr))?.close?.()));
      } finally {
        store.clear();
        locators.close();
      }
    },
  };
}

import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { LRUCache } from 'lru-cache';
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
  acpSessionListResult,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  connectAcp,
  decodeAcp,
  decodeBase64Image,
  extractAdditionalDirectories,
  normalizeTimestamp,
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

import {
  type ManagedSession,
  cancelled,
  summary,
  identity,
  snapshotFor,
  settingsUnavailable,
} from './session.ts';
import { createPromptHandler } from './prompt.ts';
import { projectSnapshot } from './snapshot.ts';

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

// Idle sessions are evicted oldest-first past this bound; active entries stay.
const MANAGED_SESSION_LIMIT = 512;

export function createAcpAdapter(options: AcpAdapterOptions): Adapter {
  const { mcp, source, label } = options;
  const locators = new AcpLocatorStore(options.stateDir);
  const managed = new LRUCache<string, ManagedSession>({ max: 100_000 });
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

  const { handleFrame, prompt } = createPromptHandler({
    label,
    source,
    observerId,
    locators,
    managed: managed as unknown as ReadonlyMap<string, ManagedSession>,
    publish,
    catalog,
    recordConfig,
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
      if (managed.size > MANAGED_SESSION_LIMIT)
        for (const key of managed.keys()) {
          const idle = managed.peek(key);
          if (idle && !idle.turn && !idle.loading && !idle.replay && !idle.configuring)
            managed.delete(key);
          if (managed.size <= MANAGED_SESSION_LIMIT) break;
        }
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

  async function list(reportIssue?: (error: PierError) => void) {
    let rpc: Awaited<ReturnType<typeof openRpc>>;
    try {
      rpc = await openRpc('none');
    } catch (error) {
      // Optional CLI missing is P2: keep locally registered sessions and report
      // a gentle warning instead of failing the whole source.
      if (error instanceof PierError && error.code === 'cli_not_installed') {
        reportIssue?.(error);
        return locators.listBySource(source).map((record) => summary(manage(record)));
      }
      throw error;
    }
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
              ['acp_auth_required', 'acp_disconnected', 'acp_unavailable'].includes(error.code)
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

  function readDetail(
    entry: ManagedSession,
    selection?: DetailReadOptions | { observe: HistoryObservationRequest },
  ): NativeObservation {
    const session = summary(entry);
    const snapshot = snapshotFor(entry);
    const { page, activity, observation } = projectSnapshot(
      session.nativeId,
      snapshot,
      session.activity,
      selection && 'observe' in selection
        ? selection
        : { ...selection, recentTurns: selection?.recentTurns ?? snapshot.ranges.length },
    );
    const { turn } = entry;
    const available = catalog(entry.config);
    return {
      ...(observation && { history: observation }),
      detail: {
        session: { ...session, activity },
        access: turn?.approvals.size
          ? { mode: 'read-only', reason: `${label} 正在等待原生审批。` }
          : turn
            ? { mode: 'read-only', reason: `${label} 正在执行当前轮次。` }
            : { mode: 'reply' },
        ...page,
        canReview: !!turn?.approvals.size,
        canConfigureReply:
          !turn &&
          (!!available.models.length || !!parsePermissionModesFromAcp(entry.config).length),
        ...(available.current && { replySelection: available.current }),
        ...(turn && { interruptibleTurnId: turn.id }),
      },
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
        await Promise.allSettled(
          pending.map(async (p) => (await p.catch(() => undefined))?.close?.()),
        );
      } finally {
        managed.clear();
        locators.close();
      }
    },
  };
}

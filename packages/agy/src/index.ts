import { readAgyAuthFingerprint } from './auth-fingerprint.ts';
import { createAgyCliQuota } from './cli-quota.ts';
import { agyQuotaAttribution } from './quota-attribution.ts';
import { resolveAgyQuotaIdentity } from './quota-identity.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  PierError,
  validateQuestionResponse,
  type Adapter,
  type Approval,
  type Decision,
  type NativeChange,
  type ReplyModels,
} from '@ai-pier/core';
import { type AgyWritersChecker } from './locks.ts';
import { applyAgyPermissionMode } from './permission-mode.ts';
import {
  acquirePresenceProfile,
  invalidatePresence,
  queryPresenceWriters,
} from './presence-snapshot.ts';
import {
  agyFullAccessModeId,
  agyPermissionModes,
  currentSelection,
  parseModelsFromAcp,
  parseModelsFromCli,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
} from './protocol.ts';
import { agyQuestionResult } from './questions.ts';
import { closeSummaryDatabases, readTranscriptSnapshot } from './store.ts';
import { connectAgy, type AgyRpc } from './transport.ts';
import { createAgyTransportPool } from './transport-pool.ts';
import { observeAgyFiles } from './watch.ts';
import { createSessionWorkCoalescer } from './observation/index.ts';

import {
  type ManagedSession,
  type AgyOptions,
  clearIdleTimer,
  diagnostics,
  createSessionRegistry,
  reconcilePendingApprovals,
} from './session.ts';
import { postWriteDeliveryUnknown, preWriteRuntimeUnavailable } from './disconnect-errors.ts';
import { createEventHandler } from './events.ts';
import { createHistory } from './history.ts';
import { createCommands } from './commands.ts';
import { createForkCapability } from './fork-capability.ts';
import { createAgyModelCache, type AgyModelReadOptions } from './model-cache.ts';
import { applyNativeDefaultCatalog, readNativeSettingsModel } from './native-settings.ts';
import { reconcileSubmittedTurns } from './turns.ts';
export type { AgyOptions } from './session.ts';
export type { AgyRpc } from './transport.ts';
export {
  createAgyAppAdapter,
  resolveAppModelSlug,
  type AgyAppAdapter,
  type AgyAppOptions,
} from './app.ts';
export {
  bridgeProtocolVersion,
  createAgyAppBridgeClient,
  defaultBridgeSocketPath,
  defaultSidecarId,
  type AgyAppBridge,
  type BridgeHealth,
} from './app-bridge.ts';
export {
  extractConversationId,
  startAgyAppSidecar,
  type AgentApiRunner,
  type StartSidecarOptions,
} from './app-sidecar.ts';
export { agyPermissionModes, parseModelsFromAcp, parseModelsFromCli } from './protocol.ts';
export {
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
  pierAttachmentHeader,
  extractUserInput,
  formatPromptWithImagePaths,
} from './store.ts';

const execFileAsync = promisify(execFile);
export function createAgyAdapter(options: AgyOptions = {}): Adapter {
  const env = options.env ?? process.env;
  const executable = options.executable ?? 'agy';
  const profile = resolve(
    options.profile ?? env.PIER_AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
  );
  const quota = createAgyCliQuota({
    profile,
    executable,
    env,
    label: 'Agy CLI',
    scope: options.quotaScope,
    accountIdentity: () => resolveAgyQuotaIdentity({ profile, kind: 'cli', env }),
    execute: options.quotaCommand,
    modelGroups: options.quotaModelGroups,
    resolveModels: async () => {
      if (options.listModels) return (await options.listModels()).models;
      ensureModelCacheAuthFresh();
      const cached = modelCache.peek();
      void modelCache.read({ refresh: false }).catch((error: unknown) => {
        diagnostics.publish({
          stage: 'quota-models',
          code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
        });
      });
      return cached?.models;
    },
  });
  const mcp = options.mcp;
  const releasePresence = acquirePresenceProfile(profile);
  const checkWriters: AgyWritersChecker = options.checkWriters
    ? (p, ids) => options.checkWriters!(p, ids)
    : queryPresenceWriters;
  const watchAgyFiles = options.observeFiles ?? observeAgyFiles;

  const observerId = randomUUID();
  const listeners = new Set<(hint: NativeChange) => void>();
  const fileWatchers = new Set<() => void>();
  const streamWatchCoalescer = createSessionWorkCoalescer<NativeChange>({
    merge: (prev, next) => ({
      nativeId: next.nativeId,
      scope: prev.scope === 'session' || next.scope === 'session' ? 'session' : 'messages',
      ...((prev.historyRewritten || next.historyRewritten) && { historyRewritten: true }),
      ...(next.changedTurn !== undefined
        ? { changedTurn: next.changedTurn }
        : prev.changedTurn !== undefined
          ? { changedTurn: prev.changedTurn }
          : {}),
    }),
    run: async (nativeId, change) => {
      const entry = managed.get(nativeId);
      if (entry?.activeTurn?.activeStream) {
        try {
          const local = await readTranscriptSnapshot(profile, nativeId);
          if (!closed && local && entry.activeTurn?.activeStream) {
            reconcileSubmittedTurns(entry, local.messages, local.ranges, false, false);
          }
        } catch (error) {
          diagnostics.publish({
            stage: 'watch-reconcile',
            code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
          });
        }
      }
      if (!closed) publish(change);
    },
    onError: (_nativeId, error) => {
      diagnostics.publish({
        stage: 'watch-reconcile',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
    },
  });
  const registry = createSessionRegistry(() => transportPool.reapDraining());
  const { managed } = registry;
  const replayCaptures = new Map<string, AcpSessionUpdate[]>();

  const modelCache = createAgyModelCache({
    load: async () => {
      try {
        const { stdout } = await execFileAsync(executable, ['models'], {
          env,
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return parseModelsFromCli(stdout);
      } catch (error) {
        diagnostics.publish({
          stage: 'models',
          code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
        });
        throw new PierError(
          'reply_settings_unavailable',
          '无法获取 Agy CLI 可用模型列表，请检查登录状态。',
          503,
        );
      }
    },
  });
  let closed = false;

  const publish = (hint: NativeChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch {
        // Ignore observer listener failures.
      }
    }
  };

  const readAuthFingerprint = () => readAgyAuthFingerprint(profile);
  let modelCacheAuthFingerprint: string | undefined;

  function ensureModelCacheAuthFresh() {
    const current = readAuthFingerprint();
    if (modelCacheAuthFingerprint !== undefined && modelCacheAuthFingerprint !== current) {
      modelCache.clear();
    }
    modelCacheAuthFingerprint = current;
  }

  function currentModels() {
    ensureModelCacheAuthFresh();
    return modelCache.peek();
  }

  function isTransportBusy(rpc: AgyRpc): boolean {
    for (const entry of managed.values()) {
      if (entry.activeTurn?.rpc === rpc) return true;
      for (const pending of entry.pendingApprovals.values()) {
        if (pending.rpc === rpc) return true;
      }
    }
    return false;
  }

  function recordAcpModels(result: AcpSessionInitResult, entry?: ManagedSession) {
    const catalog = parseModelsFromAcp(result, entry?.currentSettings?.model);
    // Only seed the shared model cache from full ACP model listings; configOptions-only
    // responses (e.g. session/set_config_option or config_option_update) omit effort variants
    // and aliases for every non-current model and would poison the cache for subsequent turns.
    if (catalog.models.length > 0 && (result.models?.availableModels?.length ?? 0) > 0) {
      ensureModelCacheAuthFresh();
      modelCache.seed(catalog);
    }
    if (entry && catalog.current) {
      const modelChanged =
        Boolean(catalog.current.model) && catalog.current.model !== entry.currentSettings?.model;
      const currentModel = catalog.current.model ?? entry.currentSettings?.model;
      const activeEntry = currentModel
        ? catalog.models.find((item) => item.id === currentModel)
        : undefined;
      const hasConfigModel = Boolean(
        result.configOptions?.some((opt) => opt.id === 'model' || opt.category === 'model'),
      );
      const hasCurrentModel = Boolean(result.models?.currentModelId || hasConfigModel);
      const dropsEffort =
        modelChanged ||
        (hasCurrentModel &&
          !catalog.current.effort &&
          activeEntry !== undefined &&
          activeEntry.efforts.length === 0);
      const base = dropsEffort
        ? (() => {
            const { effort: _staleEffort, ...rest } = entry.currentSettings ?? {};
            return rest;
          })()
        : entry.currentSettings;
      entry.currentSettings = {
        ...base,
        ...catalog.current,
        ...(entry.skipPermissions && { permissionMode: agyFullAccessModeId }),
      };
    }
    return catalog;
  }

  async function discoverModels(
    fallbackSlug?: string,
    readOptions?: AgyModelReadOptions,
  ): Promise<ReplyModels> {
    if (options.listModels) {
      const catalog = quota.annotateCatalog(await options.listModels());
      if (fallbackSlug) {
        if (!catalog.current) {
          const current = currentSelection(catalog.models, fallbackSlug);
          return { ...catalog, ...(current && { current }) };
        }
        return catalog;
      }
      return applyNativeDefaultCatalog(catalog, await readNativeSettingsModel(profile));
    }
    ensureModelCacheAuthFresh();
    const catalog = quota.annotateCatalog(await modelCache.read(readOptions));
    if (fallbackSlug) {
      const current = currentSelection(catalog.models, fallbackSlug);
      return { ...catalog, ...(current && { current }) };
    }
    return applyNativeDefaultCatalog(catalog, await readNativeSettingsModel(profile));
  }

  const isClosed = () => closed;
  const events = createEventHandler({
    profile,
    registry,
    observerId,
    listeners,
    publish,
    replayCaptures,
    recordAcpModels,
    onTurnSettled: () => transportPool.reconcileAuth(),
  });
  const connector = options.connectRpc ?? connectAgy;
  const transportPool = createAgyTransportPool({
    fixedRpc: options.rpc,
    isClosed,
    connect: (skipPermissions, onClose) =>
      connector({ profile, executable, env, skipPermissions }, onClose),
    onFrame: events.handleRpcFrame,
    readAuthFingerprint,
    isBusy: isTransportBusy,
    maxSessionsPerTransport: options.maxSessionsPerTransport,
    idleTransportTimeoutMs: options.idleTransportTimeoutMs,
    onAuthRotate: ({ slot, draining, drainingCount }) => {
      modelCache.clear();
      modelCacheAuthFingerprint = readAuthFingerprint();
      diagnostics.publish({
        stage: 'transport-rotation',
        slot,
        reason: 'auth_changed',
        draining,
        drainingCount,
      });
    },
    onRecycleRotate: ({ slot, reason, draining, drainingCount, sessionOpens }) => {
      diagnostics.publish({
        stage: 'transport-rotation',
        slot,
        reason,
        draining,
        drainingCount,
        sessionOpens,
      });
    },
    onDrainingSettled: ({ slot, drainingCount, residedMs }) => {
      diagnostics.publish({
        stage: 'transport-drain-settled',
        slot,
        drainingCount,
        residedMs,
      });
    },
  });
  const forkCapability = createForkCapability({
    options,
    executable,
    env,
    isClosed,
    runReadOnlyRpc: transportPool.runReadOnlyRpc,
  });
  const history = createHistory({
    options,
    profile,
    checkWriters,
    managed,
    replayCaptures,
    isClosed,
    runReadOnlyRpc: transportPool.runReadOnlyRpc,
    tryLeaseRpc: transportPool.tryLease,
    recordSessionOpen: transportPool.recordSessionOpen,
    unloadSession: registry.unloadSession,
    recordAcpModels,
    discoverModels,
    currentModels,
    publish,
    forkCapability,
  });
  const commands = createCommands({
    options,
    profile,
    checkWriters,
    registry,
    history,
    isClosed,
    publish,
    transportPool,
    recordAcpModels,
    discoverModels,
    currentModels,
    events,
    forkCapability,
  });
  const create = commands.create;
  const fork = commands.fork;
  if (!create || !fork) throw new Error('Missing Agy command dependencies');
  return {
    agent: 'agy',
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
    sessionProvider: (nativeId) => options.providers?.assigned(nativeId),
    readQuotaAttribution: async (nativeId) => {
      const assigned = options.providers?.assigned(nativeId);
      return assigned && assigned !== 'native'
        ? { channel: 'unknown', reason: 'conflict', observedAt: new Date().toISOString() }
        : agyQuotaAttribution(
            assigned === 'native' &&
              options.providers?.scope?.(nativeId)?.quotaScopeId === quota.scope()?.quotaScopeId &&
              options.providers?.scope?.(nativeId)?.accountGeneration ===
                quota.scope()?.accountGeneration
              ? options.providers?.scope?.(nativeId)
              : undefined,
          );
    },
    supportsTurnDelivery: true,
    supportsImageInput: true,
    supportsPierMcp: !!mcp,
    forkRequiresPrompt: false,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    async permissionModes() {
      return agyPermissionModes;
    },
    ...history.methods,
    ...commands,
    async create(...args) {
      const receipt = await create(...args);
      await options.providers?.remember(receipt.nativeId, 'native', quota.scope());
      return receipt;
    },
    async fork(...args) {
      const receipt = await fork(...args);
      await options.providers?.remember(receipt.nativeId, 'native', quota.scope());
      return receipt;
    },
    async interrupt(nativeId: string, turnId: string) {
      const entry = managed.get(nativeId);
      if (!entry?.activeTurn || entry.activeTurn.turnId !== turnId) {
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      }
      const acquired = entry.rpc
        ? undefined
        : await transportPool.acquire(Boolean(entry.skipPermissions));
      try {
        const rpc = entry.rpc ?? acquired!.rpc;
        if (!rpc.notify) {
          throw new PierError('agy_protocol', '当前 Agy CLI 连接不支持发送中断通知。', 502);
        }
        const { questions } = entry.activeTurn;
        rpc.notify('session/cancel', { sessionId: nativeId });
        invalidatePresence(profile);
        if (questions.size) {
          const ids = [...questions.keys()];
          questions.clear();
          publish({ nativeId, scope: 'session' });
          for (const id of ids) rpc.respond?.(id, { action: 'cancel' });
        }
      } finally {
        acquired?.release();
      }
    },
    async answerQuestion(nativeId, response) {
      const entry = managed.get(nativeId);
      const questions = entry?.activeTurn?.questions;
      const match = questions && [...questions].find(([, q]) => q.card.key === response.key);
      validateQuestionResponse(match?.[1].card, response);
      if (!match || !questions || !entry?.rpc?.respond) {
        throw preWriteRuntimeUnavailable('Agy CLI 连接已断开。');
      }
      const [id, question] = match;
      entry.rpc.respond(id, agyQuestionResult(question, response));
      questions.delete(id);
      publish({ nativeId, scope: 'session' });
    },
    async inspectApprovals(nativeId: string): Promise<Approval[]> {
      await history.resolveStoredOrRpcSession(nativeId);
      const entry = managed.get(nativeId);
      if (!entry?.pendingApprovals.size) return [];
      const staleAt = reconcilePendingApprovals(entry);
      if (staleAt) publish({ nativeId, scope: 'session' });
      return [...entry.pendingApprovals.values()].map((item) => item.card);
    },
    async decideApproval(nativeId: string, key: string, decision: Decision) {
      const entry = managed.get(nativeId);
      const pending = entry?.pendingApprovals.get(key);
      const optionId = pending?.optionFor[decision];
      if (!entry || !pending || !optionId) {
        throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
      }
      // The request id is owned by the exact transport that emitted it. A fresh
      // connection cannot answer it; a dead owner means the request is unanswerable.
      const ownerRpc = pending.rpc;
      if (ownerRpc.closed === true || typeof ownerRpc.respond !== 'function') {
        entry.pendingApprovals.delete(key);
        entry.staleApprovalAt = new Date().toISOString();
        publish({ nativeId, scope: 'session' });
        throw new PierError('approval_stale', '该原生审批所在连接已失效，请重新发送消息。', 409);
      }
      entry.pendingApprovals.delete(key);
      entry.staleApprovalAt = undefined;
      ownerRpc.respond(pending.requestId, {
        outcome: { outcome: 'selected', optionId },
      });
      publish({ nativeId, scope: 'session' });
      transportPool.reapDraining();
    },
    async setPermissionMode(nativeId: string, mode: string) {
      return applyAgyPermissionMode({ registry, history, transportPool, publish }, nativeId, mode);
    },
    async observe(listener: (hint: NativeChange) => void) {
      listeners.add(listener);
      let stopFiles: (() => void) | undefined;
      if (options.watchFiles !== false) {
        try {
          stopFiles = await watchAgyFiles(profile, (change) => {
            const entry = managed.get(change.nativeId);
            if (
              entry?.activeTurn?.activeStream ||
              streamWatchCoalescer.isInFlight(change.nativeId)
            ) {
              void streamWatchCoalescer.schedule(change.nativeId, change);
              return;
            }
            publish(change);
          });
          if (stopFiles) fileWatchers.add(stopFiles);
        } catch (error) {
          diagnostics.publish({
            stage: 'watch',
            code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
          });
        }
      }
      return () => {
        listeners.delete(listener);
        if (stopFiles) {
          fileWatchers.delete(stopFiles);
          stopFiles();
        }
      };
    },
    async close() {
      closed = true;
      streamWatchCoalescer.clear();
      listeners.clear();
      for (const stop of fileWatchers) {
        try {
          stop();
        } catch {
          // Watcher teardown is best-effort; ensure the set is always drained.
        }
      }
      fileWatchers.clear();
      closeSummaryDatabases(join(profile, 'conversation_summaries.db'));
      for (const entry of managed.values()) {
        clearIdleTimer(entry);
        entry.loaded = false;
        entry.rpc = undefined;
        entry.rpcBypass = undefined;
        entry.unloadAfterTurn = false;
        if (entry.activeTurn?.liveTimer) {
          clearTimeout(entry.activeTurn.liveTimer);
          entry.activeTurn.liveTimer = undefined;
        }
        if (entry.activeTurn && !entry.activeTurn.admitted) {
          entry.activeTurn.admitted = true;
          entry.activeTurn.admitReject?.(
            postWriteDeliveryUnknown('Agy CLI 适配器已关闭，未确认消息是否送达，请核对原会话。'),
          );
        }
      }
      await transportPool.close();
      modelCache.clear();
      registry.clear();
      history.clear();
      forkCapability.reset();
      releasePresence();
    },
  };
}

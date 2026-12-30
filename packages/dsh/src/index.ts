import {
  PierError,
  type Adapter,
  type AdapterDetailReadOptions,
  type CatalogScan,
  type HistoryRequest,
  type NativeChange,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type SessionMcpProvider,
  type ToolBodyRef,
} from '@ai-pier/core';
import {
  assertValidDshNativeId,
  cliNotInstalledError,
  findDshExecutable,
  resolveDshConfig,
  type DshAdapterOptions,
} from './config.ts';
import { projectSessionActivity } from './live-projection.ts';
import { DshSessionManager } from './session-manager.ts';
import { listStoredSessions, readStoredSessionMeta, readStoredTranscript } from './storage.ts';
import {
  buildHistoryPage,
  projectTranscriptPage,
  resolveStoredToolBody,
  storedMetaToNativeSession,
} from './transcript.ts';
import { observeDshStorage } from './watch.ts';

export type { DshAdapterOptions, DshConfig, DshParsedOptions, DshRawOptions } from './config.ts';
export { findDshExecutable, resolveDshConfig, resolveDshHome } from './config.ts';

export interface DshNativeSessionRef {
  readonly family: 'dsh';
  readonly storage: string;
  readonly nativeId: string;
}

export interface DshAdapter extends Adapter {
  nativeSessionRef(nativeId: string): DshNativeSessionRef;
}

export interface CreateDshAdapterOptions extends DshAdapterOptions {
  mcp?: SessionMcpProvider;
}

export function createDshAdapter(options: CreateDshAdapterOptions = {}): DshAdapter {
  const {
    env = process.env,
    extraEnv,
    mcp,
    source: explicitSource,
    requestTimeoutMs,
    interruptTimeoutMs,
    idleTimeoutMs,
    ...rawOptions
  } = options;
  const resolved = resolveDshConfig({ ...rawOptions, ...(extraEnv ? { env: extraEnv } : {}) }, env);
  const config = {
    ...resolved,
    ...(explicitSource && { source: explicitSource }),
    ...(requestTimeoutMs !== undefined && { requestTimeoutMs }),
    ...(interruptTimeoutMs !== undefined && { interruptTimeoutMs }),
    ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
  };
  const listeners = new Set<(hint: NativeChange) => void>();
  const stopWatchers = new Set<() => Promise<void>>();
  let closed = false;

  const assertOpen = (): void => {
    if (closed) {
      throw new PierError('dsh_disconnected', 'DeepSeek Harness 适配器已关闭。', 503);
    }
  };

  const publish = (change: NativeChange): void => {
    if (closed) return;
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch (error) {
        process.emitWarning(error instanceof Error ? error.message : String(error), {
          code: 'DSH_OBSERVER',
        });
      }
    }
  };

  const manager = new DshSessionManager({ config, mcp, publish });

  const checkCliInstalled = async (): Promise<boolean> => {
    const found = await findDshExecutable(config.command, config.childEnv);
    return Boolean(found);
  };

  const resolveCombined = (nativeId: string, readOptions?: AdapterDetailReadOptions) => {
    assertValidDshNativeId(nativeId);
    const cold = readStoredTranscript(config, nativeId, {
      proseOnly: readOptions?.proseOnly,
      bypassCache: readOptions?.bypassCache,
    });
    const merged = manager.mergeWithLive(nativeId, cold);
    if (!merged) {
      throw new PierError('session_not_found', '没有找到这段 DeepSeek Harness 会话。', 404);
    }
    return { merged, cold };
  };

  return {
    agent: 'dsh',
    get supportsImageInput() {
      return manager.supportsImageInput;
    },
    get supportsPierMcp() {
      return manager.supportsPierMcp;
    },
    pierMcpAccess: (nativeId) => {
      assertValidDshNativeId(nativeId);
      return mcp?.access(nativeId);
    },

    nativeSessionRef(nativeId: string): DshNativeSessionRef {
      assertValidDshNativeId(nativeId);
      return {
        family: 'dsh',
        storage: config.canonicalStorageRoot,
        nativeId,
      };
    },

    async list(
      reportIssue?: (error: PierError) => void,
      _scan?: CatalogScan,
    ): Promise<NativeSession[]> {
      assertOpen();
      const [installed, storedList] = await Promise.all([
        checkCliInstalled(),
        Promise.resolve().then(() => listStoredSessions(config, reportIssue)),
      ]);
      if (!installed) {
        reportIssue?.(cliNotInstalledError());
      }
      const byId = new Map<string, NativeSession>();
      const storedById = new Map(storedList.map((meta) => [meta.id, meta]));
      for (const meta of storedList) {
        byId.set(meta.id, storedMetaToNativeSession(meta));
      }
      for (const live of manager.listLiveSessions()) {
        const existing = byId.get(live.nativeId);
        const storedMeta = storedById.get(live.nativeId);
        const activity = projectSessionActivity({
          live,
          coldLastTurn: storedMeta?.lastTurn,
        });
        const updatedAt =
          existing && existing.updatedAt > live.updatedAt ? existing.updatedAt : live.updatedAt;
        byId.set(live.nativeId, {
          nativeId: live.nativeId,
          title: existing?.title || live.title,
          cwd: existing?.cwd || live.cwd,
          updatedAt,
          recencyAt: live.recencyAt || updatedAt,
          activity,
        });
      }
      return [...byId.values()].sort((a, b) =>
        a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
      );
    },

    async locate(nativeId: string): Promise<Pick<NativeSession, 'nativeId' | 'cwd'>> {
      assertOpen();
      assertValidDshNativeId(nativeId);
      const meta = readStoredSessionMeta(config, nativeId);
      if (meta) {
        return { nativeId: meta.id, cwd: meta.header.cwd ?? '' };
      }
      const live = manager.getSession(nativeId);
      if (live) {
        return { nativeId: live.nativeId, cwd: live.cwd };
      }
      throw new PierError('session_not_found', '没有找到这段 DeepSeek Harness 会话。', 404);
    },

    async lookup(nativeId: string): Promise<NativeSession> {
      assertOpen();
      assertValidDshNativeId(nativeId);
      const meta = readStoredSessionMeta(config, nativeId);
      const live = manager.getSession(nativeId);
      if (!meta && !live) {
        throw new PierError('session_not_found', '没有找到这段 DeepSeek Harness 会话。', 404);
      }
      const existing = meta ? storedMetaToNativeSession(meta) : undefined;
      if (!live) return existing!;
      const activity = projectSessionActivity({
        live,
        coldLastTurn: meta?.lastTurn,
      });
      const updatedAt =
        existing && existing.updatedAt > live.updatedAt ? existing.updatedAt : live.updatedAt;
      const recencyAt =
        existing?.recencyAt && existing.recencyAt > live.recencyAt
          ? existing.recencyAt
          : live.recencyAt || updatedAt;
      return {
        nativeId: live.nativeId,
        title: existing?.title || live.title,
        cwd: existing?.cwd || live.cwd,
        updatedAt,
        recencyAt,
        activity,
      };
    },

    async read(nativeId: string, readOptions?: AdapterDetailReadOptions): Promise<NativeDetail> {
      assertOpen();
      const { merged } = resolveCombined(nativeId, readOptions);
      const installed = await checkCliInstalled();
      const page = projectTranscriptPage(nativeId, merged.snapshot, readOptions);
      const hasApprovals = merged.approvals.length > 0;
      const isRunning = Boolean(merged.interruptibleTurnId);

      const access: NativeDetail['access'] = !installed
        ? { mode: 'read-only', reason: cliNotInstalledError().message }
        : hasApprovals
          ? { mode: 'read-only', reason: 'DeepSeek Harness 正在等待原生审批。' }
          : isRunning
            ? { mode: 'read-only', reason: 'DeepSeek Harness 正在执行当前轮次。' }
            : { mode: 'reply' };

      // Upstream @deepseek-ai/dsh-acp supports session/set_config_option while idle AND while running
      // (changes take effect from the next model step), so writable sessions keep canConfigureReply: true.
      const canConfigureReply = installed;

      return {
        ...page,
        session: { ...merged.snapshot.session, activity: merged.activity },
        access,
        canConfigureReply,
        resumesOnSend: installed,
        ...(hasApprovals && { canReview: true, approvals: merged.approvals }),
        ...(merged.staleApproval && { staleApproval: merged.staleApproval }),
        ...(merged.interruptibleTurnId && { interruptibleTurnId: merged.interruptibleTurnId }),
        ...(merged.replySelection && { replySelection: merged.replySelection }),
        ...(merged.snapshot.lastReplyModel && { lastReplyModel: merged.snapshot.lastReplyModel }),
        ...(merged.lastFailure && { lastFailure: merged.lastFailure }),
      };
    },

    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      assertOpen();
      const { merged } = resolveCombined(nativeId);
      return buildHistoryPage(
        { nativeId: merged.snapshot.session.nativeId, cwd: merged.snapshot.session.cwd },
        merged.snapshot,
        request,
      );
    },

    async readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
      assertOpen();
      const { merged } = resolveCombined(nativeId);
      return resolveStoredToolBody(
        { nativeId: merged.snapshot.session.nativeId, cwd: merged.snapshot.session.cwd },
        merged.snapshot,
        ref,
      );
    },

    async createModels(cwd: string) {
      assertOpen();
      return manager.createModels(cwd);
    },

    async replyModels(nativeId: string) {
      assertOpen();
      const { merged } = resolveCombined(nativeId);
      return manager.replyModels(
        nativeId,
        merged.snapshot.session.cwd,
        merged.snapshot.session.title,
      );
    },

    async create(cwd, text, images = [], settings, creationOptions) {
      assertOpen();
      return manager.create(cwd, text, images, settings, creationOptions);
    },

    async send(nativeId, text, images = [], settings, context) {
      assertOpen();
      const { merged, cold } = resolveCombined(nativeId);
      const coldTurnCount = cold ? cold.ranges.length : 0;
      const persistedMaxTurnNumber = cold ? cold.maxPersistedTurnNumber : 0;
      return manager.send(
        nativeId,
        merged.snapshot.session.cwd,
        merged.snapshot.session.title,
        text,
        images,
        settings,
        context,
        coldTurnCount,
        persistedMaxTurnNumber,
        Boolean(cold),
      );
    },

    async interrupt(nativeId: string, turnId: string) {
      assertOpen();
      await manager.interrupt(nativeId, turnId);
    },

    async inspectApprovals(nativeId: string) {
      assertOpen();
      return manager.inspectApprovals(nativeId);
    },

    async decideApproval(nativeId: string, key: string, decision) {
      assertOpen();
      manager.decideApproval(nativeId, key, decision);
    },

    async observe(listener: (hint: NativeChange) => void) {
      assertOpen();
      listeners.add(listener);
      let stop: () => Promise<void>;
      try {
        stop = await observeDshStorage(config, publish);
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }
      if (closed) {
        await stop();
        throw new PierError('dsh_disconnected', 'DeepSeek Harness 适配器已关闭。', 503);
      }
      stopWatchers.add(stop);
      return () => {
        listeners.delete(listener);
        stopWatchers.delete(stop);
        void stop();
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      const stops = [...stopWatchers];
      stopWatchers.clear();
      await Promise.allSettled(stops.map((fn) => fn()));
      await manager.close();
    },
  };
}

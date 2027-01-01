import { createClaudeQuotaEvents } from './quota-events.ts';
import { createClaudeQuotaAccountReader, claudeQuotaAttribution } from './quota-attribution.ts';
import { canonicalStoragePath } from './canonical-path.ts';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  PierError,
  agentName,
  nativeProviderId,
  type ActivityWaitItem,
  type Adapter,
  type HistoryObservationRequest,
  type NativeObservation,
  type NativeSession,
  type ReplySettings,
  type SessionMcpProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import {
  claudeMissingCliError,
  resolveClaudeExecutable,
  type ResolvedClaudeExecutable,
} from './executable.ts';
import {
  activeClaudeInventory,
  executablePresent,
  resolveLiveWaiting,
  sessionActivity,
  sessionForkable,
  type Inventory,
} from './activity.ts';
import { createProfileReader } from './profile-reader.ts';
import { trackTurns } from './turn-tracker.ts';
import { providerResolver, readPersistedClaudeModel } from './provider.ts';
import { createWriters } from './writers.ts';
import { createReplyModelReader, type ReplyModelReadOptions } from './reply-models.ts';
import { createPermissionReader } from './permissions.ts';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';
import type { ClaudeHistoryReadOptions } from './history.ts';
import type { ClaudeWaitFile } from './wait-reader.ts';
import { LRUCache } from 'lru-cache';

/** One remembered permission mode per native session; only cold sessions evict. */
const REMEMBERED_PERMISSION_LIMIT = 4_096;
/** Keep each worker RPC bounded so cold scans across hundreds of transcripts never hit 30s timeout. */
const WAIT_RPC_CHUNK_SIZE = 64;

export { readRegistration, type Inventory, type Registration } from './activity.ts';
export { clipClaudePromptTitle, extractClaudeUserPromptTitle } from './summary-cache.ts';
export type { ClaudeWaitFile } from './wait-reader.ts';
export {
  CLAUDE_CLI_INSTALL_COMMAND,
  DEFAULT_CLAUDE_EXECUTABLE,
  resolveClaudeExecutable,
  type ClaudeExecutableSource,
  type ResolveClaudeExecutableOptions,
  type ResolvedClaudeExecutable,
} from './executable.ts';
export type ClaudeOptions = {
  quotaScope?: () => import('@ai-pier/core').LocalQuotaScope;
  quotaAccountInfo?: (cwd?: string) => Promise<unknown>;
  profile?: string;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  /** Optional bundled SDK binary resolver override for deterministic testing. */
  resolveSdkBinary?: () => string | undefined;
};

export function createClaudeAdapter(options: ClaudeOptions = {}): Adapter {
  const env = options.env ?? process.env;
  const profile = options.profile ?? env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const runtimeEnv = claudeEnvironment(env, profile);
  const resolveExecutable = () =>
    resolveClaudeExecutable(options.executable, {
      env: runtimeEnv,
      ...(options.resolveSdkBinary && { resolveSdkBinary: options.resolveSdkBinary }),
    });
  const readQuotaAccount = createClaudeQuotaAccountReader(
    () => resolveExecutable().executable,
    runtimeEnv,
  );
  return createClaudeCompatibleAdapter({
    ...options,
    quotaAccountInfo: options.quotaAccountInfo ?? ((cwd) => readQuotaAccount(cwd ?? profile)),
    agent: 'claude',
    profile,
    executable: resolveExecutable().executable,
    resolveExecutable,
    env,
    permissionMode: 'manual',
    extraArgs: ['--permission-prompts', 'none'],
    allowBypassEscalationFlag: process.getuid?.() !== 0 || Boolean(env.IS_SANDBOX),
    inventory: () => activeClaudeInventory(resolveExecutable().executable, runtimeEnv),
  });
}

function claudeEnvironment(inherited: NodeJS.ProcessEnv, profile: string) {
  const env: NodeJS.ProcessEnv = { ...inherited, CLAUDE_CONFIG_DIR: profile };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT'])
    delete env[key];
  return env;
}

export interface CompatibleOptions {
  quotaScope?: () => import('@ai-pier/core').LocalQuotaScope;
  quotaAccountInfo?: (cwd?: string) => Promise<unknown>;
  agent: string;
  profile: string;
  executable: string;
  resolveExecutable?: () => ResolvedClaudeExecutable;
  env: NodeJS.ProcessEnv;
  permissionMode: string;
  extraArgs?: readonly string[];
  /**
   * Opt-in for CLIs (such as non-root official Claude Code) that require
   * `--allow-dangerously-skip-permissions` at spawn time to accept live
   * `set_permission_mode(bypassPermissions)` control requests. Defaults to
   * `false` because compatible CLIs can reject that flag at startup outside
   * Docker/sandbox environments even under non-bypass permission modes.
   */
  allowBypassEscalationFlag?: boolean;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  inventory(): Promise<Inventory>;
  checkWritable?(): Promise<string | undefined>;
}

export interface ClaudeCompatibleAdapter extends Adapter {
  /** True while this adapter instance holds an in-flight turn or retained process for `nativeId`. */
  hasActiveSessionState(nativeId: string): boolean;
  /** Batch wait-state scan sharing the history worker's incremental LRU cache. */
  readWaitItems(
    files: readonly ClaudeWaitFile[],
    nowMs?: number,
  ): Promise<Map<string, ActivityWaitItem[]>>;
}

export function createClaudeCompatibleAdapter(options: CompatibleOptions): ClaudeCompatibleAdapter {
  const quota = createClaudeQuotaEvents(options.quotaScope, options.quotaAccountInfo);
  const { agent, executable, mcp, providers, permissionMode, inventory: readInventory } = options;
  if (!isAbsolute(options.profile))
    throw new Error('The transcript profile must be an absolute path');
  const resolvedProfile = resolve(options.profile);
  const profile = existsSync(resolvedProfile) ? realpathSync(resolvedProfile) : resolvedProfile;
  const env = claudeEnvironment(options.env, profile);
  const history = createProfileReader(profile);
  const tracker = trackTurns(profile, history, readInventory);
  const { inFlight, withResult } = tracker;
  const currentExecutable = () => options.resolveExecutable?.().executable ?? executable;
  const modelsFor = createReplyModelReader(currentExecutable, env, { agent });
  const permissionModes = createPermissionReader(currentExecutable, env, permissionMode, agent);
  const rememberedPermissions = new LRUCache<string, string>({
    max: REMEMBERED_PERMISSION_LIMIT,
  });
  const rememberedSettings = new LRUCache<string, { model?: string; effort?: string }>({
    max: REMEMBERED_PERMISSION_LIMIT,
  });
  let adapterClosed = false;
  function assertOpen() {
    if (adapterClosed) {
      throw new PierError('runtime_unavailable', `${agentName(agent)} 适配器已关闭。`, 503);
    }
  }
  const defaultPermissionMode =
    permissionMode && permissionMode !== 'manual' ? permissionMode : undefined;

  const resolveProviderLaunch = providerResolver(env, providers);
  const writers = createWriters({
    options,
    profile,
    history,
    tracker,
    quota,
    modelsFor,
    permissionModes,
    rememberedPermissions,
    rememberedSettings,
    resolveProviderLaunch,
    assertOpen,
    isClosed: () => adapterClosed,
  });
  const { accessFor } = writers;
  async function withActivity(
    session: NativeSession,
    inventory: Inventory,
    readOpenTurn = () => history.openTurn(session.nativeId),
    waits?: readonly ActivityWaitItem[],
  ): Promise<NativeSession> {
    const activeInFlight = inFlight.has(session.nativeId);
    const waiting = resolveLiveWaiting(waits, inventory, session.nativeId, {
      inFlight: activeInFlight,
      hasRetained: writers.hasRetained(session.nativeId),
    });
    if (activeInFlight) {
      return {
        ...session,
        activity: { state: 'running', ...(waiting && { waiting }) },
      };
    }
    const activity = writers.ownsIdle(session.nativeId, inventory)
      ? { state: 'idle' as const }
      : await sessionActivity(profile, inventory, session.nativeId, readOpenTurn);
    return {
      ...session,
      activity: waiting ? { ...activity, waiting } : activity,
    };
  }
  async function lookupOriginal(nativeId: string) {
    const [session, inventory] = await Promise.all([history.lookup(nativeId), readInventory()]);
    return { session, inventory };
  }
  function currentReplySelection(
    nativeId: string,
    fallbackModel?: string,
  ): ReplySettings | undefined {
    const retainedSelection = writers.activeSettings(nativeId);
    const rememberedSelection = rememberedSettings.get(nativeId);
    const model = retainedSelection?.model ?? rememberedSelection?.model ?? fallbackModel;
    const effort = retainedSelection?.effort ?? rememberedSelection?.effort;
    const permissionMode =
      retainedSelection?.permissionMode ??
      rememberedPermissions.get(nativeId) ??
      defaultPermissionMode;
    if (!model && !effort && !permissionMode) return undefined;
    return {
      ...(model && { model }),
      ...(effort && { effort }),
      ...(permissionMode && { permissionMode }),
    };
  }
  async function readNative(
    nativeId: string,
    selection?: number | HistoryObservationRequest,
    readOptions?: ClaudeHistoryReadOptions,
  ): Promise<NativeObservation> {
    const [transcript, inventory] = await Promise.all([
      history.read(nativeId, selection, readOptions),
      readInventory(),
    ]);
    const { session, messages, lastReplyModel, openTurn, turns, waiting } = transcript;
    const [access, observed] = await Promise.all([
      accessFor(inventory, session),
      withActivity(session, inventory, async () => openTurn, waiting),
    ]);
    const idle = observed.activity?.state === 'idle';
    const replySelection = currentReplySelection(nativeId, lastReplyModel);
    const canFork = await sessionForkable(session, messages.length > 0 || turns.length > 0);
    const active = access.mode === 'reply' && writers.activeTurn(nativeId);
    return {
      history: transcript.observation,
      detail: {
        session: observed,
        messages,
        access,
        canFork,
        turns: turns.map((turn) =>
          withResult(
            nativeId,
            idle && turn.status === 'running' ? { ...turn, status: 'incomplete' } : turn,
          ),
        ),
        ...(transcript.history && { history: transcript.history }),
        ...(lastReplyModel && { lastReplyModel }),
        ...(replySelection && { replySelection }),
        ...(active && { steerableTurnId: active, interruptibleTurnId: active }),
        ...(access.mode === 'reply' && { canConfigureReply: true }),
      },
    };
  }
  return {
    agent,
    hasActiveSessionState: (nativeId) => inFlight.has(nativeId) || writers.hasRetained(nativeId),
    async readWaitItems(files, nowMs) {
      const waits = new Map<string, ActivityWaitItem[]>();
      if (files.length === 0) return waits;
      for (let i = 0; i < files.length; i += WAIT_RPC_CHUNK_SIZE) {
        const chunk = files.slice(i, i + WAIT_RPC_CHUNK_SIZE);
        const batch = await history.readWaits(chunk, nowMs);
        for (const [path, items] of Object.entries(batch)) {
          if (items.length > 0) waits.set(path, items);
        }
      }
      return waits;
    },
    async nativeSessionRef(nativeId) {
      return { family: 'claude', storage: await canonicalStoragePath(profile), nativeId };
    },
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
    readQuotaAttribution: async (nativeId) => {
      const assigned = providers?.assigned(nativeId);
      if (assigned && assigned !== nativeProviderId)
        return claudeQuotaAttribution(assigned, undefined, undefined);
      const session = await history.lookup(nativeId);
      const account = await quota.account(session.cwd, nativeId);
      const remembered = providers?.scope?.(nativeId),
        current = quota.scope();
      const scope =
        remembered &&
        current &&
        remembered.quotaScopeId === current.quotaScopeId &&
        remembered.accountGeneration === current.accountGeneration
          ? remembered
          : undefined;
      return claudeQuotaAttribution(assigned, account, scope);
    },
    supportsImageInput: true,
    supportsPierMcp: !!mcp,
    supportsDisallowedTools: true,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    supportedWireApis: ['anthropic-messages'],
    forkRequiresPrompt: true,
    sessionProvider: (nativeId) => providers?.assigned(nativeId),
    permissionModes,
    createModels: modelsFor,
    create: writers.create,
    fork: writers.fork,
    observe: tracker.observe,
    locate: history.lookup,
    async close() {
      adapterClosed = true;
      tracker.close();
      await writers.close();
      await history.close();
    },
    async readHistory(nativeId, request) {
      const page = await history.page(nativeId, request);
      return { ...page, turns: page.turns?.map((turn) => withResult(nativeId, turn)) };
    },
    readObserved: readNative,
    async list(reportIssue?: (error: PierError) => void) {
      const [{ sessions, conflict }, inventory, cliPresent] = await Promise.all([
        history.list(),
        readInventory(),
        options.resolveExecutable
          ? Promise.resolve(options.resolveExecutable().present)
          : executablePresent(executable, env),
      ]);
      if (!cliPresent) {
        reportIssue?.(claudeMissingCliError(agent));
      }
      if (conflict) {
        const error = new PierError(conflict.code, conflict.message, conflict.status);
        if (!reportIssue) throw error;
        reportIssue(error);
      }
      return Promise.all(
        sessions.map((session) => withActivity(session, inventory, undefined, session.waitItems)),
      );
    },
    async lookup(nativeId) {
      const { session, inventory } = await lookupOriginal(nativeId);
      return withActivity(session, inventory, undefined, session.waitItems);
    },
    async read(nativeId, options?: InternalDetailReadOptions) {
      const readOptions: ClaudeHistoryReadOptions | undefined =
        options?.bypassCache || options?.proseOnly
          ? {
              ...(options.bypassCache && { bypassCache: true }),
              ...(options.proseOnly && { proseOnly: true }),
            }
          : undefined;
      return (await readNative(nativeId, options?.recentTurns, readOptions)).detail;
    },
    readImage: history.image,
    async replyModels(nativeId, readOptions?: ReplyModelReadOptions) {
      const { session, inventory } = await lookupOriginal(nativeId);
      const access = await accessFor(inventory, session);
      if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
      const inMemory = currentReplySelection(nativeId);
      const persistedModel = inMemory?.model
        ? undefined
        : await readPersistedClaudeModel(history.read, nativeId);
      const selection = currentReplySelection(nativeId, persistedModel);
      const selectedModel = selection?.model;
      const selectedEffort = selection?.effort;
      const selectedPermissionMode = selection?.permissionMode;
      const attachSelection = (catalog: Awaited<ReturnType<typeof modelsFor>>) => {
        if (!selectedModel && !selectedEffort && !selectedPermissionMode) return catalog;
        const currentModel = selectedModel ?? catalog.current?.model;
        return {
          ...catalog,
          current: {
            ...catalog.current,
            ...(currentModel && { model: currentModel }),
            ...(selectedEffort && { effort: selectedEffort }),
            ...(selectedPermissionMode && { permissionMode: selectedPermissionMode }),
          },
        };
      };
      const assigned = providers?.assigned(nativeId);
      if (assigned && assigned !== nativeProviderId) {
        if (providers?.models) {
          const catalog = await providers.models(assigned, {
            refresh: readOptions?.refresh,
            ...(selectedModel && { currentModel: selectedModel }),
            ...(selectedEffort && { currentEffort: selectedEffort }),
          });
          return attachSelection(catalog);
        }
        const profile = providers?.list().find((item) => item.id === assigned);
        if (profile && profile.mode === 'proxy') {
          const names = [
            ...new Set([
              ...(selectedModel ? [selectedModel] : []),
              ...(profile.defaultModel ? [profile.defaultModel] : []),
              ...(profile.models ?? []),
            ]),
          ];
          const fallbackModel = selectedModel ?? profile.defaultModel;
          return {
            controls: { model: true, effort: false },
            ...(fallbackModel || selectedPermissionMode
              ? {
                  current: {
                    ...(fallbackModel && { model: fallbackModel }),
                    ...(selectedPermissionMode && { permissionMode: selectedPermissionMode }),
                  },
                }
              : {}),
            models: names.map((id, index) => ({
              id,
              name: id,
              isDefault: index === 0,
              efforts: [],
              acceptsImages: true,
            })),
          };
        }
      }
      return attachSelection(await modelsFor(session.cwd, readOptions));
    },
    supportsTurnDelivery: true,
    send: writers.send,
    interrupt: writers.interrupt,
    setPermissionMode: writers.setPermissionMode,
  };
}

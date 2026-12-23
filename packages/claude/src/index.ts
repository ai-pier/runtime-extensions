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
  normalizeWaiting,
  validateReplySettings,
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
  sessionActivity,
  sessionForkable,
  type Inventory,
} from './activity.ts';
import { createProfileReader } from './profile-reader.ts';
import { trackTurns } from './turn-tracker.ts';
import { providerResolver, resolveClaudeProxySettings } from './provider.ts';
import { createWriters } from './writers.ts';
import { forkClaude, resumeClaude, type ChildHandle } from './native.ts';
import { normalizeClaudeDisallowedTools } from './native-process.ts';
import { createReplyModelReader, type ReplyModelReadOptions } from './reply-models.ts';
import { createPermissionReader, validatePermissionMode } from './permissions.ts';
import { randomUUID } from 'node:crypto';
import { LRUCache } from 'lru-cache';

/** One remembered permission mode per native session; only cold sessions evict. */
const REMEMBERED_PERMISSION_LIMIT = 4_096;

export { readRegistration, type Inventory, type Registration } from './activity.ts';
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

export function createClaudeCompatibleAdapter(options: CompatibleOptions): Adapter {
  const quota = createClaudeQuotaEvents(options.quotaScope, options.quotaAccountInfo);
  const {
    agent,
    executable,
    mcp,
    providers,
    permissionMode,
    extraArgs,
    inventory: readInventory,
  } = options;
  if (!isAbsolute(options.profile))
    throw new Error('The transcript profile must be an absolute path');
  const resolvedProfile = resolve(options.profile);
  const profile = existsSync(resolvedProfile) ? realpathSync(resolvedProfile) : resolvedProfile;
  const env = claudeEnvironment(options.env, profile);
  const history = createProfileReader(profile);
  const tracker = trackTurns(profile, history, readInventory);
  const { inFlight, holdSession, confirmInput, withResult } = tracker;
  const currentExecutable = () => options.resolveExecutable?.().executable ?? executable;
  const modelsFor = createReplyModelReader(currentExecutable, env, { agent });
  const permissionModes = createPermissionReader(currentExecutable, env, permissionMode, agent);
  const rememberedPermissions = new LRUCache<string, string>({
    max: REMEMBERED_PERMISSION_LIMIT,
  });
  const backgroundChildren = new Set<ChildHandle>();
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
    resolveProviderLaunch,
    assertOpen,
  });
  const { accessFor } = writers;
  async function withActivity(
    session: NativeSession,
    inventory: Inventory,
    readOpenTurn = () => history.openTurn(session.nativeId),
    waits?: readonly ActivityWaitItem[],
  ): Promise<NativeSession> {
    const waiting = normalizeWaiting(waits);
    if (inFlight.has(session.nativeId)) {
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
  async function readNative(
    nativeId: string,
    selection?: number | HistoryObservationRequest,
  ): Promise<NativeObservation> {
    const [transcript, inventory] = await Promise.all([
      history.read(nativeId, selection),
      readInventory(),
    ]);
    const { session, messages, lastReplyModel, openTurn, turns, waiting } = transcript;
    const [access, observed] = await Promise.all([
      accessFor(inventory, session),
      withActivity(session, inventory, async () => openTurn, waiting),
    ]);
    const idle = observed.activity?.state === 'idle';
    const currentPermissionMode = rememberedPermissions.get(nativeId) ?? defaultPermissionMode;
    const canFork = await sessionForkable(
      inventory,
      session,
      access,
      messages.length > 0 || turns.length > 0,
    );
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
        ...(currentPermissionMode && {
          replySelection: { permissionMode: currentPermissionMode },
        }),
        ...(active
          ? { steerableTurnId: active, interruptibleTurnId: active }
          : access.mode === 'reply' && { canConfigureReply: true }),
      },
    };
  }
  return {
    agent,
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
    async create(cwd, text, images, settings, creation) {
      assertOpen();
      await validatePermissionMode(permissionModes, settings?.permissionMode);
      normalizeClaudeDisallowedTools(settings?.disallowedTools);
      const launchProvider = await resolveProviderLaunch(settings?.provider, settings?.model);
      let releaseTransferred = false;
      try {
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(cwd), settings, !!images?.length);
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? await resolveClaudeProxySettings(
              providers,
              launchProvider.providerId,
              launchProvider.defaultModel,
              settings,
            )
          : settings;
        assertOpen();
        const nativeId = randomUUID();
        if (options.quotaScope && !launchProvider.isProxy) await quota.account(cwd, nativeId);
        const access = creation?.pierMcp;
        if (access && !mcp)
          throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
        const mcpServers = access && mcp?.servers(access);
        if (access) mcp!.remember(nativeId, access);
        await providers?.remember(
          nativeId,
          launchProvider.providerId,
          launchProvider.isProxy ? undefined : quota.sessionScope(nativeId),
        );
        let childHandle: ChildHandle | undefined;
        const hold = holdSession(nativeId, creation?.requestId);
        let holdTransferred = false;
        try {
          const receipt = await resumeClaude(
            {
              agent,
              executable: currentExecutable(),
              env: launchProvider.env,
              onQuotaEvent: (raw, id) => quota.ingest(raw, id, launchProvider.providerId),
              mcpServers,
              permissionMode,
              extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
              isClosed: () => adapterClosed,
              onSpawn(handle) {
                releaseTransferred = true;
                holdTransferred = true;
                if (handle) {
                  childHandle = handle;
                  backgroundChildren.add(handle);
                }
              },
            },
            { nativeId, cwd, title: '', updatedAt: new Date().toISOString() },
            text,
            images,
            effectiveSettings,
            true,
            (failed) =>
              confirmInput(nativeId, cwd, creation?.requestId, text, images?.length ?? 0, failed),
            creation?.requestId,
            creation?.onStream && ((update) => creation.onStream!(nativeId, update)),
            undefined,
            async () => {
              if (childHandle) backgroundChildren.delete(childHandle);
              hold.release();
              await launchProvider.release?.();
            },
          );
          await providers?.remember(
            receipt.nativeId,
            launchProvider.providerId,
            launchProvider.isProxy ? undefined : quota.sessionScope(receipt.nativeId),
          );
          if (effectiveSettings?.permissionMode) {
            rememberedPermissions.set(receipt.nativeId, effectiveSettings.permissionMode);
          }
          return receipt;
        } catch (error) {
          if (!holdTransferred) hold.release();
          throw error;
        }
      } catch (error) {
        if (!releaseTransferred) await launchProvider.release?.();
        throw error;
      }
    },
    async fork(nativeId, forkOptions) {
      assertOpen();
      const sourceSession = await history.lookup(nativeId);
      const {
        text = '',
        images = [],
        settings,
        pierMcp,
        requestId = randomUUID(),
        onStream,
      } = forkOptions;
      if (!text.trim() && !images.length) {
        throw new PierError(
          'fork_prompt_required',
          'Claude Code Fork 会话时需要提供首条消息。',
          400,
        );
      }
      await validatePermissionMode(permissionModes, settings?.permissionMode);
      normalizeClaudeDisallowedTools(settings?.disallowedTools);
      const targetProvider =
        settings?.provider ?? providers?.assigned(nativeId) ?? nativeProviderId;
      const launchProvider = await resolveProviderLaunch(targetProvider, settings?.model);
      let releaseTransferred = false;
      let hold: ReturnType<typeof holdSession> | undefined;
      let holdTransferred = false;
      try {
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(sourceSession.cwd), settings, !!images.length);
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? await resolveClaudeProxySettings(
              providers,
              launchProvider.providerId,
              launchProvider.defaultModel,
              settings,
            )
          : settings;
        assertOpen();
        const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
        if (inheritedMcp && !mcp)
          throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
        const mcpServers = inheritedMcp ? mcp!.servers(inheritedMcp) : undefined;
        const candidateId = randomUUID();
        if (options.quotaScope && !launchProvider.isProxy)
          await quota.account(sourceSession.cwd, candidateId);
        hold = holdSession(candidateId, requestId);
        const persistForkBindings = (actualId: string) => {
          hold!.add(actualId);
          if (inheritedMcp) mcp!.remember(actualId, inheritedMcp);
          void providers?.remember(
            actualId,
            launchProvider.providerId,
            launchProvider.isProxy ? undefined : quota.sessionScope(actualId),
          );
        };
        let childHandle: ChildHandle | undefined;
        const receipt = await forkClaude(
          {
            agent,
            executable: currentExecutable(),
            env: launchProvider.env,
            onQuotaEvent: (raw, nativeId) => quota.ingest(raw, nativeId, launchProvider.providerId),
            mcpServers,
            permissionMode,
            extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
            isClosed: () => adapterClosed,
            onSpawn(handle) {
              releaseTransferred = true;
              holdTransferred = true;
              if (handle) {
                childHandle = handle;
                backgroundChildren.add(handle);
              }
            },
          },
          sourceSession,
          candidateId,
          text,
          images,
          (actualId, failed) =>
            confirmInput(actualId, sourceSession.cwd, requestId, text, images.length, failed),
          {
            settings: effectiveSettings,
            requestId,
            onForkedId: persistForkBindings,
            onStream,
            onClose: async () => {
              if (childHandle) backgroundChildren.delete(childHandle);
              hold!.release();
              await launchProvider.release?.();
            },
          },
        );
        persistForkBindings(receipt.nativeId);
        await providers?.remember(
          receipt.nativeId,
          launchProvider.providerId,
          launchProvider.isProxy ? undefined : quota.sessionScope(receipt.nativeId),
        );
        if (effectiveSettings?.permissionMode) {
          rememberedPermissions.set(receipt.nativeId, effectiveSettings.permissionMode);
        }
        return receipt;
      } catch (error) {
        if (!holdTransferred) hold?.release();
        if (!releaseTransferred) await launchProvider.release?.();
        throw error;
      }
    },
    observe: tracker.observe,
    locate: history.lookup,
    async close() {
      adapterClosed = true;
      tracker.close();
      await Promise.all([
        writers.close(),
        ...[...backgroundChildren].map((child) => child.close()),
      ]);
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
    async read(nativeId, options) {
      return (await readNative(nativeId, options?.recentTurns)).detail;
    },
    readImage: history.image,
    async replyModels(nativeId, readOptions?: ReplyModelReadOptions) {
      const { session, inventory } = await lookupOriginal(nativeId);
      const access = await accessFor(inventory, session);
      if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
      const assigned = providers?.assigned(nativeId);
      if (assigned && assigned !== nativeProviderId) {
        if (providers?.models) {
          return providers.models(assigned, { refresh: readOptions?.refresh });
        }
        const profile = providers?.list().find((item) => item.id === assigned);
        if (profile && profile.mode === 'proxy') {
          const names = [
            ...new Set([
              ...(profile.defaultModel ? [profile.defaultModel] : []),
              ...(profile.models ?? []),
            ]),
          ];
          return {
            controls: { model: true, effort: false },
            ...(profile.defaultModel && { current: { model: profile.defaultModel } }),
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
      return modelsFor(session.cwd, readOptions);
    },
    supportsTurnDelivery: true,
    send: writers.send,
    interrupt: writers.interrupt,
    setPermissionMode: writers.setPermissionMode,
  };
}

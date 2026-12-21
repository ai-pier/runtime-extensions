import { createClaudeQuotaEvents } from './quota-events.ts';
import { createClaudeQuotaAccountReader, claudeQuotaAttribution } from './quota-attribution.ts';
import { canonicalStoragePath } from './canonical-path.ts';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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
  type ResolvedProvider,
  type SessionMcpProvider,
  type SessionProviderResolver,
  type TurnSummary,
} from '@ai-pier/core';
import {
  activeClaudeInventory,
  executablePresent,
  readRegistration,
  sessionAccess,
  sessionActivity,
  sessionForkable,
  type Inventory,
} from './activity.ts';
import { createProfileReader } from './profile-reader.ts';
import { observeClaude } from './watch.ts';
import { forkClaude, openNativeContinuation, resumeClaude, type ChildHandle } from './native.ts';
import { createReplyModelReader } from './reply-models.ts';
import { createPermissionReader, validatePermissionMode } from './permissions.ts';
import { randomUUID } from 'node:crypto';
import { LRUCache } from 'lru-cache';

/**
 * Terminal corrections are keyed per native turn and only consulted while a
 * turn is projected. Bound the registry so a long-lived daemon observing a
 * high-volume profile cannot accumulate one entry per historical turn forever.
 */
const RESULT_STATUS_LIMIT = 16_384;
/** One remembered permission mode per native session; only cold sessions evict. */
const REMEMBERED_PERMISSION_LIMIT = 4_096;

export { readRegistration, type Inventory, type Registration } from './activity.ts';
export type ClaudeOptions = {
  quotaScope?: () => import('@ai-pier/core').LocalQuotaScope;
  quotaAccountInfo?: (cwd?: string) => Promise<unknown>;
  profile?: string;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
};

export function createClaudeAdapter(options: ClaudeOptions = {}): Adapter {
  const env = options.env ?? process.env;
  const executable = options.executable ?? 'claude';
  const profile = options.profile ?? env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const readQuotaAccount = createClaudeQuotaAccountReader(
    executable,
    claudeEnvironment(env, profile),
  );
  return createClaudeCompatibleAdapter({
    ...options,
    quotaAccountInfo: options.quotaAccountInfo ?? ((cwd) => readQuotaAccount(cwd ?? profile)),
    agent: 'claude',
    profile,
    executable,
    env,
    permissionMode: 'manual',
    extraArgs: ['--permission-prompts', 'none'],
    inventory: () => activeClaudeInventory(executable, claudeEnvironment(env, profile)),
  });
}

function claudeEnvironment(inherited: NodeJS.ProcessEnv, profile: string) {
  const env: NodeJS.ProcessEnv = { ...inherited, CLAUDE_CONFIG_DIR: profile };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT'])
    delete env[key];
  return env;
}

interface CompatibleOptions {
  quotaScope?: () => import('@ai-pier/core').LocalQuotaScope;
  quotaAccountInfo?: (cwd?: string) => Promise<unknown>;
  agent: string;
  profile: string;
  executable: string;
  env: NodeJS.ProcessEnv;
  permissionMode: string;
  extraArgs?: readonly string[];
  mcp?: SessionMcpProvider;
  providers?: SessionProviderResolver;
  inventory(): Promise<Inventory>;
  checkWritable?(): Promise<string | undefined>;
}

function buildProviderEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolved: ResolvedProvider,
  requestedModel?: string,
): NodeJS.ProcessEnv {
  if (resolved.profile.mode !== 'proxy') return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (resolved.profile.baseUrl) next.ANTHROPIC_BASE_URL = resolved.profile.baseUrl;
  if (resolved.apiKey) {
    next.ANTHROPIC_AUTH_TOKEN = resolved.apiKey;
    next.ANTHROPIC_API_KEY = resolved.apiKey;
  } else {
    delete next.ANTHROPIC_API_KEY;
    delete next.ANTHROPIC_AUTH_TOKEN;
  }
  if (resolved.profile.publicHeaders && Object.keys(resolved.profile.publicHeaders).length) {
    next.ANTHROPIC_CUSTOM_HEADERS = Object.entries(resolved.profile.publicHeaders)
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');
  }
  const effectiveModel = requestedModel?.trim() || resolved.profile.defaultModel;
  if (effectiveModel) {
    next.ANTHROPIC_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_OPUS_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_SONNET_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_HAIKU_MODEL = effectiveModel;
    next.CLAUDE_CODE_SUBAGENT_MODEL = effectiveModel;
  } else {
    delete next.ANTHROPIC_MODEL;
  }
  next.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  next.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  return next;
}

async function writeProviderSettingsFile(
  resolved: ResolvedProvider,
  requestedModel?: string,
): Promise<{ path: string; cleanup: () => Promise<void> } | undefined> {
  if (resolved.profile.mode !== 'proxy') return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-provider-'));
  await chmod(dir, 0o700);
  const settingsPath = join(dir, 'settings.json');
  const effectiveModel = requestedModel?.trim() || resolved.profile.defaultModel;
  const envOverrides: Record<string, string> = {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    ANTHROPIC_AUTH_TOKEN: resolved.apiKey ?? '',
    ANTHROPIC_API_KEY: resolved.apiKey ?? '',
    ANTHROPIC_CUSTOM_HEADERS:
      resolved.profile.publicHeaders && Object.keys(resolved.profile.publicHeaders).length
        ? Object.entries(resolved.profile.publicHeaders)
            .map(([name, value]) => `${name}: ${value}`)
            .join('\n')
        : '',
  };
  if (resolved.profile.baseUrl) envOverrides.ANTHROPIC_BASE_URL = resolved.profile.baseUrl;
  if (effectiveModel) {
    envOverrides.ANTHROPIC_MODEL = effectiveModel;
    envOverrides.ANTHROPIC_DEFAULT_OPUS_MODEL = effectiveModel;
    envOverrides.ANTHROPIC_DEFAULT_SONNET_MODEL = effectiveModel;
    envOverrides.ANTHROPIC_DEFAULT_HAIKU_MODEL = effectiveModel;
    envOverrides.CLAUDE_CODE_SUBAGENT_MODEL = effectiveModel;
  }
  const payload: Record<string, unknown> = {
    env: envOverrides,
    ...(effectiveModel && {
      model: effectiveModel,
      availableModels: [effectiveModel],
    }),
  };
  await writeFile(settingsPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return {
    path: settingsPath,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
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
  const observers = new Set<Awaited<ReturnType<typeof observeClaude>>>();
  const inFlight = new Map<
    string,
    { refs: number; turnIds: Set<string>; pending: Map<string, TurnSummary> }
  >();
  // Some CLI results (e.g. error_max_turns) have no corresponding assistant stop in JSONL.
  const resultStatuses = new LRUCache<string, 'completed' | 'failed'>({
    max: RESULT_STATUS_LIMIT,
  });
  function withResult(nativeId: string, turn: TurnSummary): TurnSummary {
    const active = inFlight.get(nativeId);
    if (active?.turnIds.has(turn.id)) return { ...turn, status: 'running' };
    const status = resultStatuses.get(nativeId + ':' + turn.id);
    return status && turn.status !== 'failed' ? { ...turn, status } : turn;
  }
  function publishTerminal(nativeId: string, turn: TurnSummary) {
    if (turn.status === 'completed' || turn.status === 'failed') {
      const active = inFlight.get(nativeId);
      if (active) {
        active.pending.set(turn.id, turn);
        return;
      }
      for (const observer of observers) observer.terminal(nativeId, turn.id, turn.status);
    }
  }
  function holdSession(initialNativeId: string, initialTurnId?: string) {
    const ids = new Set<string>();
    let released = false;
    const add = (id: string) => {
      if (released || ids.has(id)) return;
      ids.add(id);
      const entry = inFlight.get(id);
      if (entry) {
        entry.refs += 1;
        if (initialTurnId) entry.turnIds.add(initialTurnId);
      } else {
        inFlight.set(id, {
          refs: 1,
          turnIds: new Set(initialTurnId ? [initialTurnId] : []),
          pending: new Map(),
        });
      }
    };
    add(initialNativeId);
    const release = () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const entry = inFlight.get(id);
        if (!entry) continue;
        entry.refs -= 1;
        if (entry.refs > 0) continue;
        inFlight.delete(id);
        for (const turn of entry.pending.values()) {
          publishTerminal(id, withResult(id, turn));
        }
      }
    };
    return { add, release };
  }
  async function canonicalCwd(value: string): Promise<string> {
    return realpath(value).catch(() => resolve(value));
  }
  async function confirmInput(
    nativeId: string,
    cwd: string,
    requestId: string | undefined,
    text: string,
    imageCount: number,
    failed?: boolean,
    previous?: Set<string>,
  ) {
    const { session, turns, messages } = await history.read(nativeId);
    if (session.cwd !== cwd && (await canonicalCwd(session.cwd)) !== (await canonicalCwd(cwd)))
      return;
    // The prompt UUID owns the turn. A result frame has its own, unrelated UUID.
    const candidates = turns.filter(({ id }) =>
      requestId
        ? id === requestId
        : !previous?.has(id) && messages.some((m) => m.role === 'user' && m.turnId === id),
    );
    if (candidates.length !== 1) return;
    const [turn] = candidates;
    const input = messages.filter((m) => m.role === 'user' && m.turnId === turn.id);
    if (
      !input.some((m) => (requestId ? m.sourceMessageId === requestId : !text || m.text === text))
    )
      return;
    if (
      imageCount &&
      input.filter(
        (message) =>
          message.presentation?.kind === 'attachment' &&
          message.presentation.imageSource === 'input',
      ).length < imageCount
    )
      return;
    if (failed === undefined) {
      inFlight.get(nativeId)?.turnIds.add(turn.id);
    } else {
      inFlight.get(nativeId)?.turnIds.delete(turn.id);
    }
    if (failed && turn.status !== 'failed') resultStatuses.set(nativeId + ':' + turn.id, 'failed');
    if (
      failed === false &&
      turn.status === 'running' &&
      messages.some((m) => m.turnId === turn.id && m.phase === 'final_answer' && m.text)
    )
      resultStatuses.set(nativeId + ':' + turn.id, 'completed');
    const confirmed = withResult(nativeId, turn);
    if (failed !== undefined) publishTerminal(nativeId, confirmed);
    return confirmed;
  }
  const modelsFor = createReplyModelReader(executable, env);
  const permissionModes = createPermissionReader(executable, env, permissionMode);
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
  const retained = new Map<
    string,
    {
      identity: string;
      process: ReturnType<typeof openNativeContinuation>;
      timeout?: NodeJS.Timeout;
    }
  >();
  async function resolveProviderLaunch(providerId?: string, requestedModel?: string) {
    const requested = providerId ?? nativeProviderId;
    if (requested === nativeProviderId) {
      return {
        providerId: nativeProviderId,
        isProxy: false,
        env,
        extraArgs: [] as readonly string[],
        fingerprint: nativeProviderId,
        defaultModel: undefined as string | undefined,
        release: undefined as (() => void | Promise<void>) | undefined,
      };
    }
    if (!providers) {
      throw new PierError(
        'provider_unavailable',
        '当前 Claude Code 来源未配置模型通道管理器。',
        409,
      );
    }
    const resolved = await providers.resolve(requested, ['anthropic-messages']);
    const isProxy = resolved.profile.mode === 'proxy';
    const launchEnv = buildProviderEnv(env, resolved, requestedModel);
    let settingsFile: { path: string; cleanup: () => Promise<void> } | undefined;
    try {
      settingsFile = await writeProviderSettingsFile(resolved, requestedModel);
    } catch (error) {
      await resolved.release?.();
      throw error;
    }
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await settingsFile?.cleanup();
      await resolved.release?.();
    };
    const fingerprint = JSON.stringify([
      resolved.profile.id,
      resolved.profile.baseUrl,
      requestedModel ?? resolved.profile.defaultModel,
      resolved.profile.publicHeaders,
      Boolean(resolved.apiKey),
    ]);
    return {
      providerId: resolved.profile.id,
      isProxy,
      env: launchEnv,
      extraArgs: settingsFile ? (['--settings', settingsFile.path] as const) : ([] as const),
      fingerprint,
      defaultModel: resolved.profile.defaultModel,
      release,
    };
  }
  async function accessFor(inventory: Inventory, session: NativeSession) {
    if (inFlight.has(session.nativeId)) {
      return {
        mode: 'read-only' as const,
        reasonCode: 'session_in_use' as const,
        reason: '会话正在执行，请等待当前轮次结束。',
      };
    }
    const access = await sessionAccess(inventory, session, retained.get(session.nativeId)?.process);
    if (access.mode === 'reply' && options.checkWritable) {
      const reason = await options.checkWritable();
      if (reason) return { mode: 'read-only' as const, reason };
    }
    return access;
  }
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
    const activity = await sessionActivity(profile, inventory, session.nativeId, readOpenTurn);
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
        ...(access.mode === 'reply' && { canConfigureReply: true }),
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
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    supportedWireApis: ['anthropic-messages'],
    forkRequiresPrompt: true,
    sessionProvider: (nativeId) => providers?.assigned(nativeId),
    permissionModes,
    createModels: modelsFor,
    async create(cwd, text, images, settings, creation) {
      assertOpen();
      await validatePermissionMode(permissionModes, settings?.permissionMode);
      const launchProvider = await resolveProviderLaunch(settings?.provider, settings?.model);
      let releaseTransferred = false;
      try {
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(cwd), settings, !!images?.length);
        assertOpen();
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? {
              ...settings,
              ...(settings?.model || launchProvider.defaultModel
                ? { model: settings?.model ?? launchProvider.defaultModel }
                : {}),
            }
          : settings;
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
              executable,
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
      const targetProvider =
        settings?.provider ?? providers?.assigned(nativeId) ?? nativeProviderId;
      const launchProvider = await resolveProviderLaunch(targetProvider, settings?.model);
      let releaseTransferred = false;
      let hold: ReturnType<typeof holdSession> | undefined;
      let holdTransferred = false;
      try {
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(sourceSession.cwd), settings, !!images.length);
        assertOpen();
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? {
              ...settings,
              ...(settings?.model || launchProvider.defaultModel
                ? { model: settings?.model ?? launchProvider.defaultModel }
                : {}),
            }
          : settings;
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
            executable,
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
    async observe(publish) {
      const observer = await observeClaude(
        profile,
        readInventory,
        async (nativeId, baseline) => {
          const turns = await history.terminals(nativeId, baseline);
          const active = inFlight.get(nativeId);
          if (!active) {
            return turns.map((turn) => {
              const status = resultStatuses.get(nativeId + ':' + turn.id);
              return status && turn.status !== 'failed' ? { ...turn, status } : turn;
            });
          }
          // The result can still report a CLI-level failure after the assistant has stopped.
          for (const turn of turns) active.pending.set(turn.id, turn);
          return [];
        },
        publish,
      );
      observers.add(observer);
      return () => {
        observers.delete(observer);
        observer.close();
      };
    },
    locate: history.lookup,
    async close() {
      adapterClosed = true;
      for (const observer of observers) observer.close();
      observers.clear();
      await Promise.all([
        ...[...retained.values()].map(({ process }) => process.close()),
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
        executablePresent(executable, env),
      ]);
      if (!cliPresent) {
        reportIssue?.(
          new PierError(
            'cli_not_installed',
            `未检测到本机 ${agentName(agent)} CLI，安装后即可使用（或检查 PATH）。`,
            503,
            'warning',
          ),
        );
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
    async replyModels(nativeId) {
      const { session, inventory } = await lookupOriginal(nativeId);
      const access = await accessFor(inventory, session);
      if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
      const assigned = providers?.assigned(nativeId);
      if (assigned && assigned !== nativeProviderId) {
        if (providers?.models) return providers.models(assigned);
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
      return modelsFor(session.cwd);
    },
    async send(nativeId, text, images, settings, context) {
      assertOpen();
      function checkIdle() {
        if (inFlight.has(nativeId))
          throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
      }
      checkIdle();
      const session = await history.lookup(nativeId);
      const assignedProvider = providers?.assigned(nativeId) ?? nativeProviderId;
      if (settings?.provider && settings.provider !== assignedProvider) {
        throw new PierError(
          'fork_required',
          '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
          409,
        );
      }
      await validatePermissionMode(permissionModes, settings?.permissionMode);
      const launchProvider = await resolveProviderLaunch(assignedProvider, settings?.model);
      let releaseTransferred = false;
      try {
        if (options.quotaScope && !launchProvider.isProxy)
          await quota.account(session.cwd, nativeId);
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(session.cwd), settings, !!images?.length);
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? {
              ...settings,
              ...(settings?.model || launchProvider.defaultModel
                ? { model: settings?.model ?? launchProvider.defaultModel }
                : {}),
            }
          : settings;
        // Ownership can change while discovering models. Check it once, at the
        // point just before launching the original session.
        const access = await accessFor(await readInventory(), session);
        assertOpen();
        checkIdle();
        if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
        const mcpAccess = mcp?.access(nativeId);
        const launch = {
          onQuotaEvent: (raw: unknown, id: string) =>
            quota.ingest(raw, id, launchProvider.providerId),
          agent,
          executable,
          env: launchProvider.env,
          permissionMode,
          extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
          mcpServers: mcpAccess && mcp!.servers(mcpAccess),
        };
        const confirm = (failed: boolean, previous?: Set<string>) =>
          confirmInput(
            nativeId,
            session.cwd,
            context?.requestId,
            text,
            images?.length ?? 0,
            failed,
            previous,
          );
        if (context?.requestId) {
          const identity = JSON.stringify([
            session.cwd,
            effectiveSettings?.model,
            effectiveSettings?.effort,
            effectiveSettings?.permissionMode,
            mcpAccess,
            launchProvider.fingerprint,
          ]);
          let entry = retained.get(nativeId);
          if (entry && !entry.process.ready) {
            throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
          }
          if (entry && entry.identity !== identity) {
            await entry.process.close();
            const fresh = await accessFor(await readInventory(), session);
            assertOpen();
            checkIdle();
            if (fresh.mode === 'read-only') throw new PierError('read_only', fresh.reason, 409);
            entry = undefined;
          }
          if (!entry) {
            const releaseOnClose = launchProvider.release;
            releaseTransferred = true;
            const process = openNativeContinuation(launch, session, effectiveSettings, async () => {
              clearTimeout(retained.get(nativeId)?.timeout);
              retained.delete(nativeId);
              await releaseOnClose?.();
            });
            entry = { identity, process };
            retained.set(nativeId, entry);
          }
          if (!releaseTransferred) await launchProvider.release?.();
          releaseTransferred = true;
          clearTimeout(entry.timeout);
          entry.timeout = undefined;
          const hold = holdSession(nativeId, context.requestId);
          let receipt;
          try {
            receipt = await entry.process.send(
              text,
              images ?? [],
              context.requestId,
              context.onStream,
              confirm,
            );
          } finally {
            hold.release();
          }
          const observedScope = quota.sessionScope(nativeId);
          if (!launchProvider.isProxy && observedScope)
            await providers?.remember(nativeId, launchProvider.providerId, observedScope);
          if (effectiveSettings?.permissionMode) {
            rememberedPermissions.set(nativeId, effectiveSettings.permissionMode);
          }
          if (entry.process.ready) {
            const owner = entry.process;
            const registration = owner.pid ? await readRegistration(profile, owner.pid) : undefined;
            // A result proves this turn ran. Only the native process registry can
            // prove this writer can be kept for a later turn on the original ID.
            if (
              registration?.sessionId !== nativeId ||
              !owner.ready ||
              retained.get(nativeId) !== entry
            ) {
              await owner.close();
              return receipt;
            }
            entry.timeout = setTimeout(() => void owner.close(), 30_000);
            entry.timeout.unref();
            // Keep the most recently used idle writers. Active turns never
            // consume this budget or get evicted by another session.
            retained.delete(nativeId);
            retained.set(nativeId, entry);
            const idle = [...retained.values()].filter((item) => item.process.ready);
            if (idle.length > 4) void idle[0].process.close();
          }
          return receipt;
        }
        if (retained.has(nativeId))
          throw new PierError('send_in_progress', '原会话仍由当前发送进程持有。', 409);
        const hold = holdSession(nativeId);
        try {
          // Without a client UUID only a single new prompt can identify this submission.
          const previous = new Set((await history.read(nativeId)).turns.map(({ id }) => id));
          const receipt = await resumeClaude(
            launch,
            session,
            text,
            images,
            effectiveSettings,
            false,
            undefined,
            context?.requestId,
            context?.onStream,
            (failed) => confirm(failed, previous),
          );
          const observedScope = quota.sessionScope(nativeId);
          if (!launchProvider.isProxy && observedScope)
            await providers?.remember(nativeId, launchProvider.providerId, observedScope);
          if (effectiveSettings?.permissionMode) {
            rememberedPermissions.set(nativeId, effectiveSettings.permissionMode);
          }
          return receipt;
        } finally {
          hold.release();
        }
      } finally {
        if (!releaseTransferred) await launchProvider.release?.();
      }
    },
  };
}

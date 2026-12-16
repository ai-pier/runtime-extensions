import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  PierError,
  nativeProviderId,
  submissionObserved,
  validateReplySettings,
  type Adapter,
  type HistoryObservationRequest,
  type NativeObservation,
  type NativeSession,
  type ReplySettings,
  type ResolvedProvider,
  type SessionMcpProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import {
  activeClaudeInventory,
  readRegistration,
  sessionAccess,
  sessionActivity,
  type Inventory,
} from './activity.ts';
import { createProfileReader } from './profile-reader.ts';
import { observeClaude } from './watch.ts';
import { forkClaude, openNativeContinuation, resumeClaude } from './native.ts';
import { createReplyModelReader } from './reply-models.ts';
import { createPermissionReader, validatePermissionMode } from './permissions.ts';
import { randomUUID } from 'node:crypto';

export { readRegistration, type Inventory, type Registration } from './activity.ts';
export type ClaudeOptions = {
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
  return createClaudeCompatibleAdapter({
    ...options,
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
  const profile = resolve(options.profile);
  const env = claudeEnvironment(options.env, profile);
  const history = createProfileReader(profile);
  const modelsFor = createReplyModelReader(executable, env);
  const permissionModes = createPermissionReader(executable, env, permissionMode);
  const rememberedPermissions = new Map<string, string>();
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
  ): Promise<NativeSession> {
    const activity = await sessionActivity(profile, inventory, session.nativeId, readOpenTurn);
    return { ...session, activity };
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
    const { session, messages, lastReplyModel, openTurn, unfinishedTurns, pageTurns } = transcript;
    const [access, observed] = await Promise.all([
      accessFor(inventory, session),
      withActivity(session, inventory, async () => openTurn),
    ]);
    const incomplete = new Set(
      unfinishedTurns
        .filter(
          (turn) => !turn.latest || (!('reason' in inventory) && !inventory.sessions.has(nativeId)),
        )
        .map(({ id }) => id),
    );
    const currentPermissionMode = rememberedPermissions.get(nativeId) ?? defaultPermissionMode;
    return {
      history: transcript.observation,
      detail: {
        session: observed,
        messages,
        access,
        turns: (pageTurns ?? [...incomplete].map((id) => ({ id }))).map((turn) => ({
          ...turn,
          status: incomplete.has(turn.id) ? 'incomplete' : 'unknown',
        })),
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
    supportsImageInput: true,
    supportsPierMcp: !!mcp,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    supportedWireApis: ['anthropic-messages'],
    forkRequiresPrompt: true,
    sessionProvider: (nativeId) => providers?.assigned(nativeId),
    permissionModes,
    createModels: modelsFor,
    async create(cwd, text, images, settings, creation) {
      await validatePermissionMode(permissionModes, settings?.permissionMode);
      const launchProvider = await resolveProviderLaunch(settings?.provider, settings?.model);
      let releaseTransferred = false;
      try {
        if (!launchProvider.isProxy && (settings?.model || settings?.effort))
          validateReplySettings(await modelsFor(cwd), settings, !!images?.length);
        const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
          ? {
              ...settings,
              ...(settings?.model || launchProvider.defaultModel
                ? { model: settings?.model ?? launchProvider.defaultModel }
                : {}),
            }
          : settings;
        const nativeId = randomUUID();
        const access = creation?.pierMcp;
        if (access && !mcp)
          throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
        const mcpServers = access && mcp?.servers(access);
        if (access) mcp!.remember(nativeId, access);
        if (launchProvider.isProxy) providers!.remember(nativeId, launchProvider.providerId);
        releaseTransferred = true;
        const receipt = await resumeClaude(
          {
            agent,
            executable,
            env: launchProvider.env,
            mcpServers,
            permissionMode,
            extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
          },
          { nativeId, cwd, title: '', updatedAt: new Date().toISOString() },
          text,
          images,
          effectiveSettings,
          true,
          async () => {
            const { session, messages } = await history.read(nativeId);
            return (
              session.cwd === cwd &&
              (creation?.requestId
                ? submissionObserved(messages, creation.requestId)
                : !text ||
                  messages.some((message) => message.role === 'user' && message.text === text)) &&
              (!images?.length ||
                messages.filter(
                  (message) =>
                    message.role === 'user' &&
                    message.presentation?.kind === 'attachment' &&
                    message.presentation.imageSource === 'input',
                ).length >= images.length)
            );
          },
          creation?.requestId,
          creation?.onStream && ((update) => creation.onStream!(nativeId, update)),
          undefined,
          launchProvider.release,
        );
        if (effectiveSettings?.permissionMode) {
          rememberedPermissions.set(receipt.nativeId, effectiveSettings.permissionMode);
        }
        return receipt;
      } catch (error) {
        if (!releaseTransferred) await launchProvider.release?.();
        throw error;
      }
    },
    async fork(nativeId, forkOptions) {
      const sourceSession = await history.lookup(nativeId);
      const { text = '', images = [], settings, pierMcp, requestId, onStream } = forkOptions;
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
      if (!launchProvider.isProxy && (settings?.model || settings?.effort)) {
        try {
          validateReplySettings(await modelsFor(sourceSession.cwd), settings, !!images.length);
        } catch (error) {
          await launchProvider.release?.();
          throw error;
        }
      }
      const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
        ? {
            ...settings,
            ...(settings?.model || launchProvider.defaultModel
              ? { model: settings?.model ?? launchProvider.defaultModel }
              : {}),
          }
        : settings;
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp) {
        await launchProvider.release?.();
        throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
      }
      const mcpServers = inheritedMcp ? mcp!.servers(inheritedMcp) : undefined;
      const candidateId = randomUUID();
      const persistForkBindings = (actualId: string) => {
        if (inheritedMcp) mcp!.remember(actualId, inheritedMcp);
        if (launchProvider.isProxy) providers!.remember(actualId, launchProvider.providerId);
      };
      try {
        const receipt = await forkClaude(
          {
            agent,
            executable,
            env: launchProvider.env,
            mcpServers,
            permissionMode,
            extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
          },
          sourceSession,
          candidateId,
          text,
          images,
          async (actualId) => {
            const { session, messages } = await history.read(actualId);
            return (
              session.cwd === sourceSession.cwd &&
              (requestId
                ? submissionObserved(messages, requestId)
                : !text ||
                  messages.some((message) => message.role === 'user' && message.text === text))
            );
          },
          {
            settings: effectiveSettings,
            requestId,
            onForkedId: persistForkBindings,
            onStream,
            onClose: launchProvider.release,
          },
        );
        persistForkBindings(receipt.nativeId);
        if (effectiveSettings?.permissionMode) {
          rememberedPermissions.set(receipt.nativeId, effectiveSettings.permissionMode);
        }
        return receipt;
      } catch (error) {
        await launchProvider.release?.();
        throw error;
      }
    },
    observe: (publish) => observeClaude(profile, readInventory, publish),
    locate: history.lookup,
    async close() {
      await Promise.all([...retained.values()].map(({ process }) => process.close()));
      await history.close();
    },
    readHistory: history.page,
    readObserved: readNative,
    async list(reportIssue?: (error: PierError) => void) {
      const [{ sessions, conflict }, inventory] = await Promise.all([
        history.list(),
        readInventory(),
      ]);
      if (conflict) {
        const error = new PierError(conflict.code, conflict.message, conflict.status);
        if (!reportIssue) throw error;
        reportIssue(error);
      }
      return Promise.all(sessions.map((session) => withActivity(session, inventory)));
    },
    async lookup(nativeId) {
      const { session, inventory } = await lookupOriginal(nativeId);
      return withActivity(session, inventory);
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
      if (!launchProvider.isProxy && (settings?.model || settings?.effort)) {
        try {
          validateReplySettings(await modelsFor(session.cwd), settings, !!images?.length);
        } catch (error) {
          await launchProvider.release?.();
          throw error;
        }
      }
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
      if (access.mode === 'read-only') {
        await launchProvider.release?.();
        throw new PierError('read_only', access.reason, 409);
      }
      const mcpAccess = mcp?.access(nativeId);
      const launch = {
        agent,
        executable,
        env: launchProvider.env,
        permissionMode,
        extraArgs: [...(extraArgs ?? []), ...launchProvider.extraArgs],
        mcpServers: mcpAccess && mcp!.servers(mcpAccess),
      };
      const confirm = async (requestId: string) => {
        const original = await history.read(nativeId);
        return submissionObserved(original.messages, requestId);
      };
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
          await launchProvider.release?.();
          throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
        }
        if (entry && entry.identity !== identity) {
          await entry.process.close();
          const fresh = await accessFor(await readInventory(), session);
          if (fresh.mode === 'read-only') {
            await launchProvider.release?.();
            throw new PierError('read_only', fresh.reason, 409);
          }
          entry = undefined;
        }
        let releaseTransferred = false;
        if (!entry) {
          const releaseOnClose = launchProvider.release;
          releaseTransferred = true;
          const process = openNativeContinuation(launch, session, effectiveSettings, () => {
            clearTimeout(retained.get(nativeId)?.timeout);
            retained.delete(nativeId);
            void releaseOnClose?.();
          });
          entry = { identity, process };
          retained.set(nativeId, entry);
        }
        if (!releaseTransferred) await launchProvider.release?.();
        clearTimeout(entry.timeout);
        const receipt = await entry.process.send(
          text,
          images ?? [],
          context.requestId,
          context.onStream,
          confirm,
        );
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
      if (retained.has(nativeId)) {
        await launchProvider.release?.();
        throw new PierError('send_in_progress', '原会话仍由当前发送进程持有。', 409);
      }
      try {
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
          confirm,
        );
        if (effectiveSettings?.permissionMode) {
          rememberedPermissions.set(nativeId, effectiveSettings.permissionMode);
        }
        return receipt;
      } finally {
        await launchProvider.release?.();
      }
    },
  };
}

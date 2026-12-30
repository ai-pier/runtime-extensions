import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findReplyModel,
  nativeProviderId,
  normalizeReplyEffortId,
  PierError,
  type ReplySettings,
  type ResolvedProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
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
  const effectiveModel = requestedModel?.trim() || resolved.profile.defaultModel?.trim();
  if (effectiveModel) {
    next.ANTHROPIC_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_OPUS_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_SONNET_MODEL = effectiveModel;
    next.ANTHROPIC_DEFAULT_HAIKU_MODEL = effectiveModel;
    next.ANTHROPIC_SMALL_FAST_MODEL = effectiveModel;
    next.CLAUDE_CODE_SUBAGENT_MODEL = effectiveModel;
    next.CLAUDE_CODE_AUTO_MODE_MODEL = effectiveModel;
  } else {
    delete next.ANTHROPIC_MODEL;
    delete next.ANTHROPIC_DEFAULT_OPUS_MODEL;
    delete next.ANTHROPIC_DEFAULT_SONNET_MODEL;
    delete next.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete next.ANTHROPIC_SMALL_FAST_MODEL;
    delete next.CLAUDE_CODE_SUBAGENT_MODEL;
    delete next.CLAUDE_CODE_AUTO_MODE_MODEL;
  }
  next.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  next.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  next.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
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
  const effectiveModel = requestedModel?.trim() || resolved.profile.defaultModel?.trim();
  const envOverrides: Record<string, string> = {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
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
    envOverrides.ANTHROPIC_SMALL_FAST_MODEL = effectiveModel;
    envOverrides.CLAUDE_CODE_SUBAGENT_MODEL = effectiveModel;
    envOverrides.CLAUDE_CODE_AUTO_MODE_MODEL = effectiveModel;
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
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function resolveClaudeProxySettings(
  providers: SessionProviderResolver | undefined,
  providerId: string,
  defaultModel: string | undefined,
  settings: ReplySettings | undefined,
): Promise<ReplySettings | undefined> {
  const effectiveModel = settings?.model ?? defaultModel;
  let effectiveEffort: string | undefined;
  const normalized = normalizeReplyEffortId(settings?.effort);
  // Fail closed: without an authoritative proxy model catalog, never forward unverified effort.
  if (normalized && providers?.models) {
    try {
      const catalog = await providers.models(providerId, { currentModel: effectiveModel });
      if (catalog.controls?.effort === true && catalog.models.length > 0) {
        const model = findReplyModel(
          catalog.models,
          effectiveModel ??
            catalog.current?.model ??
            catalog.models.find((entry) => entry.isDefault)?.id,
        );
        if (model?.efforts.some((entry) => entry.id === normalized)) {
          effectiveEffort = normalized;
        }
      }
    } catch {
      effectiveEffort = undefined;
    }
  }
  const { effort: _droppedEffort, ...rest } = settings ?? {};
  const merged: ReplySettings = {
    ...rest,
    ...(effectiveModel && { model: effectiveModel }),
    ...(effectiveEffort && { effort: effectiveEffort }),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function providerResolver(env: NodeJS.ProcessEnv, providers?: SessionProviderResolver) {
  return async function resolveProviderLaunch(providerId?: string, requestedModel?: string) {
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
      try {
        await settingsFile?.cleanup();
      } finally {
        await resolved.release?.();
      }
    };
    const fingerprint = JSON.stringify([
      resolved.profile.id,
      resolved.profile.baseUrl,
      requestedModel?.trim() || resolved.profile.defaultModel?.trim(),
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
  };
}

export async function readPersistedClaudeModel(
  read: (nativeId: string, recentTurns?: number) => Promise<{ lastReplyModel?: string }>,
  nativeId: string,
): Promise<string | undefined> {
  try {
    const detail = await read(nativeId, 1);
    return detail.lastReplyModel;
  } catch (error) {
    if (error instanceof PierError) throw error;
    const wrapped = new PierError(
      'source_unavailable',
      '无法读取会话历史模型配置，已中止操作以防止静默切换模型。',
      503,
    );
    wrapped.cause = error;
    throw wrapped;
  }
}

import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import type { ResolvedProvider, SessionProviderResolver } from '@ai-pier/core';
import { providerResolver } from '../src/provider.ts';

function makeProviders(resolved: ResolvedProvider): SessionProviderResolver {
  return {
    list: () => [resolved.profile],
    assigned: () => undefined,
    remember: () => {},
    resolve: async () => resolved,
  };
}

test('Claude proxy provider sets ENABLE_CLAUDEAI_MCP_SERVERS=false in both env and --settings JSON', async () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
  };
  const resolveLaunch = providerResolver(
    baseEnv,
    makeProviders({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19999',
        defaultModel: 'proxy-model',
        hasCredentials: true,
      },
      apiKey: 'fixture-key',
    }),
  );

  const launch = await resolveLaunch('proxy-gw', 'proxy-model');
  try {
    assert.equal(launch.isProxy, true);
    assert.equal(launch.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.equal(launch.env.ANTHROPIC_MODEL, 'proxy-model');
    assert.equal(launch.env.ANTHROPIC_SMALL_FAST_MODEL, 'proxy-model');
    assert.equal(launch.env.CLAUDE_CODE_SUBAGENT_MODEL, 'proxy-model');
    assert.equal(launch.env.CLAUDE_CODE_AUTO_MODE_MODEL, 'proxy-model');
    assert.equal(baseEnv.ENABLE_CLAUDEAI_MCP_SERVERS, 'true');

    const settingsIndex = launch.extraArgs.indexOf('--settings');
    assert.ok(settingsIndex >= 0 && launch.extraArgs[settingsIndex + 1], 'expected --settings arg');
    const settingsPath = launch.extraArgs[settingsIndex + 1];
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
    };
    assert.equal(parsed.env?.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(parsed.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.equal(parsed.env?.ANTHROPIC_MODEL, 'proxy-model');
    assert.equal(parsed.env?.ANTHROPIC_SMALL_FAST_MODEL, 'proxy-model');
    assert.equal(parsed.env?.CLAUDE_CODE_SUBAGENT_MODEL, 'proxy-model');
    assert.equal(parsed.env?.CLAUDE_CODE_AUTO_MODE_MODEL, 'proxy-model');
  } finally {
    await launch.release?.();
  }

  const settingsPath = launch.extraArgs[launch.extraArgs.indexOf('--settings') + 1];
  await assert.rejects(() => stat(settingsPath));
});

test('Claude proxy provider syncs CLAUDE_CODE_AUTO_MODE_MODEL and ANTHROPIC_SMALL_FAST_MODEL, trims defaultModel, and strips stale model envs when unset', async () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    ANTHROPIC_MODEL: 'stale-main',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'stale-opus',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'stale-sonnet',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'stale-haiku',
    ANTHROPIC_SMALL_FAST_MODEL: 'stale-fast',
    CLAUDE_CODE_SUBAGENT_MODEL: 'stale-subagent',
    CLAUDE_CODE_AUTO_MODE_MODEL: 'stale-auto',
  };
  const resolveWithDefault = providerResolver(
    baseEnv,
    makeProviders({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19999',
        defaultModel: '  default-proxy-model  ',
        hasCredentials: true,
      },
      apiKey: 'fixture-key',
    }),
  );

  // Requested model overrides defaultModel
  const overridden = await resolveWithDefault('proxy-gw', 'override-proxy-model');
  try {
    assert.equal(overridden.env.CLAUDE_CODE_AUTO_MODE_MODEL, 'override-proxy-model');
    assert.equal(overridden.env.ANTHROPIC_SMALL_FAST_MODEL, 'override-proxy-model');
    assert.equal(overridden.env.ANTHROPIC_MODEL, 'override-proxy-model');
    assert.equal(overridden.env.CLAUDE_CODE_SUBAGENT_MODEL, 'override-proxy-model');
    const settingsPath = overridden.extraArgs[overridden.extraArgs.indexOf('--settings') + 1];
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
    };
    assert.equal(parsed.env?.CLAUDE_CODE_AUTO_MODE_MODEL, 'override-proxy-model');
    assert.equal(parsed.env?.ANTHROPIC_SMALL_FAST_MODEL, 'override-proxy-model');
  } finally {
    await overridden.release?.();
  }

  // Omitted requestedModel falls back to trimmed profile.defaultModel
  const defaulted = await resolveWithDefault('proxy-gw');
  try {
    assert.equal(defaulted.env.CLAUDE_CODE_AUTO_MODE_MODEL, 'default-proxy-model');
    assert.equal(defaulted.env.ANTHROPIC_SMALL_FAST_MODEL, 'default-proxy-model');
    assert.equal(defaulted.env.ANTHROPIC_MODEL, 'default-proxy-model');
    const settingsPath = defaulted.extraArgs[defaulted.extraArgs.indexOf('--settings') + 1];
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
    };
    assert.equal(parsed.env?.CLAUDE_CODE_AUTO_MODE_MODEL, 'default-proxy-model');
    assert.equal(parsed.env?.ANTHROPIC_SMALL_FAST_MODEL, 'default-proxy-model');
  } finally {
    await defaulted.release?.();
  }

  // When neither requestedModel nor defaultModel is set, all stale model env values are stripped
  const resolveWithoutModel = providerResolver(
    baseEnv,
    makeProviders({
      profile: {
        id: 'proxy-no-model',
        label: 'Proxy No Model',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19999',
        defaultModel: '   ',
        hasCredentials: true,
      },
      apiKey: 'fixture-key',
    }),
  );
  const noModel = await resolveWithoutModel('proxy-no-model');
  try {
    for (const key of [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_SMALL_FAST_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
      'CLAUDE_CODE_AUTO_MODE_MODEL',
    ]) {
      assert.equal(key in noModel.env, false, `expected ${key} stripped from env`);
    }
    const settingsPath = noModel.extraArgs[noModel.extraArgs.indexOf('--settings') + 1];
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
    };
    assert.equal('CLAUDE_CODE_AUTO_MODE_MODEL' in (parsed.env ?? {}), false);
    assert.equal('ANTHROPIC_SMALL_FAST_MODEL' in (parsed.env ?? {}), false);
  } finally {
    await noModel.release?.();
  }
});

test('Claude native provider leaves env untouched and omits --settings', async () => {
  const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  const resolveClean = providerResolver(cleanEnv);

  const defaultNative = await resolveClean(undefined);
  assert.equal(defaultNative.isProxy, false);
  assert.deepEqual(defaultNative.extraArgs, []);
  assert.equal('ENABLE_CLAUDEAI_MCP_SERVERS' in defaultNative.env, false);

  const explicitNative = await resolveClean('native');
  assert.equal(explicitNative.isProxy, false);
  assert.deepEqual(explicitNative.extraArgs, []);
  assert.equal('ENABLE_CLAUDEAI_MCP_SERVERS' in explicitNative.env, false);

  const userOptInEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
  };
  const resolveProfileNative = providerResolver(
    userOptInEnv,
    makeProviders({
      profile: {
        id: 'native-alias',
        label: 'Native Alias',
        mode: 'native',
        wireApi: 'anthropic-messages',
        hasCredentials: false,
      },
    }),
  );
  const profileNative = await resolveProfileNative('native-alias');
  try {
    assert.equal(profileNative.isProxy, false);
    assert.deepEqual(profileNative.extraArgs, []);
    assert.equal(profileNative.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'true');
  } finally {
    await profileNative.release?.();
  }
});

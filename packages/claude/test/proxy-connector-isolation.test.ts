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
    assert.equal(baseEnv.ENABLE_CLAUDEAI_MCP_SERVERS, 'true');

    const settingsIndex = launch.extraArgs.indexOf('--settings');
    assert.ok(settingsIndex >= 0 && launch.extraArgs[settingsIndex + 1], 'expected --settings arg');
    const settingsPath = launch.extraArgs[settingsIndex + 1];
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
    };
    assert.equal(parsed.env?.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(parsed.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  } finally {
    await launch.release?.();
  }

  const settingsPath = launch.extraArgs[launch.extraArgs.indexOf('--settings') + 1];
  await assert.rejects(() => stat(settingsPath));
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

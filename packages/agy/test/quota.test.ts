import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyCliQuota, normalizeAgyQuota } from '../src/cli-quota.ts';
import { createAgyAdapter } from '../src/index.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import {
  APP_STANDALONE_OAUTH_FILENAME,
  UNIFIED_OAUTH_FILENAME,
  parseAgyUnifiedAccountIdentity,
  resolveAgyQuotaIdentity,
} from '../src/quota-identity.ts';
import { agyAppQuotaAttribution } from '../src/quota-attribution.ts';
const scope = { quotaScopeId: 'cli-scope', accountGeneration: 'cli-generation' };
const raw = {
  conversation_id: '',
  status: 'SUCCESS',
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.15676696598529816,
              reset_time: '2026-12-21T03:30:29Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
            { id: 'future', name: 'Future', window: 'future', remaining_fraction: 0.5 },
          ],
        },
      ],
    },
  },
};
test('Agy official zero-turn JSON fraction and optional reset; unknown windows not guessed', () => {
  const snapshot = normalizeAgyQuota(raw, scope, '2026-12-18T00:00:00.000Z', {
    'Gemini Models': ['model-test'],
  });
  assert.equal(snapshot.windows[0].windowSeconds, 604800);
  assert.equal(snapshot.windows[1].windowSeconds, 18000);
  assert.equal(snapshot.windows[1].resetsAt, undefined);
  assert.equal(snapshot.windows[2].windowSeconds, undefined);
  assert.deepEqual(snapshot.windows[0].modelMatch, {
    kind: 'group',
    groupId: 'Gemini Models',
    modelIds: ['model-test'],
  });
  for (const remaining_fraction of [NaN, Infinity, -0.1, 1.1])
    assert.throws(() =>
      normalizeAgyQuota(
        {
          ...raw,
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Test',
                  buckets: [{ id: 'test', name: 'Test', window: '5h', remaining_fraction }],
                },
              ],
            },
          },
        },
        scope,
        '2026-12-18T00:00:00Z',
      ),
    );
  assert.throws(() => normalizeAgyQuota({ ...raw, num_turns: 1 }, scope, '2026-12-18T00:00:00Z'));
});
test('Agy read uses only official usage --json and explicit CLI profile, respects cancellation', async () => {
  let calls = 0;
  const quota = createAgyCliQuota({
    profile: '/isolated/cli-profile',
    executable: 'agy-test',
    scope: () => scope,
    execute: async (executable, args, options) => {
      calls++;
      assert.equal(executable, 'agy-test');
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(options.maxBuffer, 65536);
      assert.equal(options.signal.aborted, false);
      return { stdout: JSON.stringify(raw) };
    },
  });
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
  assert.equal(calls, 1);
  const controller = new AbortController();
  controller.abort(Error('cancelled'));
  await assert.rejects(quota.read({ mode: 'refresh', signal: controller.signal }), /cancelled/);
  assert.equal(calls, 1);
});
test('Agy App reuses the official usage pool but keeps its own source scope', async () => {
  const appScope = { quotaScopeId: 'app-scope', accountGeneration: 'app-generation' };
  let calls = 0;
  const app = createAgyAppAdapter({
    profile: '/isolated/app-profile',
    executable: 'agy-test',
    quotaScope: () => appScope,
    quotaCommand: async (executable, args) => {
      calls++;
      assert.equal(executable, 'agy-test');
      assert.deepEqual(args, ['usage', '--json']);
      return { stdout: JSON.stringify(raw) };
    },
  });
  assert.equal(app.quotaCapabilities?.active, 'supported');
  assert.deepEqual(await app.readQuota?.({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  const refreshed = await app.readQuota?.({ mode: 'refresh' });
  assert.equal(refreshed?.kind, 'available');
  if (refreshed?.kind !== 'available') throw new Error('expected available app quota');
  assert.equal(refreshed.snapshot.scope.quotaScopeId, 'app-scope');
  assert.equal(refreshed.snapshot.scope.accountGeneration, 'app-generation');
  assert.equal((await app.quotaScope?.())?.quotaScopeId, 'app-scope');
  assert.equal(calls, 1);
  assert.equal((await app.readQuotaAttribution?.('test'))?.channel, 'unknown');
  await app.close?.();
});
test('Agy App never fabricates a scope when the host has not verified one', async () => {
  const app = createAgyAppAdapter({
    profile: '/isolated/app-profile',
    executable: 'agy-test',
    quotaCommand: async () => ({ stdout: JSON.stringify(raw) }),
  });
  assert.equal(app.quotaCapabilities?.active, 'supported');
  const result = await app.readQuota?.({ mode: 'refresh' });
  assert.deepEqual(result, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.equal(await app.quotaScope?.(), undefined);
  await app.close?.();
});

test('parseAgyUnifiedAccountIdentity normalizes email, enforces unified=true and never exposes tokens', () => {
  const payload = JSON.stringify({
    token: 'ya29.secret-do-not-leak',
    auth_method: 'consumer',
    unified: true,
    id_token_email: '  Alice.Smith@Example.COM  ',
  });
  const identity = parseAgyUnifiedAccountIdentity(payload);
  assert.equal(identity, 'antigravity:unified:alice.smith@example.com');
  assert.equal(identity?.includes('secret-do-not-leak'), false);
  assert.equal(
    parseAgyUnifiedAccountIdentity(
      JSON.stringify({ unified: false, id_token_email: 'alice@example.com' }),
    ),
    undefined,
  );
  assert.equal(
    parseAgyUnifiedAccountIdentity(JSON.stringify({ unified: true, id_token_email: 'not-email' })),
    undefined,
  );
  assert.equal(parseAgyUnifiedAccountIdentity('{broken-json'), undefined);
});

test('Agy CLI and Agy App resolve identical accountIdentity for unified login and wire App attribution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-shared-identity-'));
  const cliProfile = join(root, 'antigravity-cli');
  const appProfile = join(root, 'antigravity');
  await mkdir(cliProfile, { recursive: true });
  await mkdir(appProfile, { recursive: true });
  await writeFile(
    join(cliProfile, UNIFIED_OAUTH_FILENAME),
    JSON.stringify({
      token: 'secret-token-never-used',
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'DevUser@Example.com',
    }),
  );
  await writeFile(
    join(root, APP_STANDALONE_OAUTH_FILENAME),
    JSON.stringify({
      token: 'secret-app-token',
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'devuser@example.com',
    }),
  );
  try {
    const cliIdentity = resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli' });
    const appIdentity = resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app' });
    assert.equal(cliIdentity, 'antigravity:unified:devuser@example.com');
    assert.equal(appIdentity, cliIdentity);

    const seenIdentities: Array<{ who: string; identity?: string }> = [];
    const sharedScope = { quotaScopeId: 'shared-agy-pool', accountGeneration: 'gen-1' };
    const cli = createAgyAdapter({
      profile: cliProfile,
      executable: 'agy-test',
      watchFiles: false,
      quotaScope: (identity) => {
        seenIdentities.push({ who: 'cli', identity });
        return sharedScope;
      },
      quotaCommand: async () => ({ stdout: JSON.stringify(raw) }),
    });
    const app = createAgyAppAdapter({
      profile: appProfile,
      executable: 'agy-test',
      watchFiles: false,
      quotaScope: (identity) => {
        seenIdentities.push({ who: 'app', identity });
        return sharedScope;
      },
      quotaCommand: async () => ({ stdout: JSON.stringify(raw) }),
    });

    // Both resolve the verified shared scope immediately without needing an in-memory snapshot.
    assert.deepEqual(await cli.quotaScope?.(), sharedScope);
    assert.deepEqual(await app.quotaScope?.(), sharedScope);
    assert.ok(seenIdentities.some((item) => item.who === 'cli' && item.identity === cliIdentity));
    assert.ok(seenIdentities.some((item) => item.who === 'app' && item.identity === appIdentity));

    // App session attribution now binds to native subscription using the verified unified scope.
    const attribution = await app.readQuotaAttribution?.('conv-1');
    assert.equal(attribution?.channel, 'native');
    if (attribution?.channel !== 'native') throw new Error('expected native attribution');
    assert.equal(attribution.nativeMode, 'subscription');
    assert.deepEqual(attribution.scope, sharedScope);

    // Refresh populates distinct source labels while preserving the shared scope.
    const appRefresh = await app.readQuota?.({ mode: 'refresh' });
    assert.equal(appRefresh?.kind, 'available');
    if (appRefresh?.kind === 'available') {
      assert.equal(appRefresh.snapshot.label, 'Agy App');
      assert.deepEqual(appRefresh.snapshot.scope, sharedScope);
    }

    await cli.close?.();
    await app.close?.();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Agy App isolates different accounts, honors custom PIER_AGY_HOME, and rejects external provider conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-isolation-'));
  const cliProfile = join(root, 'antigravity-cli');
  const appProfile = join(root, 'antigravity');
  const customCli = join(root, 'custom-cli');
  await mkdir(cliProfile, { recursive: true });
  await mkdir(appProfile, { recursive: true });
  await mkdir(customCli, { recursive: true });
  try {
    // Missing token files fail closed to undefined.
    assert.equal(resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli' }), undefined);
    assert.equal(resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app' }), undefined);
    assert.equal(agyAppQuotaAttribution(undefined).channel, 'unknown');

    // Different accounts between CLI and standalone App token fail closed (never merge).
    await writeFile(
      join(cliProfile, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'alice@example.com' }),
    );
    await writeFile(
      join(root, APP_STANDALONE_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'bob@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli' }),
      'antigravity:unified:alice@example.com',
    );
    assert.equal(resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app' }), undefined);

    // Direct token inside appProfile keeps distinct account identity isolated from CLI.
    await writeFile(
      join(appProfile, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'bob@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app' }),
      'antigravity:unified:bob@example.com',
    );

    // Custom PIER_AGY_HOME is honored when appProfile has no local token file.
    const secondRoot = join(root, 'custom-env-app');
    const secondApp = join(secondRoot, 'antigravity');
    await mkdir(secondApp, { recursive: true });
    await writeFile(
      join(customCli, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'custom@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({
        profile: secondApp,
        kind: 'app',
        env: { PIER_AGY_HOME: customCli },
      }),
      'antigravity:unified:custom@example.com',
    );

    // External custom provider assignment reports conflict instead of native subscription.
    const appWithExternalProvider = createAgyAppAdapter({
      profile: secondApp,
      env: { PIER_AGY_HOME: customCli },
      watchFiles: false,
      quotaScope: () => ({ quotaScopeId: 'custom-scope', accountGeneration: 'gen-1' }),
      providers: {
        assigned: (id) => (id === 'proxy-session' ? 'custom-proxy' : undefined),
        remember: async () => undefined,
      } as unknown as import('@ai-pier/core').SessionProviderResolver,
    });
    assert.deepEqual(
      (await appWithExternalProvider.readQuotaAttribution?.('proxy-session'))?.channel,
      'unknown',
    );
    const conflict = await appWithExternalProvider.readQuotaAttribution?.('proxy-session');
    if (conflict?.channel === 'unknown') assert.equal(conflict.reason, 'conflict');
    const nativeApp = await appWithExternalProvider.readQuotaAttribution?.('native-session');
    assert.equal(nativeApp?.channel, 'native');
    await appWithExternalProvider.close?.();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

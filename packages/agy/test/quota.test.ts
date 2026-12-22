import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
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

test('Agy CLI and Agy App resolve identical accountIdentity for unified login, wire App attribution, and detach on logout', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'pier-agy-shared-identity-'));
  const geminiRoot = join(fakeHome, '.gemini');
  const cliProfile = join(geminiRoot, 'antigravity-cli');
  const appProfile = join(geminiRoot, 'antigravity');
  const env = { HOME: fakeHome };
  await mkdir(cliProfile, { recursive: true });
  await mkdir(appProfile, { recursive: true });
  const cliTokenPath = join(cliProfile, UNIFIED_OAUTH_FILENAME);
  await writeFile(
    cliTokenPath,
    JSON.stringify({
      token: 'secret-token-never-used',
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'DevUser@Example.com',
    }),
  );
  await writeFile(
    join(geminiRoot, APP_STANDALONE_OAUTH_FILENAME),
    JSON.stringify({
      token: 'secret-app-token',
      auth_method: 'consumer',
      unified: true,
      id_token_email: 'devuser@example.com',
    }),
  );
  try {
    const cliIdentity = resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli', env });
    const appIdentity = resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app', env });
    assert.equal(cliIdentity, 'antigravity:unified:devuser@example.com');
    assert.equal(appIdentity, cliIdentity);

    const seenIdentities: Array<{ who: string; identity?: string }> = [];
    const sharedScope = { quotaScopeId: 'shared-agy-pool', accountGeneration: 'gen-1' };
    const detachedScope = { quotaScopeId: 'detached-pool', accountGeneration: 'gen-detached' };
    const cli = createAgyAdapter({
      profile: cliProfile,
      executable: 'agy-test',
      env,
      watchFiles: false,
      quotaScope: (identity) => {
        seenIdentities.push({ who: 'cli', identity });
        return identity ? sharedScope : detachedScope;
      },
      quotaCommand: async () => ({ stdout: JSON.stringify(raw) }),
    });
    const app = createAgyAppAdapter({
      profile: appProfile,
      executable: 'agy-test',
      env,
      watchFiles: false,
      quotaScope: (identity) => {
        seenIdentities.push({ who: 'app', identity });
        return identity ? sharedScope : detachedScope;
      },
      quotaCommand: async () => ({ stdout: JSON.stringify(raw) }),
    });

    // Both resolve the verified shared scope immediately without needing an in-memory snapshot.
    assert.deepEqual(await cli.quotaScope?.(), sharedScope);
    assert.deepEqual(await app.quotaScope?.(), sharedScope);
    assert.ok(seenIdentities.some((item) => item.who === 'cli' && item.identity === cliIdentity));
    assert.ok(seenIdentities.some((item) => item.who === 'app' && item.identity === appIdentity));

    // App session attribution binds to native subscription using the verified unified scope.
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

    // P0-1: Logout / identity file removal immediately clears cached snapshot, returns undefined scope,
    // notifies host with undefined identity to durably detach, and resets attribution to missing-provenance.
    await unlink(cliTokenPath);
    assert.equal(await app.quotaScope?.(), undefined);
    assert.deepEqual(await app.readQuota?.({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
    const afterLogoutAttr = await app.readQuotaAttribution?.('conv-1');
    assert.equal(afterLogoutAttr?.channel, 'unknown');
    if (afterLogoutAttr?.channel === 'unknown') {
      assert.equal(afterLogoutAttr.reason, 'missing-provenance');
    }
    assert.ok(seenIdentities.some((item) => item.who === 'app' && item.identity === undefined));

    await cli.close?.();
    await app.close?.();
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('Agy identity fails closed on symlinks, standalone mismatch despite direct app token, custom profiles, and external provider conflict', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'pier-agy-isolation-'));
  const geminiRoot = join(fakeHome, '.gemini');
  const cliProfile = join(geminiRoot, 'antigravity-cli');
  const appProfile = join(geminiRoot, 'antigravity');
  const customProfile = join(fakeHome, 'custom-cli');
  const env = { HOME: fakeHome };
  await mkdir(cliProfile, { recursive: true });
  await mkdir(appProfile, { recursive: true });
  await mkdir(customProfile, { recursive: true });
  try {
    // Missing token files fail closed to undefined.
    assert.equal(resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli', env }), undefined);
    assert.equal(resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app', env }), undefined);
    assert.equal(agyAppQuotaAttribution(undefined).channel, 'unknown');

    // P1-1: Token file symlinks are strictly rejected (O_NOFOLLOW / ELOOP).
    const externalFile = join(fakeHome, 'real-token.json');
    await writeFile(
      externalFile,
      JSON.stringify({ unified: true, id_token_email: 'symlink@example.com' }),
    );
    await symlink(externalFile, join(cliProfile, UNIFIED_OAUTH_FILENAME));
    assert.equal(resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli', env }), undefined);
    await unlink(join(cliProfile, UNIFIED_OAUTH_FILENAME));

    // P1-1: Parent directory symlinks (.gemini or .gemini/antigravity-cli) are strictly rejected.
    const symlinkHome = join(fakeHome, 'parent-symlink-home');
    const realBackingDir = join(fakeHome, 'backing-cli-dir');
    await mkdir(join(symlinkHome, '.gemini'), { recursive: true });
    await mkdir(realBackingDir, { recursive: true });
    await writeFile(
      join(realBackingDir, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'parent-link@example.com' }),
    );
    await symlink(realBackingDir, join(symlinkHome, '.gemini', 'antigravity-cli'));
    assert.equal(
      resolveAgyQuotaIdentity({
        profile: join(symlinkHome, '.gemini', 'antigravity-cli'),
        kind: 'cli',
        env: { HOME: symlinkHome },
      }),
      undefined,
    );

    // P1-1: Host-level symlinked HOME (e.g. /home/user -> /data00/home/user) still works when
    // .gemini and subdirs beneath canonical HOME are real directories.
    const homeAlias = join(fakeHome, 'home-alias');
    const realHomeTarget = join(fakeHome, 'real-home-target');
    await mkdir(join(realHomeTarget, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(
      join(realHomeTarget, '.gemini', 'antigravity-cli', UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'aliased@example.com' }),
    );
    await symlink(realHomeTarget, homeAlias);
    assert.equal(
      resolveAgyQuotaIdentity({
        profile: join(realHomeTarget, '.gemini', 'antigravity-cli'),
        kind: 'cli',
        env: { HOME: homeAlias },
      }),
      'antigravity:unified:aliased@example.com',
    );

    // P1-1: Custom profile directory not matching <HOME>/.gemini/antigravity-cli fails closed
    // because `agy usage --json` always reads <HOME>/.gemini/antigravity-cli.
    await writeFile(
      join(customProfile, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'custom@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({
        profile: customProfile,
        kind: 'cli',
        env: { HOME: fakeHome, PIER_AGY_HOME: customProfile },
      }),
      undefined,
    );
    assert.equal(
      resolveAgyQuotaIdentity({
        profile: join(fakeHome, 'custom-app'),
        kind: 'app',
        env: { HOME: fakeHome, PIER_AGY_HOME: customProfile },
      }),
      undefined,
    );

    // P1-1: Even if direct app token matches CLI, a conflicting or unified=false standalone
    // Desktop App token forces fail-closed undefined (never bypassed).
    await writeFile(
      join(cliProfile, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'alice@example.com' }),
    );
    await writeFile(
      join(appProfile, UNIFIED_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'alice@example.com' }),
    );
    await writeFile(
      join(geminiRoot, APP_STANDALONE_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'bob@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({ profile: cliProfile, kind: 'cli', env }),
      'antigravity:unified:alice@example.com',
    );
    assert.equal(resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app', env }), undefined);

    // Standalone token with unified:false also fails closed.
    await writeFile(
      join(geminiRoot, APP_STANDALONE_OAUTH_FILENAME),
      JSON.stringify({ unified: false, id_token_email: 'alice@example.com' }),
    );
    assert.equal(resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app', env }), undefined);

    // Align standalone token with CLI -> now both agree and resolve.
    await writeFile(
      join(geminiRoot, APP_STANDALONE_OAUTH_FILENAME),
      JSON.stringify({ unified: true, id_token_email: 'alice@example.com' }),
    );
    assert.equal(
      resolveAgyQuotaIdentity({ profile: appProfile, kind: 'app', env }),
      'antigravity:unified:alice@example.com',
    );

    // External custom provider assignment reports conflict instead of native subscription.
    const appWithExternalProvider = createAgyAppAdapter({
      profile: appProfile,
      env,
      watchFiles: false,
      quotaScope: () => ({ quotaScopeId: 'custom-scope', accountGeneration: 'gen-1' }),
      providers: {
        assigned: (id: string) => (id === 'proxy-session' ? 'custom-proxy' : undefined),
        remember: async () => undefined,
      } as unknown as import('@ai-pier/core').SessionProviderResolver,
    });
    const conflict = await appWithExternalProvider.readQuotaAttribution?.('proxy-session');
    assert.equal(conflict?.channel, 'unknown');
    if (conflict?.channel === 'unknown') assert.equal(conflict.reason, 'conflict');
    const nativeApp = await appWithExternalProvider.readQuotaAttribution?.('native-session');
    assert.equal(nativeApp?.channel, 'native');
    await appWithExternalProvider.close?.();
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

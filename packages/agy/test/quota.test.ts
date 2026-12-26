import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyCliQuota, normalizeAgyQuota } from '../src/cli-quota.ts';
import {
  annotateAgyCatalogQuotaGroups,
  parseAgyGroupDeclaredModels,
  resolveAgyQuotaModelGroups,
} from '../src/quota-model-groups.ts';
import { parseModelsFromCli } from '../src/protocol.ts';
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

test('Agy CLI and Agy App dynamically bind dual quota groups from usage descriptions with strict isolation', async () => {
  const cliModelsStdout = [
    'Fetching available models...',
    'alpha-pro-high\tAlpha Pro (High)',
    'alpha-pro-medium\tAlpha Pro (Medium)',
    'beta-flash-low\tBeta Flash (Low)',
    'orch-alpha\tOrchestrator (Alpha)',
    'partner-opus-high\tPartner Opus (High)',
    'partner-opus-medium\tPartner Opus (Medium)',
    'partner-sonnet-low\tPartner Sonnet (Low)',
    'unlisted-local\tUnlisted Local',
  ].join('\n');
  const parsedCatalog = parseModelsFromCli(cliModelsStdout);

  const dualUsage = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Primary Models',
            description: 'Models within this group: Alpha Pro, Beta Flash, Orchestrator (Alpha)',
            buckets: [
              {
                id: 'primary-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.78,
                reset_time: '2026-12-28T03:30:29Z',
              },
            ],
          },
          {
            name: 'Partner Models',
            description: 'Models within this group: Partner Opus, Partner Sonnet',
            buckets: [
              {
                id: 'partner-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.11,
                reset_time: '2026-12-26T03:33:26Z',
              },
            ],
          },
        ],
      },
    },
  };

  assert.deepEqual(parseAgyGroupDeclaredModels(dualUsage.command.data.groups[0].description), [
    'Alpha Pro',
    'Beta Flash',
    'Orchestrator (Alpha)',
  ]);

  // Ambiguous model listed in both groups fails closed and is excluded from both pools.
  const ambiguousResolved = resolveAgyQuotaModelGroups(
    [
      { name: 'Group A', description: 'Models within this group: Alpha Pro' },
      { name: 'Group B', description: 'Models within this group: Alpha Pro, Partner Opus' },
    ],
    parsedCatalog.models,
  );
  assert.equal(ambiguousResolved['Group A'], undefined);
  assert.ok(ambiguousResolved['Group B']?.includes('partner-opus'));
  assert.equal(ambiguousResolved['Group B']?.includes('alpha-pro'), false);

  // 1. Agy CLI adapter dynamically populates modelMatch.modelIds and ReplyModel.quotaGroupRef.
  const cli = createAgyAdapter({
    profile: '/isolated/cli-dynamic-groups',
    executable: 'agy-test',
    watchFiles: false,
    quotaScope: () => scope,
    quotaCommand: async () => ({ stdout: JSON.stringify(dualUsage) }),
    listModels: async () => parsedCatalog,
  });
  const cliQuota = await cli.readQuota!({ mode: 'refresh' });
  assert.equal(cliQuota.kind, 'available');
  if (cliQuota.kind !== 'available') throw new Error('expected available CLI quota');

  const primaryWin = cliQuota.snapshot.windows.find(
    (w) => w.id === 'Primary Models:primary-weekly',
  )!;
  const partnerWin = cliQuota.snapshot.windows.find(
    (w) => w.id === 'Partner Models:partner-weekly',
  )!;
  assert.equal(primaryWin.modelMatch.kind, 'group');
  assert.equal(partnerWin.modelMatch.kind, 'group');
  if (primaryWin.modelMatch.kind === 'group' && partnerWin.modelMatch.kind === 'group') {
    assert.ok(primaryWin.modelMatch.modelIds?.includes('alpha-pro'));
    assert.ok(primaryWin.modelMatch.modelIds?.includes('alpha-pro-high'));
    assert.ok(primaryWin.modelMatch.modelIds?.includes('beta-flash'));
    assert.ok(primaryWin.modelMatch.modelIds?.includes('orch-alpha'));
    assert.equal(primaryWin.modelMatch.modelIds?.includes('partner-opus'), false);
    assert.equal(primaryWin.modelMatch.modelIds?.includes('unlisted-local'), false);

    assert.ok(partnerWin.modelMatch.modelIds?.includes('partner-opus'));
    assert.ok(partnerWin.modelMatch.modelIds?.includes('partner-sonnet'));
    assert.equal(partnerWin.modelMatch.modelIds?.includes('alpha-pro'), false);
    assert.equal(partnerWin.modelMatch.modelIds?.includes('unlisted-local'), false);
  }

  const annotatedCli = await cli.createModels!('/tmp');
  assert.equal(
    annotatedCli.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    'Primary Models',
  );
  assert.equal(
    annotatedCli.models.find((m) => m.id === 'orch-alpha')?.quotaGroupRef,
    'Primary Models',
  );
  assert.equal(
    annotatedCli.models.find((m) => m.id === 'partner-opus')?.quotaGroupRef,
    'Partner Models',
  );
  assert.equal(
    annotatedCli.models.find((m) => m.id === 'unlisted-local')?.quotaGroupRef,
    undefined,
  );
  await cli.close?.();

  // 2. Agy App adapter also resolves dynamic groups without bleeding into tier models.
  const app = createAgyAppAdapter({
    profile: '/isolated/app-dynamic-groups',
    executable: 'agy-test',
    watchFiles: false,
    allowCreate: true,
    bridge: {
      health: async () => ({ ok: true, protocolVersion: 1, canSend: true, canCreate: true }),
      create: async () => ({ conversationId: 'conv-1' }),
      send: async () => ({ conversationId: 'conv-1' }),
    },
    quotaScope: () => ({ quotaScopeId: 'app-scope', accountGeneration: 'app-gen' }),
    quotaCommand: async () => ({ stdout: JSON.stringify(dualUsage) }),
    listModels: async () => parsedCatalog,
  });
  const appQuota = await app.readQuota!({ mode: 'refresh' });
  assert.equal(appQuota.kind, 'available');
  if (appQuota.kind !== 'available') throw new Error('expected available App quota');

  const appPartner = appQuota.snapshot.windows.find(
    (w) => w.id === 'Partner Models:partner-weekly',
  )!;
  assert.equal(appPartner.modelMatch.kind, 'group');
  if (appPartner.modelMatch.kind === 'group') {
    assert.ok(appPartner.modelMatch.modelIds?.includes('partner-sonnet'));
    assert.equal(appPartner.modelMatch.modelIds?.includes('alpha-pro'), false);
    assert.equal(appPartner.modelMatch.modelIds?.includes('pro'), false);
  }

  const annotatedApp = await app.createModels!('/tmp');
  assert.equal(
    annotatedApp.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    'Primary Models',
  );
  assert.equal(
    annotatedApp.models.find((m) => m.id === 'partner-sonnet')?.quotaGroupRef,
    'Partner Models',
  );
  assert.equal(annotatedApp.models.find((m) => m.id === 'pro')?.quotaGroupRef, undefined);

  // Explicit override takes precedence over description parsing.
  const overridden = annotateAgyCatalogQuotaGroups(parsedCatalog, dualUsage.command.data.groups, {
    'Custom Pool': ['unlisted-local'],
  });
  assert.equal(
    overridden.models.find((m) => m.id === 'unlisted-local')?.quotaGroupRef,
    'Custom Pool',
  );
  await app.close?.();
});

test('Agy enforces cross-group uniqueness across explicit+dynamic+aliases, clears descriptors on account switch, and emits diagnostics on model failure', async () => {
  const modelsWithSharedAlias = [
    {
      id: 'alpha-pro',
      name: 'Alpha Pro',
      aliases: ['alpha-pro-high', 'shared-alias'],
      efforts: [{ id: 'high', description: 'High' }],
      acceptsImages: true,
    },
    {
      id: 'partner-opus',
      name: 'Partner Opus',
      aliases: ['partner-opus-high', 'shared-alias'],
      efforts: [{ id: 'high', description: 'High' }],
      acceptsImages: true,
    },
    {
      id: 'beta-flash',
      name: 'Beta Flash',
      aliases: ['beta-flash-low'],
      efforts: [{ id: 'low', description: 'Low' }],
      acceptsImages: true,
    },
  ];

  // 1. Shared alias across two dynamic groups excludes BOTH conflicting models fail-closed.
  const sharedAliasResolved = resolveAgyQuotaModelGroups(
    [
      { name: 'Primary Models', description: 'Models within this group: Alpha Pro, Beta Flash' },
      { name: 'Partner Models', description: 'Models within this group: Partner Opus' },
    ],
    modelsWithSharedAlias,
  );
  assert.deepEqual(sharedAliasResolved['Primary Models'], ['beta-flash', 'beta-flash-low']);
  assert.equal(sharedAliasResolved['Partner Models'], undefined);

  // 2. Explicit group vs dynamic group conflict excludes the contested model from BOTH groups.
  const cleanModels = modelsWithSharedAlias.map((m) => ({
    ...m,
    aliases: m.aliases.filter((a) => a !== 'shared-alias'),
  }));
  const explicitVsDynamic = resolveAgyQuotaModelGroups(
    [
      { name: 'Primary Models', description: 'Models within this group: Alpha Pro, Beta Flash' },
      { name: 'Partner Models', description: 'Models within this group: Partner Opus' },
    ],
    cleanModels,
    { 'Partner Models': ['alpha-pro-high', 'partner-opus'] },
  );
  assert.deepEqual(explicitVsDynamic['Primary Models'], ['beta-flash', 'beta-flash-low']);
  assert.deepEqual(explicitVsDynamic['Partner Models'], ['partner-opus', 'partner-opus-high']);

  const annotatedConflict = annotateAgyCatalogQuotaGroups(
    { controls: { model: true, effort: true }, models: cleanModels },
    [
      { name: 'Primary Models', description: 'Models within this group: Alpha Pro, Beta Flash' },
      { name: 'Partner Models', description: 'Models within this group: Partner Opus' },
    ],
    { 'Partner Models': ['alpha-pro-high', 'partner-opus'] },
  );
  assert.equal(
    annotatedConflict.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    undefined,
  );
  assert.equal(
    annotatedConflict.models.find((m) => m.id === 'beta-flash')?.quotaGroupRef,
    'Primary Models',
  );
  assert.equal(
    annotatedConflict.models.find((m) => m.id === 'partner-opus')?.quotaGroupRef,
    'Partner Models',
  );

  // 3. Account switch clears prior account's groupDescriptors so annotateCatalog never leaks across accounts.
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let activeScope = scopeA;
  const usagePayload = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Primary Models',
            description: 'Models within this group: Alpha Pro',
            buckets: [
              {
                id: 'primary-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.78,
              },
            ],
          },
        ],
      },
    },
  };
  const cli = createAgyAdapter({
    profile: '/isolated/cli-scope-switch',
    executable: 'agy-test',
    watchFiles: false,
    quotaScope: () => activeScope,
    quotaCommand: async () => ({ stdout: JSON.stringify(usagePayload) }),
    listModels: async () => ({ controls: { model: true, effort: true }, models: cleanModels }),
  });
  assert.equal((await cli.readQuota!({ mode: 'refresh' })).kind, 'available');
  const beforeSwitch = await cli.createModels!('/tmp');
  assert.equal(
    beforeSwitch.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    'Primary Models',
  );
  activeScope = scopeB;
  const afterSwitch = await cli.createModels!('/tmp');
  assert.equal(afterSwitch.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef, undefined);
  await cli.close?.();

  // 4. Model discovery failure during quota refresh emits diagnostic instead of silent swallow.
  const events: Array<Record<string, unknown>> = [];
  const onEvent = (msg: unknown) => events.push(msg as Record<string, unknown>);
  channel('ai-pier.agy.quota').subscribe(onEvent);
  try {
    const quota = createAgyCliQuota({
      profile: '/isolated/cli-diag',
      executable: 'agy-test',
      scope: () => scopeA,
      execute: async () => ({ stdout: JSON.stringify(usagePayload) }),
      resolveModels: async () => {
        throw Object.assign(new Error('models unavailable'), { code: 'ENOENT' });
      },
    });
    const res = await quota.read({ mode: 'refresh' });
    assert.equal(res.kind, 'available');
    assert.ok(events.some((e) => e.stage === 'models' && e.code === 'ENOENT'));
  } finally {
    channel('ai-pier.agy.quota').unsubscribe(onEvent);
  }

  // 5. Failed projection (e.g. duplicate window IDs) keeps prior snapshot and groupDescriptors atomically intact.
  let nextUsage: unknown = usagePayload;
  const atomicQuota = createAgyCliQuota({
    profile: '/isolated/cli-atomic',
    executable: 'agy-test',
    scope: () => scopeA,
    execute: async () => ({ stdout: JSON.stringify(nextUsage) }),
    resolveModels: async () => cleanModels,
  });
  const initialRes = await atomicQuota.read({ mode: 'refresh' });
  assert.equal(initialRes.kind, 'available');
  assert.equal(
    atomicQuota
      .annotateCatalog({ controls: { model: true, effort: true }, models: cleanModels })
      .models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    'Primary Models',
  );

  nextUsage = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Corrupted Group',
            description: 'Models within this group: Partner Opus',
            buckets: [
              { id: 'dup', name: 'A', window: 'weekly', remaining_fraction: 0.5 },
              { id: 'dup', name: 'B', window: 'weekly', remaining_fraction: 0.2 },
            ],
          },
        ],
      },
    },
  };
  assert.deepEqual(await atomicQuota.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'protocol-error',
  });
  const cachedAfterFailure = await atomicQuota.read({ mode: 'cached' });
  assert.equal(cachedAfterFailure.kind, 'available');
  if (cachedAfterFailure.kind === 'available') {
    assert.equal(cachedAfterFailure.snapshot.windows[0]?.id, 'Primary Models:primary-weekly');
  }
  const annotatedAfterFailure = atomicQuota.annotateCatalog({
    controls: { model: true, effort: true },
    models: cleanModels,
  });
  assert.equal(
    annotatedAfterFailure.models.find((m) => m.id === 'alpha-pro')?.quotaGroupRef,
    'Primary Models',
  );
  assert.equal(
    annotatedAfterFailure.models.find((m) => m.id === 'partner-opus')?.quotaGroupRef,
    undefined,
  );
});

test('Agy maps upstream disabled:true and exhausted (remaining_fraction=0) windows from real fixture', () => {
  const realFixture = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Primary Models',
            buckets: [
              {
                id: 'primary-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.78,
                reset_time: '2026-12-31T17:23:05Z',
              },
            ],
          },
          {
            name: 'Partner Models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0,
                reset_time: '2026-12-31T17:23:05Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                disabled: true,
                remaining_fraction: 1,
              },
              {
                id: '3p-disabled-zero',
                name: 'Disabled Zero Window',
                window: '5h',
                disabled: true,
                remaining_fraction: 0,
              },
            ],
          },
        ],
      },
    },
  };

  const snapshot = normalizeAgyQuota(realFixture, scope, '2026-12-27T00:00:00.000Z');
  const primaryWeekly = snapshot.windows.find((w) => w.id === 'Primary Models:primary-weekly')!;
  const weeklyExhausted = snapshot.windows.find((w) => w.id === 'Partner Models:3p-weekly')!;
  const fiveHourDisabled = snapshot.windows.find((w) => w.id === 'Partner Models:3p-5h')!;
  const disabledZero = snapshot.windows.find((w) => w.id === 'Partner Models:3p-disabled-zero')!;

  assert.equal(primaryWeekly.state, undefined);

  assert.equal(weeklyExhausted.state, 'exhausted');
  assert.equal(weeklyExhausted.windowSeconds, 604800);
  assert.equal(weeklyExhausted.resetsAt, '2026-12-31T17:23:05Z');
  assert.deepEqual(weeklyExhausted.metric, {
    kind: 'percent',
    remainingPercent: 0,
    usedPercent: 100,
  });

  assert.equal(fiveHourDisabled.state, 'disabled');
  assert.equal(fiveHourDisabled.windowSeconds, 18000);
  assert.equal(fiveHourDisabled.resetsAt, undefined);
  assert.deepEqual(fiveHourDisabled.metric, {
    kind: 'percent',
    remainingPercent: 100,
    usedPercent: 0,
  });

  assert.equal(disabledZero.state, 'disabled');
});

test('Agy App and CLI refresh never block on 10s hanging listModels or cold modelCache startup', async () => {
  const usageWithDesc = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Primary Models',
            description: 'Models within this group: Alpha Pro',
            buckets: [
              {
                id: 'primary-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.65,
                reset_time: '2026-12-31T17:23:05Z',
              },
            ],
          },
        ],
      },
    },
  };

  const pendingTimers: Array<ReturnType<typeof setTimeout>> = [];
  const hangingListModels = () =>
    new Promise<import('@ai-pier/core').ReplyModels>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('late slow models failure')), 10_000);
      timer.unref?.();
      pendingTimers.push(timer);
    });

  const seenTimeouts: number[] = [];
  const appSlow = createAgyAppAdapter({
    profile: '/isolated/app-slow-models',
    executable: 'agy-test',
    watchFiles: false,
    quotaScope: () => ({ quotaScopeId: 'app-slow', accountGeneration: 'gen-1' }),
    quotaCommand: async (_executable, _args, opts) => {
      seenTimeouts.push(opts.timeout);
      return { stdout: JSON.stringify(usageWithDesc) };
    },
    listModels: hangingListModels,
  });
  const cliSlow = createAgyAdapter({
    profile: '/isolated/cli-slow-models',
    executable: 'agy-test',
    watchFiles: false,
    quotaScope: () => ({ quotaScopeId: 'cli-slow', accountGeneration: 'gen-1' }),
    quotaCommand: async (_executable, _args, opts) => {
      seenTimeouts.push(opts.timeout);
      return { stdout: JSON.stringify(usageWithDesc) };
    },
    listModels: hangingListModels,
  });

  const tempDir = await mkdtemp(join(tmpdir(), 'pier-agy-cold-models-'));
  const fakeAgy = join(tempDir, 'fake-agy.mjs');
  await writeFile(
    fakeAgy,
    [
      '#!/usr/bin/env node',
      'setTimeout(() => {',
      '  console.log("alpha-pro-high\\tAlpha Pro (High)");',
      '}, 400);',
    ].join('\n'),
  );
  await chmod(fakeAgy, 0o755);

  const appCold = createAgyAppAdapter({
    profile: '/isolated/app-cold-cache',
    executable: fakeAgy,
    watchFiles: false,
    quotaScope: () => ({ quotaScopeId: 'app-cold', accountGeneration: 'gen-1' }),
    quotaCommand: async () => ({ stdout: JSON.stringify(usageWithDesc) }),
  });
  const cliCold = createAgyAdapter({
    profile: '/isolated/cli-cold-cache',
    executable: fakeAgy,
    watchFiles: false,
    quotaScope: () => ({ quotaScopeId: 'cli-cold', accountGeneration: 'gen-1' }),
    quotaCommand: async () => ({ stdout: JSON.stringify(usageWithDesc) }),
  });

  try {
    const appStart = Date.now();
    const appResult = await appSlow.readQuota!({ mode: 'refresh' });
    const appElapsed = Date.now() - appStart;
    assert.equal(appResult.kind, 'available');
    assert.ok(appElapsed < 1500, `appSlow took ${appElapsed}ms, expected < 1500ms`);

    const cliStart = Date.now();
    const cliResult = await cliSlow.readQuota!({ mode: 'refresh' });
    const cliElapsed = Date.now() - cliStart;
    assert.equal(cliResult.kind, 'available');
    assert.ok(cliElapsed < 1500, `cliSlow took ${cliElapsed}ms, expected < 1500ms`);
    assert.deepEqual(seenTimeouts, [15_000, 15_000]);

    // Cold cache without listModels must return immediately without awaiting slow `agy models`
    // and silently warm modelCache for the subsequent refresh.
    const appColdStart = Date.now();
    const appColdFirst = await appCold.readQuota!({ mode: 'refresh' });
    const appColdElapsed = Date.now() - appColdStart;
    assert.equal(appColdFirst.kind, 'available');
    assert.ok(appColdElapsed < 250, `appColdFirst took ${appColdElapsed}ms, expected < 250ms`);

    const cliColdStart = Date.now();
    const cliColdFirst = await cliCold.readQuota!({ mode: 'refresh' });
    const cliColdElapsed = Date.now() - cliColdStart;
    assert.equal(cliColdFirst.kind, 'available');
    assert.ok(cliColdElapsed < 250, `cliColdFirst took ${cliColdElapsed}ms, expected < 250ms`);

    // Wait for background warmup to complete, then confirm warm cache hits immediately.
    await new Promise((resolve) => setTimeout(resolve, 650));
    const appWarm = await appCold.readQuota!({ mode: 'refresh' });
    const cliWarm = await cliCold.readQuota!({ mode: 'refresh' });
    assert.equal(appWarm.kind, 'available');
    assert.equal(cliWarm.kind, 'available');
    if (appWarm.kind === 'available' && appWarm.snapshot.windows[0]?.modelMatch.kind === 'group') {
      assert.ok(appWarm.snapshot.windows[0].modelMatch.modelIds?.includes('alpha-pro'));
    } else {
      assert.fail('expected warmed app modelIds');
    }
    if (cliWarm.kind === 'available' && cliWarm.snapshot.windows[0]?.modelMatch.kind === 'group') {
      assert.ok(cliWarm.snapshot.windows[0].modelMatch.modelIds?.includes('alpha-pro'));
    } else {
      assert.fail('expected warmed cli modelIds');
    }
  } finally {
    for (const timer of pendingTimers) clearTimeout(timer);
    await appSlow.close?.();
    await cliSlow.close?.();
    await appCold.close?.();
    await cliCold.close?.();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Agy classifies ETIMEDOUT and killed SIGTERM subprocess errors as timeout without leaking output', async () => {
  const timeoutByCode = createAgyCliQuota({
    profile: '/isolated/cli-etimedout',
    executable: 'agy-test',
    scope: () => scope,
    execute: async () => {
      throw Object.assign(new Error('ETIMEDOUT sensitive-stderr-should-not-leak'), {
        code: 'ETIMEDOUT',
      });
    },
  });
  const resCode = await timeoutByCode.read({ mode: 'refresh' });
  assert.deepEqual(resCode, { kind: 'failed', code: 'timeout' });
  assert.equal(JSON.stringify(resCode).includes('sensitive-stderr'), false);

  const timeoutBySignal = createAgyCliQuota({
    profile: '/isolated/cli-sigterm',
    executable: 'agy-test',
    scope: () => scope,
    execute: async () => {
      throw Object.assign(new Error('Command timed out: secret-stdout'), {
        killed: true,
        signal: 'SIGTERM',
      });
    },
  });
  const resSignal = await timeoutBySignal.read({ mode: 'refresh' });
  assert.deepEqual(resSignal, { kind: 'failed', code: 'timeout' });
  assert.equal(JSON.stringify(resSignal).includes('secret-stdout'), false);

  const upstreamErr = createAgyCliQuota({
    profile: '/isolated/cli-upstream',
    executable: 'agy-test',
    scope: () => scope,
    execute: async () => {
      throw Object.assign(new Error('exit 1: secret-upstream'), { code: 1 });
    },
  });
  const resUpstream = await upstreamErr.read({ mode: 'refresh' });
  assert.deepEqual(resUpstream, { kind: 'failed', code: 'upstream-error' });
  assert.equal(JSON.stringify(resUpstream).includes('secret-upstream'), false);
});

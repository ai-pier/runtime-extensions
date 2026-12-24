import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { PierError } from '@ai-pier/core';
import { createCodexQuota, normalizeCodexQuota, projectCodexQuotaHistory } from '../src/quota.ts';
import { codexQuotaAttribution } from '../src/quota-attribution.ts';
import {
  connectCodex,
  isRateLimitedQuotaError,
  isTimeoutRpcError,
  isUnsupportedMethod,
  type CodexRpc,
} from '../src/transport.ts';
const scope = { quotaScopeId: 'scope-test', accountGeneration: 'generation-test' };
const observedAt = '2026-12-18T00:00:00.000Z';
const window = { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1800000000 };
const limits = {
  limitId: 'codex',
  limitName: null,
  normalModelSlug: null,
  primary: window,
  secondary: null,
  credits: null,
  planType: 'pro',
  individualLimit: null,
  spendControlReached: null,
  rateLimitReachedType: null,
};
function response(rateLimits: unknown = limits) {
  return {
    ordinaryUsageAllowed: null,
    rateLimits,
    rateLimitsByLimitId: null,
    accountId: 'synthetic-account',
  };
}
test('Codex preserves official duration, nullable windows, decimal credits and model scope', () => {
  const snapshot = normalizeCodexQuota(
    {
      ...response(),
      rateLimitsByLimitId: {
        other: {
          ...limits,
          limitId: 'other',
          normalModelSlug: 'model-test',
          primary: null,
          secondary: { ...window, windowDurationMins: null },
          credits: { hasCredits: true, unlimited: false, balance: '9007199254740993.001' },
        },
      },
    },
    scope,
    observedAt,
  )!;
  assert.equal(snapshot.windows.length, 3);
  assert.equal(snapshot.windows[0].windowSeconds, 604800);
  assert.equal(snapshot.windows[1].windowSeconds, undefined);
  assert.deepEqual(snapshot.windows[1].modelMatch, { kind: 'models', modelIds: ['model-test'] });
  assert.deepEqual(snapshot.windows[2].metric, {
    kind: 'amount',
    unit: 'credits',
    remaining: '9007199254740993.001',
  });
  assert.equal(snapshot.observedAt, observedAt);
  assert.equal(
    normalizeCodexQuota(response({ ...limits, primary: null, planType: null }), scope, observedAt),
    undefined,
  );
  for (const usedPercent of [NaN, Infinity, -1, 101])
    assert.throws(() =>
      normalizeCodexQuota(
        response({ ...limits, primary: { ...window, usedPercent } }),
        scope,
        observedAt,
      ),
    );
});
test('official native control verified before active read, no thread fallback; cached events are partial', async () => {
  const methods: string[] = [];
  let listener: (frame: unknown) => void = () => {};
  const rpc: CodexRpc = {
    async request(method, params) {
      methods.push(method);
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'account/read')
        return {
          account: { type: 'chatgpt', email: 'not-retained@example.test', planType: 'pro' },
        };
      assert.equal(method, 'account/rateLimits/read');
      assert.deepEqual(params, { excludeResetCreditDetails: true });
      return response();
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  const result = await quota.read({ mode: 'refresh' });
  assert.equal(result.kind, 'available');
  assert.deepEqual(methods, ['config/read', 'account/read', 'account/rateLimits/read']);
  listener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { ...limits, planType: null, primary: { ...window, usedPercent: 30 } } },
  });
  const updated = await quota.read({ mode: 'cached' });
  assert.equal(updated.kind, 'available');
  if (updated.kind === 'available') {
    assert.equal(updated.snapshot.completeness, 'partial');
    assert.deepEqual(updated.snapshot.plan, { id: 'pro' });
  }
  listener({ method: 'account/updated', params: {} });
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  quota.close();
});
test('proxy and native API key never invoke native quota; attribution does not launch a fallback', async () => {
  let opened = 0;
  const proxy = await codexQuotaAttribution(
    'session-test',
    'proxy-codex',
    async () => {
      opened++;
      throw Error('must not open');
    },
    () => scope,
  );
  assert.equal(proxy.channel, 'provider');
  assert.equal(opened, 0);
  const rpc: CodexRpc = {
    async request(method) {
      opened++;
      return method === 'config/read'
        ? { config: { model_provider: 'custom-gateway' } }
        : { account: { type: 'apiKey' } };
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'unavailable',
    reason: 'not-subscription',
  });
  assert.equal(opened, 1);
});
test('rollout uses most recent header and requires account generation; placeholders are not native', () => {
  const rate_limits = {
    limit_id: 'codex',
    primary: { used_percent: 25, window_minutes: 10080, resets_at: 1800000000 },
    secondary: null,
    plan_type: null,
  };
  const event = (timestamp: string) => ({
    type: 'event_msg',
    timestamp,
    payload: { type: 'token_count', rate_limits },
  });
  const rows = [
    { type: 'session_meta', payload: { model_provider: 'openai' } },
    event(observedAt),
    {
      type: 'session_meta',
      payload: { model_provider: 'openai', accountGeneration: scope.accountGeneration },
    },
    event(observedAt),
    {
      type: 'session_meta',
      payload: { model_provider: 'proxy-codex', accountGeneration: scope.accountGeneration },
    },
    event('2026-12-18T01:00:00.000Z'),
  ];
  const windows = projectCodexQuotaHistory(
    rows,
    scope,
    new Map([
      [2, scope.accountGeneration],
      [4, scope.accountGeneration],
    ]),
  );
  assert.equal(windows.length, 1);
  assert.equal(windows[0].observedAt, observedAt);
  assert.equal(windows[0].source, 'history');
  assert.equal(
    projectCodexQuotaHistory(rows, scope).length,
    0,
    'raw history cannot self-attest account generation',
  );
  assert.equal(
    projectCodexQuotaHistory(
      rows,
      { ...scope, accountGeneration: 'new-generation' },
      new Map([[2, scope.accountGeneration]]),
    ).length,
    0,
  );
});
test('Codex quota respects AbortSignal without replay', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  let count = 0;
  const quota = createCodexQuota(
    async () => {
      count++;
      throw Error();
    },
    () => scope,
  );
  await assert.rejects(quota.read({ mode: 'refresh', signal: controller.signal }), /cancelled/);
  assert.equal(count, 0);
});

test('Codex cancellation between metadata requests never submits a following operation', async () => {
  const controller = new AbortController();
  const methods: string[] = [];
  const rpc: CodexRpc = {
    async request(method) {
      methods.push(method);
      controller.abort(Error('stop-after-config'));
      return { config: { model_provider: 'openai' } };
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  await assert.rejects(
    quota.read({ mode: 'refresh', signal: controller.signal }),
    /stop-after-config/,
  );
  assert.deepEqual(methods, ['config/read']);
});

test('current native account cannot adopt an old session without durable launch-generation proof', async () => {
  const { createCodexAdapter } = await import('../src/index.ts');
  const launchScopes = new Map<string, typeof scope>();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
      if (method === 'account/rateLimits/read') return response();
      if (method === 'thread/read')
        return { thread: { modelProvider: 'openai', model: 'model-test' } };
      throw Error('unexpected metadata operation');
    },
  };
  const adapter = createCodexAdapter({
    rpc,
    quotaScope: () => scope,
    providers: {
      assigned: () => 'native',
      scope: (id) => launchScopes.get(id),
      list: () => [],
      resolve: async () => {
        throw Error('must not resolve proxy');
      },
      remember: (id, _provider, value) => {
        if (value) launchScopes.set(id, value);
      },
    },
  });
  assert.equal((await adapter.readQuota!({ mode: 'refresh' })).kind, 'available');
  const old = await adapter.readQuotaAttribution!('old-native');
  assert.equal(old.channel, 'native');
  if (old.channel === 'native') assert.equal(old.scope, undefined);
  launchScopes.set('verified-native', scope);
  const verified = await adapter.readQuotaAttribution!('verified-native');
  if (verified.channel === 'native') assert.deepEqual(verified.scope, scope);
  else assert.fail('native expected');
  launchScopes.set('prior-generation', { ...scope, accountGeneration: 'old-generation' });
  const changed = await adapter.readQuotaAttribution!('prior-generation');
  if (changed.channel === 'native') assert.equal(changed.scope, undefined);
  await adapter.close!();
});

test('malformed official passive quota is observable and a valid event recovers without active compensation', async () => {
  let listener: (raw: unknown) => void = () => {};
  const rpc: CodexRpc = {
    async request(method) {
      return method === 'config/read'
        ? { config: { model_provider: 'openai' } }
        : method === 'account/read'
          ? { account: { type: 'chatgpt' } }
          : response();
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  await quota.read({ mode: 'refresh' });
  listener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { ...limits, primary: { ...window, usedPercent: 101 } } },
  });
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'failed',
    code: 'protocol-error',
  });
  listener({ method: 'account/rateLimits/updated', params: { rateLimits: limits } });
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');
  quota.close();
});

// Redacted frame shape captured from Codex CLI 0.177.x app-server. The real
// `config/read` serializes model_provider as null (built-in default), and the
// quota response carries the newer prolite/rate_limit_reached fields plus a
// duplicate rateLimitsByLimitId bucket and backend-owned banner.
const captureConfig = { config: { model_provider: null } };
const captureAccount = {
  account: {
    type: 'chatgpt',
    email: 'redacted@example.test',
    planType: 'prolite',
    workspaceName: null,
  },
  userId: 'user-synthetic',
  requiresOpenaiAuth: true,
};
const captureSnapshot = {
  limitId: 'codex',
  limitName: null,
  normalModelSlug: null,
  primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1797908363 },
  secondary: null,
  credits: { hasCredits: false, unlimited: false, balance: '0' },
  individualLimit: null,
  spendControlReached: false,
  planType: 'prolite',
  rateLimitReachedType: 'rate_limit_reached',
};
const captureRateLimits = {
  ordinaryUsageAllowed: false,
  rateLimits: captureSnapshot,
  rateLimitsByLimitId: { codex: { ...captureSnapshot } },
  rateLimitResetCredits: { availableCount: 0, credits: null },
  accountId: 'acct-synthetic',
  rateLimitUpsell: {
    banner_type: 'prolite_rate_limit_reached',
    title: 'redacted',
    description: 'redacted',
    ctas: [{ action: 'open_pricing_dialog', label: 'Upgrade' }],
    reset_at: 1797908363,
    referral: null,
    request_url: null,
  },
};

test('0.177 null model_provider default with prolite frame parses and projects remaining quota', () => {
  const snapshot = normalizeCodexQuota(captureRateLimits, scope, observedAt)!;
  assert.equal(snapshot.plan?.id, 'prolite');
  const primary = snapshot.windows.find((w) => w.id === 'codex:primary')!;
  assert.equal(primary.metric.kind, 'percent');
  if (primary.metric.kind === 'percent')
    assert.deepEqual(primary.metric, { kind: 'percent', usedPercent: 100, remainingPercent: 0 });
  assert.equal(primary.resetsAt, new Date(1797908363 * 1000).toISOString());
  assert.equal(primary.state, 'exhausted');
  assert.ok(snapshot.windows.some((w) => w.id === 'codex:credits'));
});

test('refresh accepts the captured null-provider config and returns available on first read', async () => {
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      assert.equal(method, 'account/rateLimits/read');
      return captureRateLimits;
    },
    observe() {
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  const result = await quota.read({ mode: 'refresh' });
  assert.equal(result.kind, 'available');
  if (result.kind === 'available') {
    assert.equal(result.snapshot.plan?.id, 'prolite');
    assert.equal(result.snapshot.windows[0]?.metric.kind, 'percent');
  }
  quota.close();
});

test('legitimate null rateLimits is an observed absence, not a protocol error', async () => {
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return {
        ordinaryUsageAllowed: null,
        rateLimits: null,
        rateLimitsByLimitId: null,
        accountId: 'acct-synthetic',
      };
    },
    observe() {
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  quota.close();
});

test('a populated rateLimitsByLimitId bucket survives a null legacy rateLimits view', async () => {
  const raw = {
    ...captureRateLimits,
    rateLimits: null,
    rateLimitsByLimitId: { codex: captureSnapshot },
  };
  const snapshot = normalizeCodexQuota(raw, scope, observedAt);
  assert.ok(snapshot);
  assert.equal(snapshot!.windows.length, 2);
});

test('malformed rateLimits still fails closed as protocol-error', async () => {
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return {
        ...captureRateLimits,
        rateLimits: {
          ...captureSnapshot,
          primary: { ...captureSnapshot.primary, usedPercent: '100' },
        },
      };
    },
    observe() {
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'protocol-error',
  });
  quota.close();
});

test('non-ChatGPT account modes map to not-subscription without quota RPC', async () => {
  for (const account of [
    { type: 'apiKey' },
    { type: 'amazonBedrock', usesCodexManagedCredentials: true },
    { type: 'gcp' },
  ]) {
    let quotaCalls = 0;
    const rpc: CodexRpc = {
      async request(method) {
        if (method === 'config/read') return captureConfig;
        if (method === 'account/read') return { account };
        quotaCalls++;
        throw new Error('rateLimits must not be called');
      },
    };
    const quota = createCodexQuota(
      async () => rpc,
      () => scope,
    );
    assert.deepEqual(await quota.read({ mode: 'refresh' }), {
      kind: 'unavailable',
      reason: 'not-subscription',
    });
    assert.equal(quotaCalls, 0);
    quota.close();
  }
});

test('unsupported quota RPC JSON-RPC method maps to unavailable unsupported', async () => {
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      throw new PierError(
        'quota_unsupported',
        'Codex app-server does not provide account quota reads.',
        501,
      );
    },
    observe() {
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'unavailable',
    reason: 'unsupported',
  });
  quota.close();
});

test('isUnsupportedMethod recognizes JSON-RPC -32601 and message variants only', () => {
  assert.equal(isUnsupportedMethod(-32601, 'Method not found'), true);
  assert.equal(isUnsupportedMethod(null, 'unknown method: account/rateLimits/read'), true);
  assert.equal(
    isUnsupportedMethod(500, 'method account/rateLimits/read not supported by this server'),
    true,
  );
  assert.equal(isUnsupportedMethod(-32600, 'Invalid Request'), false);
  assert.equal(isUnsupportedMethod(500, 'upstream timeout'), false);
});

test('sparse 0.177 rateLimits/updated push merges without protocol failure', async () => {
  let listener: (raw: unknown) => void = () => {};
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return captureRateLimits;
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  await quota.read({ mode: 'refresh' });
  listener({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: 1797908363 },
      },
    },
  });
  const cached = await quota.read({ mode: 'cached' });
  assert.equal(cached.kind, 'available');
  if (cached.kind === 'available') {
    const primary = cached.snapshot.windows.find((w) => w.id === 'codex:primary')!;
    if (primary.metric.kind === 'percent') assert.equal(primary.metric.usedPercent, 80);
    assert.equal(cached.snapshot.completeness, 'partial');
  }
  quota.close();
});

test('workspaceRoutingReady account/updated for chatgpt preserves verified scope, baseline, and in-flight refresh', async () => {
  let listener: (raw: unknown) => void = () => {};
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let inFlightStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    inFlightStarted = resolve;
  });
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      assert.equal(method, 'account/rateLimits/read');
      inFlightStarted();
      await readGate;
      return captureRateLimits;
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  const pending = quota.read({ mode: 'refresh' });
  await started;
  // Real 0.177.4 routing-ready notification arriving mid-refresh must not break revision.
  listener({
    method: 'account/updated',
    params: { authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady' },
  });
  releaseRead();
  const refreshed = await pending;
  assert.equal(refreshed.kind, 'available');
  assert.deepEqual(quota.scope(), scope);

  // Post-refresh routing-ready notifications with the same accountId keep cached baseline and scope.
  listener({
    method: 'account/updated',
    params: {
      authMode: 'chatgpt',
      planType: 'pro',
      reason: 'workspaceRoutingReady',
      accountId: 'acct-synthetic',
    },
  });
  assert.deepEqual(quota.scope(), scope);
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');

  // Once verified, a workspaceRoutingReady notification missing accountId must fail closed.
  listener({
    method: 'account/updated',
    params: { authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady' },
  });
  assert.equal(quota.scope(), undefined);
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  quota.close();
});

test('account/logout, non-chatgpt authMode, account switch, or mismatched accountId strictly invalidate verified state and in-flight refresh', async () => {
  const invalidatingFrames: unknown[] = [
    { method: 'account/logout', params: {} },
    {
      method: 'account/updated',
      params: { authMode: 'apiKey', planType: null, reason: 'workspaceRoutingReady' },
    },
    {
      method: 'account/updated',
      params: { authMode: 'chatgpt', planType: 'pro', reason: null },
    },
    {
      method: 'account/updated',
      params: {
        authMode: 'chatgpt',
        planType: 'prolite',
        reason: 'workspaceRoutingReady',
        accountId: 'acct-other',
      },
    },
  ];
  for (const frame of invalidatingFrames) {
    let listener: (raw: unknown) => void = () => {};
    let holdSecondRead = false;
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const rpc: CodexRpc = {
      async request(method) {
        if (method === 'config/read') return captureConfig;
        if (method === 'account/read') return captureAccount;
        if (holdSecondRead) {
          secondStarted();
          await secondGate;
        }
        return captureRateLimits;
      },
      observe(next) {
        listener = next;
        return () => {};
      },
    };
    const quota = createCodexQuota(
      async () => rpc,
      () => scope,
    );
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    assert.deepEqual(quota.scope(), scope);

    // Post-refresh invalidation clears verified scope and cached baseline.
    listener(frame);
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });

    // Re-prime and verify in-flight refresh fails closed to scope-unverified.
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    holdSecondRead = true;
    const pending = quota.read({ mode: 'refresh' });
    await secondReady;
    listener(frame);
    releaseSecond();
    assert.deepEqual(await pending, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(quota.scope(), undefined);
    quota.close();
  }
});

test('refresh uses dedicated openObserver connection, closes it in finally, avoids shared head-of-line blocking, and keeps passive events on shared rpc', async () => {
  let sharedListener: (raw: unknown) => void = () => {};
  const sharedCalls: string[] = [];
  const observerCalls: string[] = [];
  let observerOpens = 0;
  let observerCloses = 0;
  let sharedCloses = 0;
  const sharedRpc: CodexRpc = {
    async request(method) {
      sharedCalls.push(method);
      // Simulate a 12.5s blocked shared socket (e.g. thread/list); quota must never wait on this.
      return new Promise(() => {});
    },
    observe(next) {
      sharedListener = next;
      return () => {};
    },
    async openObserver() {
      observerOpens++;
      return {
        async request(method) {
          observerCalls.push(method);
          if (method === 'config/read') return captureConfig;
          if (method === 'account/read') return captureAccount;
          assert.equal(method, 'account/rateLimits/read');
          return captureRateLimits;
        },
        async close() {
          observerCloses++;
        },
      };
    },
    async close() {
      sharedCloses++;
    },
  };
  const quota = createCodexQuota(
    async () => sharedRpc,
    () => scope,
  );
  const refreshed = await quota.read({ mode: 'refresh' });
  assert.equal(refreshed.kind, 'available');
  assert.equal(observerOpens, 1);
  assert.equal(observerCloses, 1);
  assert.equal(sharedCloses, 0);
  assert.deepEqual(sharedCalls, []);
  assert.deepEqual(observerCalls, ['config/read', 'account/read', 'account/rateLimits/read']);

  // Passive rate-limit updates still arrive on the long-lived shared rpc.
  sharedListener({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1797908363 },
      },
    },
  });
  const cached = await quota.read({ mode: 'cached' });
  assert.equal(cached.kind, 'available');
  if (cached.kind === 'available') {
    const primary = cached.snapshot.windows.find((w) => w.id === 'codex:primary')!;
    assert.equal(primary.metric.kind, 'percent');
    if (primary.metric.kind === 'percent') assert.equal(primary.metric.usedPercent, 42);
  }
  quota.close();
});

test('openObserver connection failure is reported instead of silently falling back to shared rpc', async () => {
  let sharedRequests = 0;
  const events: unknown[] = [];
  const onEvent = (message: unknown) => events.push(message);
  channel('ai-pier.codex.quota').subscribe(onEvent);
  try {
    const sharedRpc: CodexRpc = {
      async request() {
        sharedRequests++;
        return captureRateLimits;
      },
      async openObserver() {
        throw new PierError(
          'codex_unavailable',
          'secret-endpoint unix:///private/sock failed',
          503,
        );
      },
    };
    const quota = createCodexQuota(
      async () => sharedRpc,
      () => scope,
    );
    assert.deepEqual(await quota.read({ mode: 'refresh' }), {
      kind: 'failed',
      code: 'upstream-error',
    });
    assert.equal(sharedRequests, 0);
    assert.equal(events.length, 1);
    const diagnostic = events[0] as Record<string, unknown>;
    assert.equal(diagnostic.code, 'upstream-error');
    assert.equal(diagnostic.stage, 'open');
    assert.equal(diagnostic.causeCode, 'codex_unavailable');
    assert.ok(!JSON.stringify(diagnostic).includes('/private/sock'));
    quota.close();
  } finally {
    channel('ai-pier.codex.quota').unsubscribe(onEvent);
  }
});

test('rate-limit and timeout RPC errors classify accurately without false positives', async () => {
  assert.equal(isRateLimitedQuotaError(429, 'throttled'), true);
  assert.equal(isRateLimitedQuotaError(-32603, 'HTTP status 429 Too Many Requests'), true);
  assert.equal(isRateLimitedQuotaError(-32603, 'rate limit exceeded'), true);
  assert.equal(isRateLimitedQuotaError(-32603, 'Request rate-limited by backend'), true);
  assert.equal(isRateLimitedQuotaError(-32603, 'failed to fetch rate limits: 500'), false);
  assert.equal(isRateLimitedQuotaError(-32603, 'request timed out after 4290ms'), false);

  assert.equal(isTimeoutRpcError(0, 'Request timeout'), true);
  assert.equal(isTimeoutRpcError(-32603, 'upstream request timed out'), true);
  assert.equal(isTimeoutRpcError(504, 'Gateway error'), true);
  assert.equal(isTimeoutRpcError(-32603, 'internal server error'), false);

  const makeQuota = (error: unknown) =>
    createCodexQuota(
      async () => ({
        async request(method) {
          if (method === 'config/read') return captureConfig;
          if (method === 'account/read') return captureAccount;
          throw error;
        },
        observe: () => () => {},
      }),
      () => scope,
    );

  const rateLimited = makeQuota(
    new PierError(
      'codex_rpc',
      'Codex account/rateLimits/read failed (-32603): unexpected status 429 Too Many Requests',
      502,
      undefined,
      { rpcCode: -32603 },
    ),
  );
  assert.deepEqual(await rateLimited.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'rate-limited',
  });

  const abortErr = Object.assign(new Error('operation aborted'), { name: 'AbortError' });
  assert.deepEqual(await makeQuota(abortErr).read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'timeout',
  });

  const timeoutRpc = makeQuota(
    new PierError('codex_timeout', 'Codex account/rateLimits/read timed out.', 504),
  );
  assert.deepEqual(await timeoutRpc.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'timeout',
  });
});

test('transient codex_disconnected retries once cleanly and reports error if reconnect also fails', async () => {
  let opens = 0;
  let observerCloses = 0;
  const recoveringQuota = createCodexQuota(
    async () => ({
      async request() {
        throw new Error('must use observer');
      },
      observe: () => () => {},
      async openObserver() {
        const attempt = ++opens;
        return {
          async request(method) {
            if (method === 'config/read') return captureConfig;
            if (method === 'account/read') return captureAccount;
            if (attempt === 1) {
              throw new PierError(
                'codex_disconnected',
                'Codex app-server connection was closed.',
                503,
              );
            }
            return captureRateLimits;
          },
          async close() {
            observerCloses++;
          },
        };
      },
    }),
    () => scope,
  );
  const recovered = await recoveringQuota.read({ mode: 'refresh' });
  assert.equal(recovered.kind, 'available');
  assert.equal(opens, 2);
  assert.equal(observerCloses, 2);
  recoveringQuota.close();

  let persistentOpens = 0;
  const failingQuota = createCodexQuota(
    async () => {
      persistentOpens++;
      return {
        async request(method) {
          if (method === 'config/read') return captureConfig;
          if (method === 'account/read') return captureAccount;
          throw new PierError('codex_disconnected', 'Codex app-server connection was closed.', 503);
        },
        observe: () => () => {},
      };
    },
    () => scope,
  );
  assert.deepEqual(await failingQuota.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'upstream-error',
  });
  assert.equal(persistentOpens, 2);
  failingQuota.close();
});

test('diagnostics channel publishes redacted stage and causeCode without leaking secrets or raw messages', async () => {
  const events: Array<Record<string, unknown>> = [];
  const onEvent = (message: unknown) => events.push(message as Record<string, unknown>);
  channel('ai-pier.codex.quota').subscribe(onEvent);
  try {
    const secretToken = 'sk-secret-bearer-token-value';
    const secretAccount = 'acct-private-99999';
    const secretUrl = 'https://private.example.test/usage?token=secret';
    let failAt: 'config' | 'account' | 'rateLimits' | 'none' = 'config';
    let listener: (raw: unknown) => void = () => {};
    const quota = createCodexQuota(
      async () => ({
        async request(method) {
          if (method === 'config/read') {
            if (failAt === 'config')
              throw new Error(`config failed for ${secretAccount} ${secretUrl} ${secretToken}`);
            return captureConfig;
          }
          if (method === 'account/read') {
            if (failAt === 'account')
              throw new PierError(
                'codex_rpc',
                `account failed for ${secretAccount} ${secretUrl} ${secretToken}`,
                502,
                undefined,
                { rpcCode: -32001 },
              );
            return captureAccount;
          }
          if (failAt === 'rateLimits') {
            throw new PierError(
              'codex_rpc',
              `failed for ${secretAccount} at ${secretUrl} with ${secretToken}`,
              502,
              undefined,
              { rpcCode: -32603 },
            );
          }
          return captureRateLimits;
        },
        observe(next) {
          listener = next;
          return () => {};
        },
      }),
      () => scope,
    );

    assert.deepEqual(await quota.read({ mode: 'refresh' }), {
      kind: 'failed',
      code: 'upstream-error',
    });
    failAt = 'account';
    assert.deepEqual(await quota.read({ mode: 'refresh' }), {
      kind: 'failed',
      code: 'upstream-error',
    });
    failAt = 'rateLimits';
    assert.deepEqual(await quota.read({ mode: 'refresh' }), {
      kind: 'failed',
      code: 'upstream-error',
    });
    failAt = 'none';
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    listener({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { ...limits, primary: { ...window, usedPercent: 101 } } },
    });

    assert.equal(events.length, 4);
    assert.deepEqual(
      events.map(({ code, stage, causeCode }) => ({ code, stage, causeCode })),
      [
        { code: 'upstream-error', stage: 'config', causeCode: 'unknown' },
        { code: 'upstream-error', stage: 'account', causeCode: 'codex_rpc' },
        { code: 'upstream-error', stage: 'rateLimits', causeCode: 'codex_rpc' },
        { code: 'protocol-error', stage: 'event', causeCode: 'zod_error' },
      ],
    );
    for (const event of events) {
      assert.equal(typeof event.operationId, 'string');
      const serialized = JSON.stringify(event);
      assert.ok(!serialized.includes(secretToken));
      assert.ok(!serialized.includes(secretAccount));
      assert.ok(!serialized.includes(secretUrl));
    }
    quota.close();
  } finally {
    channel('ai-pier.codex.quota').unsubscribe(onEvent);
  }
});

test('adapter open() clears failed initial connection so a subsequent refresh reconnects cleanly', async (t) => {
  const { createCodexAdapter } = await import('../src/index.ts');
  const home = await mkdtemp(join(tmpdir(), 'codex-open-recover-'));
  const marker = join(home, 'first-attempt');
  const executable = join(home, 'flaky-codex.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const marker = ${JSON.stringify(marker)};
const first = !existsSync(marker);
if (first) writeFileSync(marker, '1');
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialized') return;
  let result;
  if (msg.method === 'initialize') {
    result = { codexHome: first ? '/' : process.env.CODEX_HOME };
  } else if (msg.method === 'config/read') result = ${JSON.stringify(captureConfig)};
  else if (msg.method === 'account/read') result = ${JSON.stringify(captureAccount)};
  else if (msg.method === 'account/rateLimits/read') result = ${JSON.stringify(captureRateLimits)};
  else result = {};
  process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
});
`,
    { mode: 0o700 },
  );
  const adapter = createCodexAdapter({
    home,
    executable,
    endpoint: 'stdio://',
    quotaScope: () => scope,
  });
  t.after(async () => {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  });
  // First connect fails at initialize (codex_home_mismatch); open() must clear rejected connection.
  assert.deepEqual(await adapter.readQuota!({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'upstream-error',
  });
  const second = await adapter.readQuota!({ mode: 'refresh' });
  assert.equal(second.kind, 'available');
  assert.deepEqual(await adapter.quotaScope!(), scope);
});

test('real loopback WebSocket transport isolates quota refresh via openObserver and classifies RPC errors', async (t) => {
  const { createCodexAdapter } = await import('../src/index.ts');
  const home = await mkdtemp(join(tmpdir(), 'codex-ws-quota-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `ws://127.0.0.1:${address.port}`;

  let connectionCount = 0;
  let observerSocketClosed = false;
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let listReceived!: () => void;
  const listStarted = new Promise<void>((resolve) => {
    listReceived = resolve;
  });
  let mode: 'ok' | 'rate-limit-32603' | 'timeout-32603' | 'disconnect-once' = 'ok';
  let disconnectTriggered = false;
  let sharedSocket: WebSocket | undefined;

  server.on('connection', (ws) => {
    const index = ++connectionCount;
    if (index === 1) sharedSocket = ws;
    if (index === 2) {
      ws.on('close', () => {
        observerSocketClosed = true;
      });
    }
    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string };
      if (msg.method === 'initialized') return;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ id: msg.id, result: { codexHome: home } }));
        // Emit 0.177.4 routing-ready notification right after initialize.
        ws.send(
          JSON.stringify({
            method: 'account/updated',
            params: { authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady' },
          }),
        );
        return;
      }
      if (msg.method === 'thread/list') {
        listReceived();
        await listGate;
        ws.send(JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }));
        return;
      }
      if (msg.method === 'config/read') {
        ws.send(JSON.stringify({ id: msg.id, result: captureConfig }));
        return;
      }
      if (msg.method === 'account/read') {
        ws.send(JSON.stringify({ id: msg.id, result: captureAccount }));
        return;
      }
      if (msg.method === 'account/rateLimits/read') {
        if (mode === 'rate-limit-32603') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              error: { code: -32603, message: 'unexpected status 429 Too Many Requests' },
            }),
          );
          return;
        }
        if (mode === 'timeout-32603') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              error: { code: -32603, message: 'upstream request timed out' },
            }),
          );
          return;
        }
        if (mode === 'disconnect-once' && !disconnectTriggered) {
          disconnectTriggered = true;
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: captureRateLimits }));
      }
    });
  });

  const adapter = createCodexAdapter({ home, endpoint, quotaScope: () => scope });
  t.after(async () => {
    releaseList();
    await adapter.close?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });

  // Start a stalled thread/list on the shared connection; quota refresh must finish on observer socket.
  const stalledList = adapter.list!();
  await listStarted;
  const refreshed = await adapter.readQuota!({ mode: 'refresh' });
  assert.equal(refreshed.kind, 'available');
  assert.deepEqual(await adapter.quotaScope!(), scope);
  assert.equal(connectionCount, 2);
  releaseList();
  assert.deepEqual(await stalledList, []);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(observerSocketClosed, true);

  // Passive update on the shared socket still reaches cached quota.
  sharedSocket!.send(
    JSON.stringify({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1797908363 },
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cached = await adapter.readQuota!({ mode: 'cached' });
  assert.equal(cached.kind, 'available');
  if (cached.kind === 'available') {
    const primary = cached.snapshot.windows.find((w) => w.id === 'codex:primary')!;
    if (primary.metric.kind === 'percent') assert.equal(primary.metric.usedPercent, 55);
  }

  // Transient disconnect on observer socket retries cleanly once and succeeds.
  mode = 'disconnect-once';
  assert.equal((await adapter.readQuota!({ mode: 'refresh' })).kind, 'available');
  assert.equal(disconnectTriggered, true);

  // Verify transport.ts error classification directly over real WS.
  const direct = await connectCodex({ home, executable: 'codex', endpoint }, () => {});
  try {
    mode = 'rate-limit-32603';
    await assert.rejects(
      () => direct.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      { code: 'quota_rate_limited', status: 429 },
    );
    mode = 'timeout-32603';
    await assert.rejects(
      () => direct.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      { code: 'codex_timeout', status: 504 },
    );
  } finally {
    await direct.close?.();
  }
});

test('Codex general pool binds to all models, custom buckets stay isolated, and credits=0 stays optional non-blocking', () => {
  const snapshot = normalizeCodexQuota(
    {
      ordinaryUsageAllowed: true,
      accountId: 'acct-general',
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1798343262 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        individualLimit: {
          unit: 'usd',
          limit: '100',
          used: '100',
          remainingPercent: 0,
          resetsAt: 1798343262,
        },
        spendControlReached: true,
        planType: 'prolite',
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: {
        'model-specific': {
          limitId: 'model-specific',
          limitName: 'Specialized',
          normalModelSlug: 'model-specialized',
          primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798343262 },
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: false,
          planType: 'prolite',
          rateLimitReachedType: null,
        },
        'opaque-bucket': {
          limitId: 'opaque-bucket',
          limitName: 'Opaque',
          normalModelSlug: null,
          primary: { usedPercent: 95, windowDurationMins: 10080, resetsAt: 1798343262 },
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: false,
          planType: 'prolite',
          rateLimitReachedType: null,
        },
      },
    },
    scope,
    observedAt,
  )!;

  const generalPrimary = snapshot.windows.find((w) => w.id === 'codex:primary')!;
  assert.deepEqual(generalPrimary.modelMatch, { kind: 'all' });
  assert.deepEqual(generalPrimary.metric, {
    kind: 'percent',
    usedPercent: 83,
    remainingPercent: 17,
  });

  const credits = snapshot.windows.find((w) => w.id === 'codex:credits')!;
  assert.deepEqual(credits.modelMatch, { kind: 'unknown' });
  assert.equal(credits.upstreamActive, false);
  assert.deepEqual(snapshot.extraUsage, {
    enabled: false,
    metric: { kind: 'amount', unit: 'credits', remaining: '0' },
  });

  const spend = snapshot.windows.find((w) => w.id === 'codex:spend')!;
  assert.deepEqual(spend.modelMatch, { kind: 'all' });
  assert.equal(spend.state, 'exhausted');

  const modelSpecific = snapshot.windows.find((w) => w.id === 'model-specific:primary')!;
  assert.deepEqual(modelSpecific.modelMatch, { kind: 'models', modelIds: ['model-specialized'] });

  const opaqueBucket = snapshot.windows.find((w) => w.id === 'opaque-bucket:primary')!;
  assert.deepEqual(opaqueBucket.modelMatch, { kind: 'unknown' });
});

test('Codex spendControlReached and rateLimitReachedType project exhaustion even without detail buckets', async () => {
  const spendOnly = normalizeCodexQuota(
    {
      ordinaryUsageAllowed: false,
      accountId: 'acct-spend',
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798343262 },
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: true,
        planType: 'prolite',
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: null,
    },
    scope,
    observedAt,
  )!;
  const spendWin = spendOnly.windows.find((w) => w.id === 'codex:spend')!;
  assert.ok(spendWin);
  assert.deepEqual(spendWin.modelMatch, { kind: 'all' });
  assert.equal(spendWin.state, 'exhausted');
  assert.deepEqual(spendWin.metric, { kind: 'unknown' });

  const limitOnly = normalizeCodexQuota(
    {
      ordinaryUsageAllowed: false,
      accountId: 'acct-limit',
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: null,
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: false,
        planType: null,
        rateLimitReachedType: 'rate_limit_reached',
      },
      rateLimitsByLimitId: null,
    },
    scope,
    observedAt,
  )!;
  const limitWin = limitOnly.windows.find((w) => w.id === 'codex:limit')!;
  assert.ok(limitWin);
  assert.deepEqual(limitWin.modelMatch, { kind: 'all' });
  assert.equal(limitWin.state, 'exhausted');

  // Sparse passive notifications with pure exhaustion signals are meaningful and recoverable.
  let listener: (raw: unknown) => void = () => {};
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return response();
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scope,
  );
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');

  listener({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        spendControlReached: true,
      },
    },
  });
  const afterSpend = await quota.read({ mode: 'cached' });
  assert.equal(afterSpend.kind, 'available');
  if (afterSpend.kind === 'available') {
    const win = afterSpend.snapshot.windows.find((w) => w.id === 'codex:spend');
    assert.equal(win?.state, 'exhausted');
    assert.deepEqual(win?.modelMatch, { kind: 'all' });
  }

  listener({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
      },
    },
  });
  const afterLimit = await quota.read({ mode: 'cached' });
  assert.equal(afterLimit.kind, 'available');
  if (afterLimit.kind === 'available') {
    assert.equal(
      afterLimit.snapshot.windows.find((w) => w.id === 'codex:limit')?.state,
      'exhausted',
    );
  }

  // Healthy update clears synthetic limit/spend exhaustion markers cleanly.
  listener({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1798343262 },
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    },
  });
  const recovered = await quota.read({ mode: 'cached' });
  assert.equal(recovered.kind, 'available');
  if (recovered.kind === 'available') {
    assert.equal(
      recovered.snapshot.windows.find((w) => w.id === 'codex:limit'),
      undefined,
    );
    assert.equal(
      recovered.snapshot.windows.find((w) => w.id === 'codex:spend'),
      undefined,
    );
  }

  // Sparse recovery frames WITHOUT primary/secondary clear synthetic :spend and :limit windows and advance observedAt.
  let clockMs = Date.parse('2026-12-22T02:00:00.000Z');
  let sparseListener: (raw: unknown) => void = () => {};
  const sparseRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return response();
    },
    observe(next) {
      sparseListener = next;
      return () => {};
    },
  };
  const sparseQuota = createCodexQuota(
    async () => sparseRpc,
    () => scope,
    { now: () => clockMs },
  );
  assert.equal((await sparseQuota.read({ mode: 'refresh' })).kind, 'available');

  clockMs += 10_000;
  sparseListener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: 'codex', spendControlReached: true } },
  });
  sparseListener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: 'codex', rateLimitReachedType: 'rate_limit_reached' } },
  });
  const exhaustedCached = await sparseQuota.read({ mode: 'cached' });
  assert.equal(exhaustedCached.kind, 'available');
  if (exhaustedCached.kind === 'available') {
    assert.equal(
      exhaustedCached.snapshot.windows.find((w) => w.id === 'codex:spend')?.state,
      'exhausted',
    );
    assert.equal(
      exhaustedCached.snapshot.windows.find((w) => w.id === 'codex:limit')?.state,
      'exhausted',
    );
  }

  clockMs += 10_000;
  sparseListener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: 'codex', spendControlReached: false } },
  });
  const afterSpendRecovery = await sparseQuota.read({ mode: 'cached' });
  assert.equal(afterSpendRecovery.kind, 'available');
  if (afterSpendRecovery.kind === 'available') {
    assert.equal(afterSpendRecovery.snapshot.observedAt, new Date(clockMs).toISOString());
    assert.equal(
      afterSpendRecovery.snapshot.windows.find((w) => w.id === 'codex:spend'),
      undefined,
    );
    assert.equal(
      afterSpendRecovery.snapshot.windows.find((w) => w.id === 'codex:limit')?.state,
      'exhausted',
    );
  }

  clockMs += 10_000;
  sparseListener({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { limitId: 'codex', rateLimitReachedType: null } },
  });
  const afterLimitRecovery = await sparseQuota.read({ mode: 'cached' });
  assert.equal(afterLimitRecovery.kind, 'available');
  if (afterLimitRecovery.kind === 'available') {
    assert.equal(afterLimitRecovery.snapshot.observedAt, new Date(clockMs).toISOString());
    assert.equal(
      afterLimitRecovery.snapshot.windows.find((w) => w.id === 'codex:limit'),
      undefined,
    );
  }
  sparseQuota.close();
  quota.close();
});

test('Codex quota.attach re-mounts cleanly across RPC reconnect without duplicate listeners and invalidates on account change', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let activeHostScope = scopeA;
  let accountId = 'acct-a';

  let rpc1ObserveCalls = 0;
  let rpc1Listener: (raw: unknown) => void = () => {};
  const rpc1: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return {
        ordinaryUsageAllowed: true,
        rateLimits: {
          ...limits,
          primary: { usedPercent: 69, windowDurationMins: 10080, resetsAt: 1798343262 },
          credits: { hasCredits: false, unlimited: false, balance: '0' },
          planType: 'prolite',
        },
        rateLimitsByLimitId: null,
        accountId,
      };
    },
    observe(next) {
      rpc1ObserveCalls++;
      rpc1Listener = next;
      return () => {};
    },
  };

  let rpc2ObserveCalls = 0;
  let rpc2Listener: (raw: unknown) => void = () => {};
  const rpc2: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return {
        ordinaryUsageAllowed: true,
        rateLimits: {
          ...limits,
          primary: { usedPercent: 72, windowDurationMins: 10080, resetsAt: 1798343262 },
          credits: { hasCredits: false, unlimited: false, balance: '0' },
          planType: 'prolite',
        },
        rateLimitsByLimitId: null,
        accountId,
      };
    },
    observe(next) {
      rpc2ObserveCalls++;
      rpc2Listener = next;
      return () => {};
    },
  };

  let currentRpc = rpc1;
  const quota = createCodexQuota(
    async () => currentRpc,
    (identity) => {
      assert.equal(identity, accountId);
      return activeHostScope;
    },
  );

  try {
    // attach() is idempotent on the same RPC instance.
    quota.attach(rpc1);
    quota.attach(rpc1);
    assert.equal(rpc1ObserveCalls, 1);

    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    assert.deepEqual(quota.scope(), scopeA);

    // Disconnect invalidates verified scope and cached baseline immediately.
    rpc1Listener(null);
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });

    // Reconnect on rpc2 re-attaches observer and receives real-time updates after refresh.
    currentRpc = rpc2;
    quota.attach(rpc2);
    assert.equal(rpc2ObserveCalls, 1);
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');

    rpc2Listener({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1798343262 },
          credits: { hasCredits: false, unlimited: false, balance: '0' },
        },
      },
    });
    const updated = await quota.read({ mode: 'cached' });
    assert.equal(updated.kind, 'available');
    if (updated.kind === 'available') {
      const primary = updated.snapshot.windows.find((w) => w.id === 'codex:primary')!;
      assert.equal(primary.metric.kind, 'percent');
      if (primary.metric.kind === 'percent') {
        assert.equal(primary.metric.usedPercent, 83);
        assert.equal(primary.metric.remainingPercent, 17);
      }
    }

    // Account switch notification immediately invalidates old baseline (never returns stale account A data).
    rpc2Listener({
      method: 'account/updated',
      params: {
        authMode: 'chatgpt',
        planType: 'pro',
        reason: 'workspaceRoutingReady',
        accountId: 'acct-b',
      },
    });
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });

    // Re-verify as account B, then test host scope drift + logout fail-closed.
    accountId = 'acct-b';
    activeHostScope = scopeB;
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    assert.deepEqual(quota.scope(), scopeB);
    activeHostScope = { ...scopeB, quotaScopeId: 'scope-changed' };
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });

    activeHostScope = scopeB;
    rpc2Listener({ method: 'account/logout', params: {} });
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
  } finally {
    quota.close();
  }
});

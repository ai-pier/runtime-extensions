import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexQuota, normalizeCodexQuota, projectCodexQuotaHistory } from '../src/quota.ts';
import { codexQuotaAttribution } from '../src/quota-attribution.ts';
import { isUnsupportedMethod, type CodexRpc } from '../src/transport.ts';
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

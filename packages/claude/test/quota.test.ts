import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeQuotaEvents, normalizeClaudeQuotaEvent } from '../src/quota-events.ts';
import { claudeQuotaAttribution, projectClaudeAccountInfo } from '../src/quota-attribution.ts';
const scope = { quotaScopeId: 'claude-test', accountGeneration: 'generation-test' };
const raw = {
  type: 'rate_limit_event',
  uuid: 'event-test',
  session_id: 'session-test',
  rate_limit_info: {
    status: 'allowed_warning',
    rateLimitType: 'five_hour',
    utilization: 0.75,
    resetsAt: 1800000000,
  },
};
test('Claude formal event retains status but never guesses utilization/reset units', () => {
  const snapshot = normalizeClaudeQuotaEvent(raw, scope, '2026-12-18T00:00:00Z');
  assert.equal(snapshot.completeness, 'partial');
  assert.deepEqual(snapshot.windows[0].metric, { kind: 'unknown' });
  assert.equal(snapshot.windows[0].resetsAt, undefined);
  assert.equal(snapshot.windows[0].state, 'warning');
  const missing = normalizeClaudeQuotaEvent(
    { ...raw, rate_limit_info: { status: 'allowed' } },
    scope,
    '2026-12-18T00:00:00Z',
  );
  assert.deepEqual(missing.windows[0].metric, { kind: 'unknown' });
  assert.throws(() =>
    normalizeClaudeQuotaEvent(
      { ...raw, rate_limit_info: { status: 'allowed', utilization: NaN } },
      scope,
      '2026-12-18T00:00:00Z',
    ),
  );
});
test('accountInfo retains non-sensitive categories only; firstParty alone is not subscription', () => {
  const account = projectClaudeAccountInfo({
    apiProvider: 'firstParty',
    subscriptionType: 'pro',
    email: 'not-retained@example.test',
    organization: 'not-retained',
    tokenSource: 'not-retained',
  });
  assert.deepEqual(account, { apiProvider: 'firstParty', subscriptionType: 'pro' });
  assert.equal(
    claudeQuotaAttribution(undefined, { apiProvider: 'firstParty' }, scope).channel,
    'unknown',
  );
  const unknown = claudeQuotaAttribution('native', { apiProvider: 'firstParty' }, scope);
  if (unknown.channel === 'native') assert.equal(unknown.nativeMode, 'unknown');
  assert.equal(
    claudeQuotaAttribution('native', { apiProvider: 'gateway' }, scope).channel,
    'unknown',
  );
  assert.equal(claudeQuotaAttribution('custom-gateway', account, scope).channel, 'provider');
});
test('Claude passive windows require matching subscription/provider/session and never active get_usage', async () => {
  const quota = createClaudeQuotaEvents(
    () => scope,
    async () => ({ apiProvider: 'firstParty', subscriptionType: 'pro' }),
  );
  assert.equal(quota.capabilities.active, 'unsupported');
  quota.ingest(raw, 'session-test', 'native');
  assert.deepEqual(await quota.read(), { kind: 'unavailable', reason: 'not-observed' });
  await quota.account(undefined, 'session-test');
  quota.ingest(raw, 'other-session', 'native');
  quota.ingest(raw, 'session-test', 'custom-gateway');
  assert.deepEqual(await quota.read(), { kind: 'unavailable', reason: 'not-observed' });
  quota.ingest(raw, 'session-test', 'native');
  assert.equal((await quota.read()).kind, 'available');
});

test('Claude per-session provenance isolates concurrent project provider classification and generations', async () => {
  let generation = 'generation-test';
  const quota = createClaudeQuotaEvents(
    () => ({ ...scope, accountGeneration: generation }),
    async (cwd) =>
      cwd === '/native'
        ? { apiProvider: 'firstParty', subscriptionType: 'pro' }
        : { apiProvider: 'gateway', subscriptionType: 'pro' },
  );
  await Promise.all([
    quota.account('/native', 'native-session'),
    quota.account('/proxy', 'proxy-session'),
  ]);
  quota.ingest({ ...raw, session_id: 'proxy-session' }, 'proxy-session', 'native');
  assert.deepEqual(await quota.read(), { kind: 'unavailable', reason: 'not-observed' });
  generation = 'new-generation';
  quota.ingest({ ...raw, session_id: 'native-session' }, 'native-session', 'native');
  assert.deepEqual(await quota.read(), { kind: 'unavailable', reason: 'not-observed' });
  await quota.account('/native', 'native-session');
  quota.ingest({ ...raw, session_id: 'native-session' }, 'native-session', 'native');
  assert.equal((await quota.read()).kind, 'available');
});

test('malformed formal events stay failed until a later validated event', async () => {
  const quota = createClaudeQuotaEvents(
    () => scope,
    async () => ({ apiProvider: 'firstParty', subscriptionType: 'pro' }),
  );
  await quota.account('/native', 'session-test');
  quota.ingest(
    { ...raw, rate_limit_info: { status: 'allowed', utilization: NaN } },
    'session-test',
    'native',
  );
  assert.deepEqual(await quota.read(), { kind: 'failed', code: 'protocol-error' });
  quota.ingest(raw, 'session-test', 'native');
  assert.equal((await quota.read()).kind, 'available');
});

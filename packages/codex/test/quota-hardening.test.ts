import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { createCodexQuota } from '../src/quota.ts';
import {
  QUOTA_CAUSE_CODES,
  classifyCauseCode,
  classifyQuotaFailure,
  safeCauseCode,
} from '../src/quota-errors.ts';
import {
  connectCodex,
  isRateLimitedQuotaError,
  isTimeoutRpcError,
  type CodexRpc,
} from '../src/transport.ts';

const captureConfig = { config: { model_provider: null } };
const captureAccount = {
  account: { type: 'chatgpt', email: 'redacted@example.test', planType: 'prolite' },
};
function makeRateLimits(accountId: string | null, usedPercent = 25) {
  return {
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex',
      limitName: null,
      normalModelSlug: null,
      primary: { usedPercent, windowDurationMins: 10080, resetsAt: 1797908363 },
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: false,
      planType: 'prolite',
      rateLimitReachedType: null,
    },
    rateLimitsByLimitId: null,
    accountId,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Gate = ReturnType<typeof deferred<void>>;

test('Codex scope and cached reads preserve the verified identity until logout, account switch or generation change', async (t) => {
  let accountId = 'acct-a';
  let notify!: (raw: unknown) => void;
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return makeRateLimits(accountId);
    },
    observe(next) {
      notify = next;
      return () => {};
    },
  };

  // QuotaStore preserves the legacy generation on first binding. Omitting a
  // verified identity signals logout, even when the caller only wants to read.
  let state: 'legacy' | 'verified' | 'detached' = 'legacy';
  let boundIdentity: string | undefined;
  let generation = 1;
  let detaches = 0;
  const identities: (string | undefined)[] = [];
  function resolveScope(identity?: string) {
    identities.push(identity);
    if (identity === undefined && state === 'verified') {
      state = 'detached';
      detaches++;
      generation++;
    } else if (identity !== undefined) {
      if (state !== 'legacy' && identity !== boundIdentity) generation++;
      state = 'verified';
    }
    boundIdentity = identity;
    return { quotaScopeId: 'scope', accountGeneration: `gen-${generation}` };
  }
  const quota = createCodexQuota(async () => rpc, resolveScope);
  t.after(() => quota.close());

  async function refreshAndCheck(expectedGeneration: string) {
    const result = await quota.read({ mode: 'refresh' });
    assert.equal(result.kind, 'available');
    assert.deepEqual(result.snapshot.scope, {
      quotaScopeId: 'scope',
      accountGeneration: expectedGeneration,
    });
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(quota.scope(), result.snapshot.scope);
      assert.deepEqual(await quota.read({ mode: 'cached' }), result);
    }
    assert.equal(boundIdentity, accountId);
    assert.equal(detaches, 0);
  }
  async function checkUnavailable() {
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
  }

  await refreshAndCheck('gen-1');
  notify({ method: 'account/logout' });
  await checkUnavailable();
  accountId = 'acct-b';
  await refreshAndCheck('gen-2');
  accountId = 'acct-c';
  notify({
    method: 'account/updated',
    params: { authMode: 'chatgpt', reason: 'workspaceRoutingReady', accountId },
  });
  await checkUnavailable();
  await refreshAndCheck('gen-3');

  generation++;
  await checkUnavailable();
  assert.equal(identities.includes(undefined), false);
  assert.equal(detaches, 0);
});

for (const [change, externalIdentity, shared] of [
  ['logout', undefined, false],
  ['account switch', 'acct-b', false],
  ['logout while a sibling retains A', undefined, true],
  ['account switch while a sibling retains A', 'acct-b', true],
] as const) {
  test(`Codex read-only scope checks cannot restore A after external ${change}`, async (t) => {
    const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-1' };
    const siblingScope = shared ? scopeA : undefined;
    let binding: { identity: string | undefined; scope: typeof scopeA } = {
      identity: 'acct-a',
      scope: scopeA,
    };
    const writes: (string | undefined)[] = [];
    const quota = createCodexQuota(
      async () => ({
        async request(method) {
          if (method === 'config/read') return captureConfig;
          if (method === 'account/read') return captureAccount;
          return makeRateLimits('acct-a');
        },
      }),
      (identity) => {
        writes.push(identity);
        // A writable rebind would rejoin the sibling's original generation.
        const scope =
          binding.identity === identity
            ? binding.scope
            : (siblingScope ?? { ...scopeA, accountGeneration: 'gen-3' });
        binding = { identity, scope };
        return scope;
      },
      {
        peekScope(identity) {
          assert.equal(identity, 'acct-a');
          return binding.identity === identity ? binding.scope : undefined;
        },
      },
    );
    t.after(() => quota.close());
    const refreshed = await quota.read({ mode: 'refresh' });
    assert.equal(refreshed.kind, 'available');
    assert.deepEqual(quota.scope(), scopeA);
    assert.deepEqual(await quota.read({ mode: 'cached' }), refreshed);

    const external = {
      identity: externalIdentity,
      scope: { quotaScopeId: 'scope-other', accountGeneration: 'gen-2' },
    };
    binding = external;
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
    assert.deepEqual(writes, ['acct-a']);
    assert.equal(binding, external);
  });
}

test('Finding 1: workspaceRoutingReady without accountId fails closed once an account is verified', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  let listener: (raw: unknown) => void = () => {};
  let gate: Gate | undefined;
  let started: Gate | undefined;
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      if (started) started.resolve();
      if (gate) await gate.promise;
      return makeRateLimits('acct-a', 20);
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scopeA,
  );
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
  assert.deepEqual(quota.scope(), scopeA);

  // Explicit matching accountId preserves verified state.
  listener({
    method: 'account/updated',
    params: {
      authMode: 'chatgpt',
      planType: 'prolite',
      reason: 'workspaceRoutingReady',
      accountId: 'acct-a',
    },
  });
  assert.deepEqual(quota.scope(), scopeA);
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');

  // Missing or null accountId after verification must fail closed and invalidate cache + epoch.
  for (const params of [
    { authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady' },
    { authMode: 'chatgpt', planType: 'prolite', reason: 'workspaceRoutingReady', accountId: null },
  ]) {
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    gate = deferred();
    started = deferred();
    const inFlight = quota.read({ mode: 'refresh' });
    await started.promise;
    listener({ method: 'account/updated', params });
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
    gate.resolve();
    assert.deepEqual(await inFlight, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(quota.scope(), undefined);
    gate = undefined;
    started = undefined;
  }
  quota.close();
});

test('Finding 2: observe(shared) and epoch start before config/read and dedicated observer notifications invalidate', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  // 2a: invalidation during config/read on shared rpc must fail closed.
  let sharedListener: (raw: unknown) => void = () => {};
  let configStarted = deferred();
  let configGate = deferred();
  let holdConfig = true;
  const sharedOnlyRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') {
        if (holdConfig) {
          configStarted.resolve();
          await configGate.promise;
        }
        return captureConfig;
      }
      if (method === 'account/read') return captureAccount;
      return makeRateLimits('acct-a', 15);
    },
    observe(next) {
      sharedListener = next;
      return () => {};
    },
  };
  const sharedQuota = createCodexQuota(
    async () => sharedOnlyRpc,
    () => scopeA,
  );
  const pendingShared = sharedQuota.read({ mode: 'refresh' });
  await configStarted.promise;
  // Shared observer must already be mounted before config/read resolves.
  sharedListener({ method: 'account/logout', params: {} });
  configGate.resolve();
  assert.deepEqual(await pendingShared, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.equal(sharedQuota.scope(), undefined);
  sharedQuota.close();

  // 2b: dedicated observer notifications (logout, non-allowed account/updated, disconnect) invalidate.
  for (const dedicatedEvent of [
    { method: 'account/logout', params: {} },
    { method: 'account/updated', params: { authMode: 'chatgpt', reason: null } },
    null,
  ]) {
    let dedicatedListener: (raw: unknown) => void = () => {};
    let holdRateLimits = false;
    const rlStarted = deferred();
    const rlGate = deferred();
    let dedicatedObservedRemoved = false;
    const sharedWithObserver: CodexRpc = {
      async request() {
        throw new Error('must use dedicated observer');
      },
      observe: () => () => {},
      async openObserver() {
        return {
          async request(method) {
            if (method === 'config/read') return captureConfig;
            if (method === 'account/read') return captureAccount;
            if (holdRateLimits) {
              rlStarted.resolve();
              await rlGate.promise;
            }
            return makeRateLimits('acct-a', 30);
          },
          observe(next) {
            dedicatedListener = next;
            return () => {
              dedicatedObservedRemoved = true;
            };
          },
          async close() {
            // Real transport emits null on close; listener must already be detached before close().
            if (!dedicatedObservedRemoved) dedicatedListener(null);
          },
        };
      },
    };
    const quota = createCodexQuota(
      async () => sharedWithObserver,
      () => scopeA,
    );
    // First refresh succeeds and its own finally close must not self-invalidate.
    assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
    assert.deepEqual(quota.scope(), scopeA);
    assert.equal(dedicatedObservedRemoved, true);

    // Second refresh receives invalidating frame on the dedicated connection itself.
    holdRateLimits = true;
    dedicatedObservedRemoved = false;
    const inFlight = quota.read({ mode: 'refresh' });
    await rlStarted.promise;
    dedicatedListener(dedicatedEvent);
    rlGate.resolve();
    assert.deepEqual(await inFlight, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(quota.scope(), undefined);
    assert.deepEqual(await quota.read({ mode: 'cached' }), {
      kind: 'unavailable',
      reason: 'not-observed',
    });
    quota.close();
  }
});

test('Finding 3: accountId null clears previously verified scope and cached baseline', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  let accountId: string | null = 'acct-a';
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      return makeRateLimits(accountId, 40);
    },
    observe: () => () => {},
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scopeA,
  );
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
  assert.deepEqual(quota.scope(), scopeA);
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');

  accountId = null;
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'unavailable',
    reason: 'scope-unverified',
  });
  assert.equal(quota.scope(), undefined);
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  quota.close();
});

test('Finding 4: concurrent A/B refresh race never allows stale A to overwrite newer B', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let currentHostScope = scopeA;
  const resolveScope = (identity?: string) => {
    if (identity === 'acct-a') return scopeA;
    if (identity === 'acct-b') return scopeB;
    return currentHostScope;
  };

  // Warm start on A, then concurrent A (slow) and B (fast).
  let callIndex = 0;
  const slowAStarted = deferred();
  const slowAGate = deferred();
  const fastBStarted = deferred();
  const fastBGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      const idx = ++callIndex;
      if (idx === 1) return makeRateLimits('acct-a', 10);
      if (idx === 2) {
        slowAStarted.resolve();
        await slowAGate.promise;
        return makeRateLimits('acct-a', 11);
      }
      fastBStarted.resolve();
      await fastBGate.promise;
      return makeRateLimits('acct-b', 88);
    },
    observe: () => () => {},
  };
  const quota = createCodexQuota(async () => rpc, resolveScope);
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
  assert.deepEqual(quota.scope(), scopeA);

  const staleRefreshA = quota.read({ mode: 'refresh' });
  await slowAStarted.promise;
  const switchRefreshB = quota.read({ mode: 'refresh' });
  await fastBStarted.promise;

  // B completes first and switches verified scope to B.
  currentHostScope = scopeB;
  fastBGate.resolve();
  const resultB = await switchRefreshB;
  assert.equal(resultB.kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);

  // Stale A finishes later and must fail closed without overwriting B.
  slowAGate.resolve();
  assert.deepEqual(await staleRefreshA, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(quota.scope(), scopeB);
  const cached = await quota.read({ mode: 'cached' });
  assert.equal(cached.kind, 'available');
  if (cached.kind === 'available') {
    assert.deepEqual(cached.snapshot.scope, scopeB);
    const primary = cached.snapshot.windows.find((w) => w.id === 'codex:primary')!;
    assert.equal(primary.metric.kind, 'percent');
    if (primary.metric.kind === 'percent') assert.equal(primary.metric.usedPercent, 88);
  }
  quota.close();

  // Cold start concurrent A (slow) and B (fast): B commits first, A must not overwrite B.
  let coldCall = 0;
  const coldAStarted = deferred();
  const coldAGate = deferred();
  const coldBStarted = deferred();
  const coldBGate = deferred();
  currentHostScope = scopeB;
  const coldQuota = createCodexQuota(
    async () => ({
      async request(method) {
        if (method === 'config/read') return captureConfig;
        if (method === 'account/read') return captureAccount;
        const idx = ++coldCall;
        if (idx === 1) {
          coldAStarted.resolve();
          await coldAGate.promise;
          return makeRateLimits('acct-a', 12);
        }
        coldBStarted.resolve();
        await coldBGate.promise;
        return makeRateLimits('acct-b', 77);
      },
      observe: () => () => {},
    }),
    resolveScope,
  );
  const coldA = coldQuota.read({ mode: 'refresh' });
  await coldAStarted.promise;
  const coldB = coldQuota.read({ mode: 'refresh' });
  await coldBStarted.promise;
  coldBGate.resolve();
  assert.equal((await coldB).kind, 'available');
  assert.deepEqual(coldQuota.scope(), scopeB);
  coldAGate.resolve();
  assert.deepEqual(await coldA, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(coldQuota.scope(), scopeB);
  coldQuota.close();
});

test('Finding 5: close() cancels in-flight refresh and adapter.close() never respawns a child process', async (t) => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  // 5a: unit test on createCodexQuota.
  let openCalls = 0;
  const readStarted = deferred();
  const quota = createCodexQuota(
    async () => {
      openCalls++;
      return {
        async request(method) {
          if (method === 'config/read') return captureConfig;
          if (method === 'account/read') return captureAccount;
          readStarted.resolve();
          return new Promise(() => {});
        },
        observe: () => () => {},
      };
    },
    () => scopeA,
  );
  const pending = quota.read({ mode: 'refresh' });
  await readStarted.promise;
  quota.close();
  assert.deepEqual(await pending, { kind: 'failed', code: 'upstream-error' });
  assert.equal(openCalls, 1);
  // Post-close refresh must fail without invoking open().
  assert.deepEqual(await quota.read({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'upstream-error',
  });
  assert.equal(openCalls, 1);

  // 5b: real stdio child process adapter close() while refresh is in-flight.
  const home = await mkdtemp(join(tmpdir(), 'codex-close-no-respawn-'));
  const spawnLog = join(home, 'spawns.log');
  const rlMarker = join(home, 'rl-started');
  const executable = join(home, 'stall-codex.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: ${JSON.stringify(captureConfig)} }) + '\\n');
    return;
  }
  if (msg.method === 'account/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: ${JSON.stringify(captureAccount)} }) + '\\n');
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    writeFileSync(${JSON.stringify(rlMarker)}, '1');
    // Stall until closed.
  }
});
`,
    { mode: 0o700 },
  );
  const adapter = createCodexAdapter({
    home,
    executable,
    endpoint: 'stdio://',
    quotaScope: () => scopeA,
  });
  t.after(async () => {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  });

  const inFlight = adapter.readQuota!({ mode: 'refresh' });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await readFile(rlMarker, 'utf8');
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  await adapter.close!();
  assert.deepEqual(await inFlight, { kind: 'failed', code: 'upstream-error' });
  // Give any erroneous async retry a chance to run, then verify strictly 1 spawn occurred.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const spawns = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(spawns.length, 1);
  // Post-close adapter operations must reject/fail closed without spawning.
  assert.deepEqual(await adapter.readQuota!({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'upstream-error',
  });
  await assert.rejects(() => adapter.list!(), { code: 'codex_disconnected', status: 503 });
  const spawnsAfter = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(spawnsAfter.length, 1);
});

test('Finding 6: openDedicated abort cleans up late link and finally close is bounded with redacted diagnostics', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const events: Array<Record<string, unknown>> = [];
  const onEvent = (message: unknown) => events.push(message as Record<string, unknown>);
  channel('ai-pier.codex.quota').subscribe(onEvent);
  try {
    // 6a: abort during openObserver cleans up late-arriving link in the background.
    const lateOpen = deferred<CodexRpc>();
    let lateClosed = false;
    const lateCloseDone = deferred();
    const controller = new AbortController();
    const abortQuota = createCodexQuota(
      async () => ({
        async request() {
          throw new Error('must use observer');
        },
        observe: () => () => {},
        openObserver: () => lateOpen.promise,
      }),
      () => scopeA,
    );
    const pendingAbort = abortQuota.read({ mode: 'refresh', signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('user-cancelled-open'));
    await assert.rejects(pendingAbort, /user-cancelled-open/);
    lateOpen.resolve({
      async request() {
        return {};
      },
      async close() {
        lateClosed = true;
        lateCloseDone.resolve();
        throw new Error('late close failed sk-secret-late');
      },
    });
    await lateCloseDone.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lateClosed, true);
    assert.ok(
      events.some(
        (e) => e.code === 'upstream-error' && e.stage === 'close' && e.causeCode === 'close_error',
      ),
    );
    assert.ok(!JSON.stringify(events).includes('sk-secret-late'));
    abortQuota.close();

    // 6b: finally close error publishes redacted diagnostic instead of silently swallowing.
    events.length = 0;
    const closeErrorQuota = createCodexQuota(
      async () => ({
        async request() {
          throw new Error('must use observer');
        },
        observe: () => () => {},
        async openObserver() {
          return {
            async request(method) {
              if (method === 'config/read') return captureConfig;
              if (method === 'account/read') return captureAccount;
              return makeRateLimits('acct-a', 22);
            },
            async close() {
              throw new Error('close boom sk-secret-finally');
            },
          };
        },
      }),
      () => scopeA,
    );
    assert.equal((await closeErrorQuota.read({ mode: 'refresh' })).kind, 'available');
    assert.equal(events.length, 1);
    assert.equal(events[0].code, 'upstream-error');
    assert.equal(events[0].stage, 'close');
    assert.equal(events[0].causeCode, 'close_error');
    assert.ok(!JSON.stringify(events[0]).includes('sk-secret-finally'));
    closeErrorQuota.close();

    // 6c: hanging dedicated.close() is bounded (does not block finally forever).
    events.length = 0;
    const hangCloseQuota = createCodexQuota(
      async () => ({
        async request() {
          throw new Error('must use observer');
        },
        observe: () => () => {},
        async openObserver() {
          return {
            async request(method) {
              if (method === 'config/read') return captureConfig;
              if (method === 'account/read') return captureAccount;
              return makeRateLimits('acct-a', 23);
            },
            close() {
              return new Promise(() => {});
            },
          };
        },
      }),
      () => scopeA,
    );
    const start = Date.now();
    assert.equal((await hangCloseQuota.read({ mode: 'refresh' })).kind, 'available');
    const elapsed = Date.now() - start;
    assert.ok(
      elapsed >= 1_400 && elapsed < 3_500,
      `expected bounded close timeout, got ${elapsed}ms`,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].code, 'timeout');
    assert.equal(events[0].stage, 'close');
    assert.equal(events[0].causeCode, 'close_error');
    hangCloseQuota.close();
  } finally {
    channel('ai-pier.codex.quota').unsubscribe(onEvent);
  }
});

test('Finding 7: synchronous abort inside operation never hangs abortable()', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const openController = new AbortController();
  const openSyncAbortQuota = createCodexQuota(
    () => {
      openController.abort(new Error('sync-open-abort'));
      return new Promise(() => {});
    },
    () => scopeA,
  );
  await assert.rejects(
    openSyncAbortQuota.read({ mode: 'refresh', signal: openController.signal }),
    /sync-open-abort/,
  );
  openSyncAbortQuota.close();

  const reqController = new AbortController();
  const reqSyncAbortQuota = createCodexQuota(
    async () => ({
      request() {
        reqController.abort(new Error('sync-request-abort'));
        return new Promise(() => {});
      },
      observe: () => () => {},
    }),
    () => scopeA,
  );
  await assert.rejects(
    reqSyncAbortQuota.read({ mode: 'refresh', signal: reqController.signal }),
    /sync-request-abort/,
  );
  reqSyncAbortQuota.close();
});

test('Finding 8 & 9: malformed JSON frame yields codex_protocol without retry, and 504 after 429 ms classifies as timeout', async (t) => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  assert.equal(isRateLimitedQuotaError(-32603, '504: request timed out after 429 ms'), false);
  assert.equal(isRateLimitedQuotaError(-32603, 'error after 429 ms'), false);
  assert.equal(isRateLimitedQuotaError(-32603, 'HTTP/1.1 429'), true);
  assert.equal(isRateLimitedQuotaError(-32603, 'status: 429'), true);
  assert.equal(isRateLimitedQuotaError(-32603, '429 Too Many Requests'), true);
  assert.equal(isTimeoutRpcError(-32603, '504: request timed out after 429 ms'), true);

  const home = await mkdtemp(join(tmpdir(), 'codex-ws-hardening-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `ws://127.0.0.1:${address.port}`;

  let mode: 'malformed-json' | 'timeout-with-429-ms' = 'malformed-json';
  let rateLimitRequests = 0;

  server.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string };
      if (msg.method === 'initialized') return;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ id: msg.id, result: { codexHome: home } }));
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
        rateLimitRequests++;
        if (mode === 'malformed-json') {
          ws.send('{"broken-json":');
          return;
        }
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { code: -32603, message: '504: request timed out after 429 ms' },
          }),
        );
      }
    });
  });

  const adapter = createCodexAdapter({ home, endpoint, quotaScope: () => scopeA });
  const events: Array<Record<string, unknown>> = [];
  const onEvent = (message: unknown) => events.push(message as Record<string, unknown>);
  channel('ai-pier.codex.quota').subscribe(onEvent);
  t.after(async () => {
    channel('ai-pier.codex.quota').unsubscribe(onEvent);
    await adapter.close?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });

  // Finding 8: malformed JSON frame must fail with protocol-error and must NOT retry.
  mode = 'malformed-json';
  rateLimitRequests = 0;
  assert.deepEqual(await adapter.readQuota!({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'protocol-error',
  });
  assert.equal(rateLimitRequests, 1);
  assert.equal(events.at(-1)?.code, 'protocol-error');
  assert.equal(events.at(-1)?.causeCode, 'codex_protocol');

  // Verify connectCodex rejects directly with codex_protocol (502), not codex_disconnected.
  const directBadJson = await connectCodex({ home, executable: 'codex', endpoint }, () => {});
  await assert.rejects(
    () => directBadJson.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
    { code: 'codex_protocol', status: 502 },
  );
  await directBadJson.close?.();

  // Finding 9: "504: request timed out after 429 ms" must classify as codex_timeout / timeout.
  mode = 'timeout-with-429-ms';
  const directTimeout = await connectCodex({ home, executable: 'codex', endpoint }, () => {});
  try {
    await assert.rejects(
      () => directTimeout.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      { code: 'codex_timeout', status: 504 },
    );
  } finally {
    await directTimeout.close?.();
  }
  assert.deepEqual(await adapter.readQuota!({ mode: 'refresh' }), {
    kind: 'failed',
    code: 'timeout',
  });
  assert.deepEqual(
    classifyQuotaFailure(new Error('504: request timed out after 429 ms'), 'rateLimits', false),
    { kind: 'failed', code: 'timeout' },
  );
});

test('Finding 10: status 429 is decoupled from retryAt validation and supports timezone offsets', () => {
  assert.deepEqual(
    classifyQuotaFailure(
      { status: 429, retryAt: '2026-12-22T10:00:00+08:00' },
      'rateLimits',
      false,
    ),
    { kind: 'failed', code: 'rate-limited', retryAt: '2026-12-22T10:00:00+08:00' },
  );
  assert.deepEqual(
    classifyQuotaFailure({ status: 429, retryAt: '2026-12-22T02:00:00.500Z' }, 'rateLimits', false),
    { kind: 'failed', code: 'rate-limited', retryAt: '2026-12-22T02:00:00.500Z' },
  );
  assert.deepEqual(classifyQuotaFailure({ status: 429, retryAt: null }, 'rateLimits', false), {
    kind: 'failed',
    code: 'rate-limited',
  });
  assert.deepEqual(
    classifyQuotaFailure({ status: 429, retryAt: 'invalid-timestamp' }, 'rateLimits', false),
    { kind: 'failed', code: 'rate-limited' },
  );
  assert.deepEqual(classifyQuotaFailure({ code: 429, retryAt: 12345 }, 'rateLimits', false), {
    kind: 'failed',
    code: 'rate-limited',
  });
});

test('Finding 11: causeCode enforces a strict closed whitelist and maps arbitrary secrets to unknown', async () => {
  assert.equal(safeCauseCode('sk-test-123'), 'unknown');
  assert.equal(safeCauseCode('acct-private-99999'), 'unknown');
  assert.equal(safeCauseCode('codex_protocol'), 'codex_protocol');
  assert.equal(
    classifyCauseCode(Object.assign(new Error('secret'), { name: 'sk-test-123' })),
    'unknown',
  );
  assert.equal(
    classifyCauseCode(Object.assign(new Error('secret'), { code: 'acct-private-99999' })),
    'unknown',
  );
  assert.equal(classifyCauseCode({ code: 'sk-test-123' }), 'unknown');
  assert.equal(classifyCauseCode(new PierError('sk-test-123', 'secret', 500)), 'unknown');

  const events: Array<Record<string, unknown>> = [];
  const onEvent = (message: unknown) => events.push(message as Record<string, unknown>);
  channel('ai-pier.codex.quota').subscribe(onEvent);
  try {
    const allowed = new Set<string>(QUOTA_CAUSE_CODES);
    for (const err of [
      Object.assign(new Error('failed'), { name: 'sk-test-123' }),
      Object.assign(new Error('failed'), { code: 'acct-private-99999' }),
      { code: 'sk-test-123', message: 'opaque' },
      new PierError('sk-test-123', 'opaque', 500),
    ]) {
      assert.deepEqual(classifyQuotaFailure(err, 'rateLimits', false), {
        kind: 'failed',
        code: 'upstream-error',
      });
    }
    assert.equal(events.length, 4);
    for (const event of events) {
      assert.equal(event.causeCode, 'unknown');
      assert.ok(allowed.has(String(event.causeCode)));
      const serialized = JSON.stringify(event);
      assert.ok(!serialized.includes('sk-test-123'));
      assert.ok(!serialized.includes('acct-private-99999'));
    }
  } finally {
    channel('ai-pier.codex.quota').unsubscribe(onEvent);
  }
});

test('R2-1: cold-start workspaceRoutingReady with explicit accountId B rejects stale refresh for A', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let listener: (raw: unknown) => void = () => {};
  const rlStarted = deferred();
  const rlGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      rlStarted.resolve();
      await rlGate.promise;
      return makeRateLimits('acct-a', 15);
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    (id) => (id === 'acct-b' ? scopeB : scopeA),
  );
  const inFlight = quota.read({ mode: 'refresh' });
  await rlStarted.promise;
  listener({
    method: 'account/updated',
    params: {
      authMode: 'chatgpt',
      planType: 'prolite',
      reason: 'workspaceRoutingReady',
      accountId: 'acct-b',
    },
  });
  rlGate.resolve();
  assert.deepEqual(await inFlight, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.equal(quota.scope(), undefined);
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  quota.close();
});

test('R2-2: cold-start concurrent A (fast) then newer B (slower) lets B supersede A cleanly', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let currentHostScope = scopeA;
  const resolveScope = (id?: string) =>
    id === 'acct-a' ? scopeA : id === 'acct-b' ? scopeB : currentHostScope;
  let calls = 0;
  const aStarted = deferred();
  const aGate = deferred();
  const bStarted = deferred();
  const bGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      const idx = ++calls;
      if (idx === 1) {
        aStarted.resolve();
        await aGate.promise;
        return makeRateLimits('acct-a', 20);
      }
      bStarted.resolve();
      await bGate.promise;
      return makeRateLimits('acct-b', 65);
    },
    observe: () => () => {},
  };
  const quota = createCodexQuota(async () => rpc, resolveScope);
  const reqA = quota.read({ mode: 'refresh' });
  await aStarted.promise;
  const reqB = quota.read({ mode: 'refresh' });
  await bStarted.promise;

  // Older A completes first on cold start.
  aGate.resolve();
  assert.equal((await reqA).kind, 'available');
  assert.deepEqual(quota.scope(), scopeA);

  // Newer B (started while still cold, higher seq) completes second and supersedes A.
  currentHostScope = scopeB;
  bGate.resolve();
  const resB = await reqB;
  assert.equal(resB.kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);
  const cached = await quota.read({ mode: 'cached' });
  assert.equal(cached.kind, 'available');
  if (cached.kind === 'available') {
    assert.deepEqual(cached.snapshot.scope, scopeB);
  }
  quota.close();
});

test('R2-3: stale refresh with accountId null does not invalidate a newer verified scope B', async () => {
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let calls = 0;
  const staleNullStarted = deferred();
  const staleNullGate = deferred();
  const newerBStarted = deferred();
  const newerBGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      const idx = ++calls;
      if (idx === 1) {
        staleNullStarted.resolve();
        await staleNullGate.promise;
        return makeRateLimits(null, 10);
      }
      newerBStarted.resolve();
      await newerBGate.promise;
      return makeRateLimits('acct-b', 72);
    },
    observe: () => () => {},
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scopeB,
  );
  const staleNull = quota.read({ mode: 'refresh' });
  await staleNullStarted.promise;
  const newerB = quota.read({ mode: 'refresh' });
  await newerBStarted.promise;

  // Newer B commits first.
  newerBGate.resolve();
  assert.equal((await newerB).kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);

  // Older refresh resolves with accountId: null and must NOT wipe B's verified scope/baseline.
  staleNullGate.resolve();
  assert.deepEqual(await staleNull, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(quota.scope(), scopeB);
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');
  quota.close();
});

test('R2-4: structured 429 takes precedence over timeout text in transport and classifier', async (t) => {
  assert.deepEqual(
    classifyQuotaFailure(
      { status: 429, message: '429 rate limit timeout waiting for upstream' },
      'rateLimits',
      false,
    ),
    { kind: 'failed', code: 'rate-limited' },
  );
  assert.deepEqual(
    classifyQuotaFailure(
      { code: 429, message: 'request timeout while rate limited' },
      'rateLimits',
      false,
    ),
    { kind: 'failed', code: 'rate-limited' },
  );
  assert.deepEqual(
    classifyQuotaFailure(
      { status: 504, message: '504 gateway timeout after 429 ms' },
      'rateLimits',
      false,
    ),
    { kind: 'failed', code: 'timeout' },
  );

  const home = await mkdtemp(join(tmpdir(), 'codex-ws-r2-429-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `ws://127.0.0.1:${address.port}`;
  server.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; method?: string };
      if (msg.method === 'initialized') return;
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ id: msg.id, result: { codexHome: home } }));
        return;
      }
      if (msg.method === 'account/rateLimits/read') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { code: 429, message: '429 rate limit timeout' },
          }),
        );
      }
    });
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  const rpc = await connectCodex({ home, executable: 'codex', endpoint }, () => {});
  try {
    await assert.rejects(
      () => rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
      { code: 'quota_rate_limited', status: 429 },
    );
  } finally {
    await rpc.close?.();
  }
});

test('R3-1: cold-start workspaceRoutingReady(B) protects against later-seq in-flight stale A after B commits', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let listener: (raw: unknown) => void = () => {};
  let calls = 0;
  const firstStarted = deferred();
  const firstGate = deferred();
  const secondStarted = deferred();
  const secondGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      const idx = ++calls;
      if (idx === 1) {
        firstStarted.resolve();
        await firstGate.promise;
        return makeRateLimits('acct-b', 42);
      }
      secondStarted.resolve();
      await secondGate.promise;
      return makeRateLimits('acct-a', 11);
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    (id) => (id === 'acct-a' ? scopeA : scopeB),
  );
  const req1 = quota.read({ mode: 'refresh' });
  await firstStarted.promise;
  const req2 = quota.read({ mode: 'refresh' });
  await secondStarted.promise;

  // workspaceRoutingReady(B) arrives while BOTH req1 and req2 are in flight.
  listener({
    method: 'account/updated',
    params: {
      authMode: 'chatgpt',
      planType: 'prolite',
      reason: 'workspaceRoutingReady',
      accountId: 'acct-b',
    },
  });

  // req1 (seq 1) commits B first.
  firstGate.resolve();
  assert.equal((await req1).kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);

  // req2 (seq 2, already in flight when notification arrived) returns stale A and MUST NOT overwrite B.
  secondGate.resolve();
  assert.deepEqual(await req2, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(quota.scope(), scopeB);
  quota.close();
});

test('R3-1b: same-account workspaceRoutingReady(B) arriving AFTER B commits still blocks in-flight stale A', async () => {
  const scopeA = { quotaScopeId: 'scope-a', accountGeneration: 'gen-a' };
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let listener: (raw: unknown) => void = () => {};
  let calls = 0;
  const firstStarted = deferred();
  const firstGate = deferred();
  const secondStarted = deferred();
  const secondGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return captureConfig;
      if (method === 'account/read') return captureAccount;
      const idx = ++calls;
      if (idx === 1) {
        firstStarted.resolve();
        await firstGate.promise;
        return makeRateLimits('acct-b', 42);
      }
      secondStarted.resolve();
      await secondGate.promise;
      return makeRateLimits('acct-a', 11);
    },
    observe(next) {
      listener = next;
      return () => {};
    },
  };
  const quota = createCodexQuota(
    async () => rpc,
    (id) => (id === 'acct-a' ? scopeA : scopeB),
  );
  const req1 = quota.read({ mode: 'refresh' });
  await firstStarted.promise;
  const req2 = quota.read({ mode: 'refresh' });
  await secondStarted.promise;

  // req1 (seq 1) commits B first while req2 (seq 2) is still in flight.
  firstGate.resolve();
  assert.equal((await req1).kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);

  // Same-account workspaceRoutingReady(B) arrives AFTER B committed -> must pin notifiedAtSeq >= 2.
  listener({
    method: 'account/updated',
    params: {
      authMode: 'chatgpt',
      planType: 'prolite',
      reason: 'workspaceRoutingReady',
      accountId: 'acct-b',
    },
  });

  // req2 returns stale A and must NOT overwrite B.
  secondGate.resolve();
  assert.deepEqual(await req2, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(quota.scope(), scopeB);
  quota.close();
});

test('R3-2: stale config/read or account/read non-subscription result never wipes newer committed B', async () => {
  const scopeB = { quotaScopeId: 'scope-b', accountGeneration: 'gen-b' };
  let configCalls = 0;
  const staleConfigStarted = deferred();
  const staleConfigGate = deferred();
  const newerBStarted = deferred();
  const newerBGate = deferred();
  const rpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') {
        const idx = ++configCalls;
        if (idx === 1) {
          staleConfigStarted.resolve();
          await staleConfigGate.promise;
          return { config: { model_provider: 'custom-proxy' } };
        }
        return captureConfig;
      }
      if (method === 'account/read') return captureAccount;
      newerBStarted.resolve();
      await newerBGate.promise;
      return makeRateLimits('acct-b', 55);
    },
    observe: () => () => {},
  };
  const quota = createCodexQuota(
    async () => rpc,
    () => scopeB,
  );
  const staleReq = quota.read({ mode: 'refresh' });
  await staleConfigStarted.promise;
  const newerReq = quota.read({ mode: 'refresh' });
  await newerBStarted.promise;

  newerBGate.resolve();
  assert.equal((await newerReq).kind, 'available');
  assert.deepEqual(quota.scope(), scopeB);

  staleConfigGate.resolve();
  assert.deepEqual(await staleReq, { kind: 'unavailable', reason: 'scope-unverified' });
  assert.deepEqual(quota.scope(), scopeB);
  assert.equal((await quota.read({ mode: 'cached' })).kind, 'available');
  quota.close();
});

test('R3-3: structured rpcCode 429 in PierError details wins over timeout wording', () => {
  assert.deepEqual(
    classifyQuotaFailure(
      new PierError('codex_rpc', 'upstream timeout on rate limit', 502, undefined, {
        rpcCode: 429,
      }),
      'account',
      false,
    ),
    { kind: 'failed', code: 'rate-limited' },
  );
});

import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError, type SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import type { FullThread } from '../src/protocol.ts';
import type { ReplySettingsWithServiceTier } from '../src/service-tier.ts';

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

interface SimServerOptions {
  home: string;
  threadId?: string;
  turnCount?: number;
  activeTurnId?: string;
  historyMode?: 'paginated' | 'legacy' | undefined;
  activeFlags?: string[];
  rolloutPath?: string;
  modelProvider?: string;
  experimentalApi?: boolean;
  onSteer?: (params: Record<string, unknown>, server: SimServer) => Promise<unknown> | unknown;
}

interface SimServer {
  rpc: CodexRpc;
  calls: RpcCall[];
  steers: Record<string, unknown>[];
  queues: Record<string, unknown>[];
  loaded: string[];
  state: {
    statusType: 'active' | 'idle' | 'notLoaded' | 'systemError';
    activeFlags: string[];
    activeTurnId: string;
    turns: FullThread['turns'];
  };
  emit(frame: unknown): void;
  resetCalls(): void;
}

function createSimServer(opts: SimServerOptions): SimServer {
  const threadId = opts.threadId ?? 'thread-1';
  const activeTurnId = opts.activeTurnId ?? 'T1';
  const turnCount = opts.turnCount ?? 1;
  const turns: FullThread['turns'] = [];
  for (let i = 1; i < turnCount; i += 1) {
    turns.push({
      id: `hist-${i}`,
      status: 'completed',
      items: [],
      itemsView: 'notLoaded',
    });
  }
  turns.push({
    id: activeTurnId,
    status: 'inProgress',
    items: [],
    itemsView: 'notLoaded',
  });

  const observers = new Set<(frame: unknown) => void>();
  const calls: RpcCall[] = [];
  const steers: Record<string, unknown>[] = [];
  const queues: Record<string, unknown>[] = [];
  const loaded = [threadId];
  const state: SimServer['state'] = {
    statusType: 'active',
    activeFlags: [...(opts.activeFlags ?? [])],
    activeTurnId,
    turns,
  };

  const server: SimServer = {
    calls,
    steers,
    queues,
    loaded,
    state,
    emit(frame: unknown) {
      for (const listener of observers) listener(frame);
    },
    resetCalls() {
      calls.length = 0;
    },
    rpc: {
      experimentalApi: opts.experimentalApi ?? true,
      observe(listener) {
        observers.add(listener);
        return () => observers.delete(listener);
      },
      async respond() {
        /* Handled by server-request simulation if needed. */
      },
      async request(method, rawParams = {}) {
        const params = rawParams as Record<string, unknown>;
        calls.push({ method, params });
        if (method === 'config/read') {
          return { config: { model_provider: opts.modelProvider ?? 'openai' } };
        }
        if (method === 'thread/loaded/list') {
          return { data: [...loaded], nextCursor: null };
        }
        if (method === 'thread/read') {
          const includeTurns = params.includeTurns === true;
          const base = {
            id: threadId,
            cwd: opts.home,
            ...(opts.rolloutPath && { path: opts.rolloutPath }),
            preview: 'sim',
            updatedAt: 1700000000,
            status: {
              type: state.statusType,
              ...(state.activeFlags.length > 0 && { activeFlags: [...state.activeFlags] }),
            },
            ...(opts.historyMode !== undefined && { historyMode: opts.historyMode }),
            ...(opts.modelProvider && { modelProvider: opts.modelProvider }),
            model: 'gpt-5.4',
            reasoningEffort: 'high',
          };
          return {
            thread: includeTurns ? { ...base, turns: state.turns } : base,
          };
        }
        if (method === 'thread/turns/list') {
          const limit = typeof params.limit === 'number' ? params.limit : 100;
          const desc = params.sortDirection === 'desc';
          const list = desc ? [...state.turns].reverse() : [...state.turns];
          const slice = list.slice(0, limit).map((t) => ({
            ...t,
            items: params.itemsView === 'full' ? t.items : [],
            itemsView: params.itemsView === 'full' ? 'full' : 'notLoaded',
          }));
          return {
            data: slice,
            nextCursor: list.length > limit ? 'next-page' : null,
          };
        }
        if (method === 'thread/items/list') {
          throw new Error('Unexpected thread/items/list during steer control path');
        }
        if (method === 'thread/queue/list') {
          return { data: [], nextCursor: null };
        }
        if (method === 'thread/queue/add') {
          queues.push(params);
          return {
            queuedSubmission: {
              id: `q-${queues.length}`,
              clientUserMessageId: String(params.clientUserMessageId ?? ''),
              input: params.input,
            },
          };
        }
        if (method === 'turn/steer') {
          steers.push(params);
          if (opts.onSteer) return opts.onSteer(params, server);
          if (params.expectedTurnId !== state.activeTurnId) {
            throw new PierError('turn_changed', 'expectedTurnId mismatch', 409);
          }
          return { turnId: state.activeTurnId };
        }
        throw new Error(`Unexpected RPC method: ${method}`);
      },
    },
  };

  return server;
}

test('C01 & C02: modern paginated steer sends exact expectedTurnId + clientUserMessageId with 0 full-history and 0 item reads across 1/1000/10000 turns', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c01-c02-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  for (const turnCount of [1, 1_000, 10_000]) {
    const sim = createSimServer({ home, turnCount, historyMode: 'paginated', activeTurnId: 'T1' });
    const adapter = createCodexAdapter({
      home,
      rpc: sim.rpc,
      resolveRoute: () => ({ mode: 'available' }),
    });
    t.after(() => adapter.close?.());

    // Cold explicit steer (populates confirmed active turn fact)
    const first = await adapter.send('thread-1', 'first steer', [], undefined, {
      requestId: `req-cold-${turnCount}`,
      delivery: { mode: 'steer', turnId: 'T1' },
    });
    assert.deepEqual(first, {
      nativeId: 'thread-1',
      turnId: 'T1',
      clientMessageId: `req-cold-${turnCount}`,
    });
    assert.equal(
      sim.calls.filter((c) => c.method === 'thread/read' && c.params.includeTurns === true).length,
      0,
    );
    assert.equal(sim.calls.filter((c) => c.method === 'thread/items/list').length, 0);
    const turnsListCalls = sim.calls.filter((c) => c.method === 'thread/turns/list');
    assert.equal(turnsListCalls.length, 1);
    assert.equal(turnsListCalls[0].params.limit, 1);
    assert.equal(turnsListCalls[0].params.itemsView, 'notLoaded');

    // Hot explicit steer (reuses confirmed active turn fact on same RPC -> exactly 1 turn/steer RPC)
    sim.resetCalls();
    const second = await adapter.send('thread-1', 'hot steer', [], undefined, {
      requestId: `req-hot-${turnCount}`,
      delivery: { mode: 'steer', turnId: 'T1' },
    });
    assert.deepEqual(second, {
      nativeId: 'thread-1',
      turnId: 'T1',
      clientMessageId: `req-hot-${turnCount}`,
    });
    assert.deepEqual(
      sim.calls.map((c) => c.method),
      ['turn/steer'],
    );
    assert.equal(sim.steers.at(-1)?.expectedTurnId, 'T1');
    assert.equal(sim.steers.at(-1)?.clientUserMessageId, `req-hot-${turnCount}`);
  }
});

test('C03: explicit steer without settings skips rollout permission reads, thread/resume, and turn/start', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c03-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  // Point rollout path to a directory so any attempt to readFile(rolloutPath) fails loudly with EISDIR.
  const poisonedRolloutDir = join(home, 'sessions', '2026', '12', '30');
  await mkdir(poisonedRolloutDir, { recursive: true });

  const sim = createSimServer({
    home,
    historyMode: 'paginated',
    activeTurnId: 'T1',
    rolloutPath: poisonedRolloutDir,
  });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  const receipt = await adapter.send('thread-1', 'no-settings steer', [], undefined, {
    requestId: 'req-c03',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.equal(receipt.turnId, 'T1');
  assert.equal(
    sim.calls.some((c) => c.method === 'thread/resume' || c.method === 'turn/start'),
    false,
  );
});

test('C04: legacy protocol without historyMode uses legal read on cold start with diagnostics and 0 full reads once active fact is confirmed', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c04-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const diagEvents: Array<Record<string, unknown>> = [];
  const onDiag = (msg: unknown) => {
    if (msg && typeof msg === 'object') diagEvents.push(msg as Record<string, unknown>);
  };
  channel('ai-pier.codex.observation').subscribe(onDiag);
  t.after(() => channel('ai-pier.codex.observation').unsubscribe(onDiag));

  const sim = createSimServer({
    home,
    turnCount: 5,
    historyMode: undefined,
    activeTurnId: 'T1',
  });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  // Cold start without active fact: legal includeTurns:true check + observation diagnostic
  await adapter.send('thread-1', 'legacy cold steer', [], undefined, {
    requestId: 'req-c04-1',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.equal(
    sim.calls.filter((c) => c.method === 'thread/read' && c.params.includeTurns === true).length,
    1,
  );
  const legacyDiag = diagEvents.find((e) => e.stage === 'steer-control-legacy-read');
  assert.ok(legacyDiag, 'expected steer-control-legacy-read diagnostic');
  assert.equal(legacyDiag.turnCount, 5);

  // Subsequent steer on same confirmed active turn: 0 full-history reads
  sim.resetCalls();
  await adapter.send('thread-1', 'legacy hot steer', [], undefined, {
    requestId: 'req-c04-2',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.deepEqual(
    sim.calls.map((c) => c.method),
    ['turn/steer'],
  );
});

test('C05: turn switch from T1 to T2 invalidates cached fact and rejects steer to T1 without touching T2', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c05-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const sim = createSimServer({ home, historyMode: 'paginated', activeTurnId: 'T1' });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  await adapter.send('thread-1', 'warm T1', [], undefined, {
    requestId: 'req-c05-1',
    delivery: { mode: 'steer', turnId: 'T1' },
  });

  // Native completes T1 and starts T2
  sim.state.activeTurnId = 'T2';
  sim.state.turns = [
    { id: 'T1', status: 'completed', items: [], itemsView: 'notLoaded' },
    { id: 'T2', status: 'inProgress', items: [], itemsView: 'notLoaded' },
  ];
  sim.emit({
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'T1', status: 'completed' } },
  });
  sim.emit({
    method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'T2', status: 'inProgress' } },
  });

  sim.steers.length = 0;
  await assert.rejects(
    adapter.send('thread-1', 'stale T1 steer', [], undefined, {
      requestId: 'req-c05-2',
      delivery: { mode: 'steer', turnId: 'T1' },
    }),
    { code: 'turn_changed', status: 409 },
  );
  assert.equal(sim.steers.length, 0, 'T2 must not receive stale T1 steer');
});

test('C06 & C07: waitingOnApproval strictly blocks steer while waitingOnUserInput keeps explicit steer allowed', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c06-c07-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const sim = createSimServer({
    home,
    historyMode: 'paginated',
    activeTurnId: 'T1',
    activeFlags: ['waitingOnUserInput'],
  });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  // C07: waitingOnUserInput allows explicit steer
  const ok = await adapter.send('thread-1', 'independent steer during input wait', [], undefined, {
    requestId: 'req-c07',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.equal(ok.turnId, 'T1');

  // C06: approval arrives mid-turn -> invalidates cached fact and strictly rejects steer
  sim.state.activeFlags = ['waitingOnApproval'];
  sim.emit({
    method: 'thread/status/changed',
    params: {
      threadId: 'thread-1',
      status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    },
  });
  sim.resetCalls();
  sim.steers.length = 0;
  await assert.rejects(
    adapter.send('thread-1', 'blocked during approval', [], undefined, {
      requestId: 'req-c06',
      delivery: { mode: 'steer', turnId: 'T1' },
    }),
    { code: 'turn_changed', status: 409 },
  );
  assert.equal(sim.steers.length, 0);
  assert.equal(
    sim.calls.some((c) => c.method === 'turn/start'),
    false,
  );
});

test('C08: proxy thread without active proxy owner never falls back to native RPC for explicit steer', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c08-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const nativeSim = createSimServer({ home, historyMode: 'paginated', activeTurnId: 'T1' });
  const providers: SessionProviderResolver = {
    assigned: (id) => (id === 'thread-proxy' ? 'proxy-retired' : undefined),
    list: () => [],
    resolve: async () => {
      throw new Error('should not resolve');
    },
    remember: async () => {},
  };

  const adapter = createCodexAdapter({
    home,
    rpc: nativeSim.rpc,
    providers,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  await assert.rejects(
    adapter.send('thread-proxy', 'must not leak to native', [], undefined, {
      requestId: 'req-c08',
      delivery: { mode: 'steer', turnId: 'T1' },
    }),
    { code: 'turn_changed', status: 409 },
  );
  assert.equal(
    nativeSim.calls.length,
    0,
    'native RPC must receive zero calls for unowned proxy thread',
  );
});

test('C09: fresh adapter without prior list/read locates active turn directly or returns explicit 409 when idle', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c09-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const sim = createSimServer({ home, historyMode: 'paginated', activeTurnId: 'T1' });
  const freshAdapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => freshAdapter.close?.());

  // Direct steer without prior list() or read()
  const res = await freshAdapter.send('thread-1', 'cold direct steer', [], undefined, {
    requestId: 'req-c09-1',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.equal(res.turnId, 'T1');

  // Fresh adapter on idle thread returns explicit 409 turn_changed
  sim.state.statusType = 'idle';
  const idleAdapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => idleAdapter.close?.());
  await assert.rejects(
    idleAdapter.send('thread-1', 'idle steer', [], undefined, {
      requestId: 'req-c09-2',
      delivery: { mode: 'steer', turnId: 'T1' },
    }),
    { code: 'turn_changed', status: 409 },
  );
});

test('C10: disconnect after turn/steer received never auto-retries and invalidates cached active turn fact', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c10-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  let dropNext = false;
  const sim = createSimServer({
    home,
    historyMode: 'paginated',
    activeTurnId: 'T1',
    async onSteer(_params, srv) {
      if (dropNext) {
        srv.emit(null);
        throw new PierError('codex_disconnected', 'connection dropped after steer', 503);
      }
      return { turnId: 'T1' };
    },
  });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  // Warm cache
  await adapter.send('thread-1', 'warm', [], undefined, {
    requestId: 'req-c10-1',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  sim.steers.length = 0;

  // Drop connection on steer
  dropNext = true;
  await assert.rejects(
    adapter.send('thread-1', 'dropped steer', [], undefined, {
      requestId: 'req-c10-2',
      delivery: { mode: 'steer', turnId: 'T1' },
    }),
    { code: 'codex_disconnected', status: 503 },
  );
  assert.equal(sim.steers.length, 1, 'must never auto-retry turn/steer');

  // Next steer must re-verify (not hit stale hot path)
  dropNext = false;
  sim.resetCalls();
  await adapter.send('thread-1', 'after reconnect', [], undefined, {
    requestId: 'req-c10-3',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  assert.ok(
    sim.calls.some((c) => c.method === 'thread/read'),
    'cached fact must be invalidated after disconnect/error',
  );
});

test('C11 & C12: steer with settings change rejects with 409 and explicit queue is never intercepted by steer fast path', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-c11-c12-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const rolloutPath = join(home, 'rollout-1.jsonl');
  await writeFile(
    rolloutPath,
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1', cwd: home } }) + '\n',
  );

  const sim = createSimServer({
    home,
    historyMode: 'paginated',
    activeTurnId: 'T1',
    rolloutPath,
  });
  const adapter = createCodexAdapter({
    home,
    rpc: sim.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  // Warm active turn cache first
  await adapter.send('thread-1', 'warm', [], undefined, {
    requestId: 'req-c11-0',
    delivery: { mode: 'steer', turnId: 'T1' },
  });
  sim.steers.length = 0;

  // C11: steer carrying model / effort / serviceTier rejects with 409 and 0 RPCs
  for (const badSettings of [
    { model: 'gpt-5.4' },
    { effort: 'high' },
    { serviceTier: 'ultrafast' } as ReplySettingsWithServiceTier,
  ]) {
    await assert.rejects(
      adapter.send('thread-1', 'change settings', [], badSettings, {
        requestId: 'req-c11-bad',
        delivery: { mode: 'steer', turnId: 'T1' },
      }),
      { code: 'reply_settings_unavailable', status: 409 },
    );
  }
  assert.equal(sim.steers.length, 0);

  // C12: explicit queue uses thread/queue/add, never turn/steer
  const queued = await adapter.send('thread-1', 'queue this', [], undefined, {
    requestId: 'req-c12',
    delivery: { mode: 'queue', turnId: 'T1' },
  });
  assert.equal(queued.queuedId, 'q-1');
  assert.equal(sim.queues.length, 1);
  assert.equal(sim.steers.length, 0);
});

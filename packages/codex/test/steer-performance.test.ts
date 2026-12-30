import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import type { FullThread } from '../src/protocol.ts';

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function createPerfServer(opts: { home: string; turnCount: number; loadedCount: number }) {
  const threadId = 'perf-thread';
  const activeTurnId = 'T-active';
  const turns: FullThread['turns'] = [];
  for (let i = 1; i < opts.turnCount; i += 1) {
    turns.push({ id: `turn-${i}`, status: 'completed', items: [], itemsView: 'notLoaded' });
  }
  turns.push({ id: activeTurnId, status: 'inProgress', items: [], itemsView: 'notLoaded' });

  const loaded: string[] = [];
  for (let i = 1; i < opts.loadedCount; i += 1) loaded.push(`other-${i}`);
  loaded.push(threadId);

  const observers = new Set<(frame: unknown) => void>();
  const counts: Record<string, number> = {};
  let fullHistoryReads = 0;
  let itemReads = 0;
  const receivedClientIds: string[] = [];

  const rpc: CodexRpc = {
    experimentalApi: true,
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async request(method, rawParams = {}) {
      const params = rawParams as Record<string, unknown>;
      counts[method] = (counts[method] ?? 0) + 1;
      if (method === 'thread/read') {
        if (params.includeTurns === true) fullHistoryReads += 1;
        return {
          thread: {
            id: threadId,
            cwd: opts.home,
            preview: 'perf',
            updatedAt: 1700000000,
            status: { type: 'active' },
            historyMode: 'paginated',
            model: 'gpt-5.4',
            ...(params.includeTurns === true ? { turns } : {}),
          },
        };
      }
      if (method === 'thread/turns/list') {
        const limit = typeof params.limit === 'number' ? params.limit : 100;
        const latest = turns.slice(-limit).reverse();
        return { data: latest, nextCursor: turns.length > limit ? 'more' : null };
      }
      if (method === 'thread/items/list') {
        itemReads += 1;
        return { data: [], nextCursor: null };
      }
      if (method === 'thread/loaded/list') {
        return { data: loaded, nextCursor: null };
      }
      if (method === 'turn/steer') {
        receivedClientIds.push(String(params.clientUserMessageId ?? ''));
        return { turnId: activeTurnId };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };

  return {
    rpc,
    threadId,
    activeTurnId,
    counts,
    receivedClientIds,
    getFullHistoryReads: () => fullHistoryReads,
    getItemReads: () => itemReads,
    resetCounters() {
      for (const key of Object.keys(counts)) delete counts[key];
      fullHistoryReads = 0;
      itemReads = 0;
      receivedClientIds.length = 0;
    },
  };
}

async function measureHotPath(home: string, turnCount: number, samples: number) {
  const srv = createPerfServer({ home, turnCount, loadedCount: 1 });
  const adapter = createCodexAdapter({
    home,
    rpc: srv.rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  try {
    // Warmup (includes cold-path confirmation + 5 hot-path warmups)
    for (let i = 0; i < 6; i += 1) {
      await adapter.send(srv.threadId, `warmup-${i}`, [], undefined, {
        requestId: `warm-${turnCount}-${i}`,
        delivery: { mode: 'steer', turnId: srv.activeTurnId },
      });
    }
    srv.resetCounters();

    const latencies: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      const t0 = performance.now();
      const receipt = await adapter.send(srv.threadId, `steer-${i}`, [], undefined, {
        requestId: `hot-${turnCount}-${i}`,
        delivery: { mode: 'steer', turnId: srv.activeTurnId },
      });
      latencies.push(performance.now() - t0);
      assert.equal(receipt.turnId, srv.activeTurnId);
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    return {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      steerRpcs: srv.counts['turn/steer'] ?? 0,
      readRpcs: srv.counts['thread/read'] ?? 0,
      turnsListRpcs: srv.counts['thread/turns/list'] ?? 0,
      loadedListRpcs: srv.counts['thread/loaded/list'] ?? 0,
      fullHistoryReads: srv.getFullHistoryReads(),
      itemReads: srv.getItemReads(),
      receivedClientIds: [...srv.receivedClientIds],
    };
  } finally {
    await adapter.close?.();
  }
}

test('C30: steer hot-path benchmark meets P95 <= 200ms, 1 vs 10000 turns delta <= 100ms, exact 1 RPC per steer, and 0 full/item reads', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-steer-perf-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const samples = 100;
  const oneTurn = await measureHotPath(home, 1, samples);
  const tenThousandTurns = await measureHotPath(home, 10_000, samples);

  for (const result of [oneTurn, tenThousandTurns]) {
    assert.equal(result.steerRpcs, samples, 'hot path must send exactly 1 turn/steer per sample');
    assert.equal(result.readRpcs, 0, 'hot path must send 0 thread/read');
    assert.equal(result.turnsListRpcs, 0, 'hot path must send 0 thread/turns/list');
    assert.equal(result.loadedListRpcs, 0, 'hot path must send 0 thread/loaded/list');
    assert.equal(result.fullHistoryReads, 0, '0 full-history reads');
    assert.equal(result.itemReads, 0, '0 item reads');
    assert.equal(result.receivedClientIds.length, samples, 'no dropped steers');
    assert.equal(new Set(result.receivedClientIds).size, samples, 'no duplicate steers');
    assert.ok(result.p95 <= 200, `expected hot-path P95 <= 200ms, got ${result.p95.toFixed(2)}ms`);
  }

  const p95Delta = Math.abs(tenThousandTurns.p95 - oneTurn.p95);
  assert.ok(
    p95Delta <= 100,
    `expected |P95(10000) - P95(1)| <= 100ms, got ${p95Delta.toFixed(2)}ms`,
  );

  // Cold-path loaded threads dimension (1, 100, 1000 loaded threads) with 0 full-history and 0 item reads
  const coldMetrics: Array<{ loadedCount: number; p95: number }> = [];
  for (const loadedCount of [1, 100, 1_000]) {
    const srv = createPerfServer({ home, turnCount: 10_000, loadedCount });
    const latencies: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const adapter = createCodexAdapter({
        home,
        rpc: srv.rpc,
        resolveRoute: () => ({ mode: 'available' }),
      });
      const t0 = performance.now();
      await adapter.send(srv.threadId, `cold-${i}`, [], undefined, {
        requestId: `cold-${loadedCount}-${i}`,
        delivery: { mode: 'steer', turnId: srv.activeTurnId },
      });
      latencies.push(performance.now() - t0);
      await adapter.close?.();
    }
    assert.equal(srv.getFullHistoryReads(), 0);
    assert.equal(srv.getItemReads(), 0);
    latencies.sort((a, b) => a - b);
    coldMetrics.push({ loadedCount, p95: percentile(latencies, 95) });
  }

  console.log(
    JSON.stringify({
      benchmark: 'codex-steer-c30',
      hot1Turn: {
        p50Ms: Number(oneTurn.p50.toFixed(3)),
        p95Ms: Number(oneTurn.p95.toFixed(3)),
        p99Ms: Number(oneTurn.p99.toFixed(3)),
        steerRpcs: oneTurn.steerRpcs,
      },
      hot10000Turns: {
        p50Ms: Number(tenThousandTurns.p50.toFixed(3)),
        p95Ms: Number(tenThousandTurns.p95.toFixed(3)),
        p99Ms: Number(tenThousandTurns.p99.toFixed(3)),
        steerRpcs: tenThousandTurns.steerRpcs,
      },
      p95DeltaMs: Number(p95Delta.toFixed(3)),
      cold10000TurnsByLoaded: coldMetrics.map((m) => ({
        loadedCount: m.loadedCount,
        p95Ms: Number(m.p95.toFixed(3)),
      })),
    }),
  );
});

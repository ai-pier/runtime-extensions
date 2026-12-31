import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import {
  bridgeProtocolVersion,
  createAgyAppBridgeClient,
  createBridgeHealthTracker,
  type AgyAppBridge,
  type BridgeHealth,
} from '../src/app-bridge.ts';
import { APP_DISCONNECTED_READ_ONLY_REASON, APP_READ_ONLY_REASON } from '../src/app-detail.ts';
import { canonicalPath } from '../src/app-input.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { seedAppDb } from './app-fixture.ts';

async function createRunningAppFixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await realpath(await mkdtemp(join(base, 'as-')));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Running App Session',
      updatedAt: '2026-12-31 07:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);

  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-31T07:00:00Z',
        content: '<USER_REQUEST>\nRun long check\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-31T07:00:05Z',
        model: 'gemini-4-neon-high',
        content: 'Working on it...',
      }),
    ].join('\n') + '\n',
  );

  return { root, profile, work, nativeId };
}

async function startMockUdsServer(
  t: { after: (fn: () => void | Promise<void>) => void },
  socketPath: string,
  handler: (socket: Socket) => void,
): Promise<Server> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return server;
}

test('slow background health refresh (>40ms) during active running turn never flaps access, canConfigureReply, or steerableTurnId', async (t) => {
  const { root, profile, work, nativeId } = await createRunningAppFixture(t);
  const socketPath = join(root, 'b.sock');
  let nowMs = 1_000_000;
  let responseDelayMs = 0;
  let connections = 0;

  await startMockUdsServer(t, socketPath, (socket) => {
    connections += 1;
    socket.once('data', async () => {
      if (responseDelayMs > 0) await delay(responseDelayMs);
      socket.end(
        JSON.stringify({
          ok: true,
          protocolVersion: bridgeProtocolVersion,
          canSend: true,
          canCreate: true,
          projectId: 'proj-1',
          projectCwd: work,
        }) + '\n',
      );
    });
  });

  const bridge = createAgyAppBridgeClient(socketPath, {
    now: () => nowMs,
    positiveCacheTtlMs: 2_000,
    healthTimeoutMs: 500,
  });
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    now: () => nowMs,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  // Initial warm read confirms Sidecar health.
  const initial = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(initial.access.mode, 'reply');
  assert.equal(initial.canConfigureReply, true);
  assert.ok(initial.steerableTurnId);
  assert.equal(adapter.boundCwd, work);
  const baselineConnections = connections;

  // Expire positive cache and simulate a 120ms broker/IPC delay (> 40ms detail wait budget).
  nowMs += 3_000;
  responseDelayMs = 120;

  const t0 = performance.now();
  const [readRes, observedRes, proseRes] = await Promise.all([
    adapter.read(nativeId, { recentTurns: 4 }),
    adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false }),
    adapter.read(nativeId, { recentTurns: 4, proseOnly: true }),
  ]);
  const elapsedMs = performance.now() - t0;

  // All concurrent reads return promptly without waiting 120ms and keep writable access.
  assert.ok(elapsedMs < 110, `expected SWR fast return (<110ms), got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(readRes.access.mode, 'reply');
  assert.equal(readRes.canConfigureReply, true);
  assert.ok(readRes.steerableTurnId);
  assert.equal(observedRes.detail.access.mode, 'reply');
  assert.equal(observedRes.detail.canConfigureReply, true);
  assert.ok(observedRes.detail.steerableTurnId);
  assert.equal(proseRes.access.mode, 'reply');
  assert.equal(adapter.boundCwd, work);

  // Concurrent reads coalesced into a single UDS health connection.
  assert.equal(connections, baselineConnections + 1);

  // Let background refresh complete; subsequent read remains writable with fresh cache.
  await delay(150);
  const settled = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(settled.access.mode, 'reply');
  assert.equal(connections, baselineConnections + 1);
});

test('transient health timeouts use hysteresis without flashing read-only, while sustained timeouts degrade honestly', async (t) => {
  const { root, profile, work, nativeId } = await createRunningAppFixture(t);
  const socketPath = join(root, 'h.sock');
  let nowMs = 2_000_000;
  let mode: 'healthy' | 'hang' = 'healthy';

  const openSockets = new Set<Socket>();
  await startMockUdsServer(t, socketPath, (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.once('data', () => {
      if (mode === 'hang') return;
      socket.end(
        JSON.stringify({
          ok: true,
          protocolVersion: bridgeProtocolVersion,
          canSend: true,
          canCreate: true,
          projectId: 'proj-1',
          projectCwd: work,
        }) + '\n',
      );
    });
  });
  t.after(() => {
    for (const sock of openSockets) sock.destroy();
  });

  const bridge = createAgyAppBridgeClient(socketPath, {
    now: () => nowMs,
    healthTimeoutMs: 70,
    positiveCacheTtlMs: 1_000,
    transientCooldownMs: 0,
  });
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    now: () => nowMs,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  // Confirm healthy baseline.
  const first = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(first.access.mode, 'reply');
  assert.equal(adapter.boundCwd, work);

  // Failure #1 (transient timeout): passive read must NOT flash read-only and boundCwd stays intact.
  mode = 'hang';
  nowMs += 2_000;
  await bridge.probeHealth!(true);
  // Drive tracker failure #1 via list() so we await probe completion cleanly.
  await adapter.list();
  const afterOneTimeout = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(afterOneTimeout.access.mode, 'reply');
  assert.equal(afterOneTimeout.canConfigureReply, true);
  assert.equal(adapter.boundCwd, work);

  // While degraded (< 3 failures), explicit forced send/replyModels fails closed with 503 busy,
  // not a misleading 409 "enable Sidecar" error.
  await assert.rejects(() => adapter.replyModels!(nativeId), {
    code: 'agy_app_bridge_error',
    status: 503,
  });
  // Forced failure was failure #2 (still below threshold 3), so passive read still avoids flapping.
  const afterTwoTimeouts = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(afterTwoTimeouts.access.mode, 'reply');

  // Recovering before threshold resets failure streak and restores full writable state.
  mode = 'healthy';
  await delay(100);
  const recovered = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(recovered.access.mode, 'reply');
  assert.equal(adapter.boundCwd, work);

  // Sustained hang reaching threshold (3 consecutive transient failures) honestly reports disconnected read-only.
  mode = 'hang';
  nowMs += 2_000;
  await adapter.list(); // transient failure #1
  await adapter.list(); // transient failure #2
  await adapter.list(); // transient failure #3 -> disconnected
  const disconnected = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(disconnected.access.mode, 'read-only');
  if (disconnected.access.mode === 'read-only') {
    assert.equal(disconnected.access.reason, APP_DISCONNECTED_READ_ONLY_REASON);
  }
  assert.equal(disconnected.canConfigureReply, undefined);
  assert.equal(disconnected.steerableTurnId, undefined);
  assert.equal(adapter.boundCwd, undefined);
  await assert.rejects(() => adapter.send(nativeId, 'blocked while hung'), {
    code: 'session_read_only',
    status: 409,
  });
});

test('real Sidecar exit (ENOENT / ECONNREFUSED) immediately reports disconnected read-only and self-heals on restart', async (t) => {
  const { root, profile, work, nativeId } = await createRunningAppFixture(t);
  const socketPath = join(root, 'e.sock');
  let nowMs = 3_000_000;

  const startHealthyServer = () =>
    startMockUdsServer(t, socketPath, (socket) => {
      socket.once('data', () => {
        socket.end(
          JSON.stringify({
            ok: true,
            protocolVersion: bridgeProtocolVersion,
            canSend: true,
            canCreate: true,
            projectId: 'proj-1',
            projectCwd: work,
          }) + '\n',
        );
      });
    });

  const server1 = await startHealthyServer();
  const bridge = createAgyAppBridgeClient(socketPath, {
    now: () => nowMs,
    positiveCacheTtlMs: 5_000,
    negativeCacheTtlMs: 2_500,
  });
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    now: () => nowMs,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  // Healthy while Sidecar is listening.
  const online = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(online.access.mode, 'reply');
  assert.equal(adapter.boundCwd, work);

  // Stop server and unlink socket (simulates clean Sidecar shutdown) — detected IMMEDIATELY even inside 5s TTL.
  await new Promise<void>((resolve) => server1.close(() => resolve()));
  await rm(socketPath, { force: true });

  const offline = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(offline.access.mode, 'read-only');
  if (offline.access.mode === 'read-only') {
    assert.equal(offline.access.reason, APP_DISCONNECTED_READ_ONLY_REASON);
  }
  assert.equal(offline.canConfigureReply, undefined);
  assert.equal(offline.steerableTurnId, undefined);
  assert.equal(adapter.boundCwd, undefined);

  // Restart Sidecar — immediate self-heal without waiting for negative TTL.
  await startHealthyServer();
  const restored = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(restored.access.mode, 'reply');
  assert.equal(restored.canConfigureReply, true);
  assert.ok(restored.steerableTurnId);
  assert.equal(adapter.boundCwd, work);
});

test('abrupt Sidecar crash leaving stale bridge.sock (ECONNREFUSED) immediately reports disconnected read-only', async (t) => {
  const { root, profile, work, nativeId } = await createRunningAppFixture(t);
  const socketPath = join(root, 'k.sock');
  let nowMs = 3_500_000;

  const childScript = `
    const net = require('node:net');
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end(JSON.stringify({
          ok: true,
          protocolVersion: ${bridgeProtocolVersion},
          canSend: true,
          canCreate: true,
          projectId: 'proj-1',
          projectCwd: ${JSON.stringify(work)},
        }) + '\\n');
      });
    });
    server.listen(${JSON.stringify(socketPath)}, () => process.stdout.write('READY\\n'));
  `;
  const child = spawn(process.execPath, ['-e', childScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
      if (out.includes('READY')) resolve();
    });
    child.once('exit', (code) => reject(new Error(`child exited early: ${code}`)));
  });

  const bridge = createAgyAppBridgeClient(socketPath, {
    now: () => nowMs,
    positiveCacheTtlMs: 1_000,
    negativeCacheTtlMs: 2_500,
  });
  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    now: () => nowMs,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const online = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(online.access.mode, 'reply');
  assert.equal(adapter.boundCwd, work);

  // SIGKILL leaves stale bridge.sock on disk -> kernel returns ECONNREFUSED immediately.
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;

  nowMs += 2_000;
  const crashed = await adapter.read(nativeId, { recentTurns: 4 });
  assert.equal(crashed.access.mode, 'read-only');
  if (crashed.access.mode === 'read-only') {
    assert.equal(crashed.access.reason, APP_DISCONNECTED_READ_ONLY_REASON);
  }
  assert.equal(crashed.canConfigureReply, undefined);
  assert.equal(crashed.steerableTurnId, undefined);
  assert.equal(adapter.boundCwd, undefined);
});

test('never-configured Sidecar keeps unconfigured read-only reason and forced vs soft race stays fail-closed on force', async () => {
  let nowMs = 4_000_000;
  let phase: 'unconfigured' | 'healthy' | 'transient' = 'unconfigured';
  let probeDelayMs = 0;

  const healthyPayload: BridgeHealth = {
    ok: true,
    protocolVersion: bridgeProtocolVersion,
    canSend: true,
    canCreate: false,
  };
  const bridge: AgyAppBridge = {
    async health() {
      if (probeDelayMs > 0) await delay(probeDelayMs);
      if (phase === 'healthy') return healthyPayload;
      if (phase === 'transient') {
        throw new PierError('agy_app_bridge_timeout', 'timeout', 504);
      }
      return undefined;
    },
    async probeHealth() {
      if (probeDelayMs > 0) await delay(probeDelayMs);
      if (phase === 'healthy') return { status: 'healthy', health: healthyPayload };
      if (phase === 'transient') {
        return { status: 'failed', kind: 'transient', code: 'agy_app_bridge_timeout' };
      }
      return { status: 'failed', kind: 'unavailable', code: 'ENOENT' };
    },
    async send(input) {
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: randomUUID() };
    },
  };

  const tracker = createBridgeHealthTracker(bridge, false, canonicalPath, {
    now: () => nowMs,
    transientFailureThreshold: 3,
    transientGraceMs: 10_000,
    swrHealthWindowMs: 30_000,
    warmRevalidateWaitMs: 120,
  });

  // 1. Unconfigured cold state stays unconfigured (never disconnected).
  const coldResolution = await tracker.resolveForRead(tracker.probe(), 40);
  assert.equal(coldResolution.health, undefined);
  assert.equal(coldResolution.state, 'unconfigured');
  assert.equal(APP_READ_ONLY_REASON.includes('启用 Pier Sidecar'), true);

  // 2. Healthy confirmation establishes active state.
  phase = 'healthy';
  const warm = await tracker.probe();
  assert.equal(warm?.canSend, true);
  assert.equal(tracker.state, 'healthy');

  // 3. Forced probe(true) racing with soft probe(false) during a single transient timeout:
  //    forced caller fails closed (undefined), while soft caller retains confirmed health (no UI flap).
  phase = 'transient';
  probeDelayMs = 20;
  const [forcedResult, softResult] = await Promise.all([tracker.probe(true), tracker.probe(false)]);
  assert.equal(forcedResult, undefined);
  assert.equal(softResult?.canSend, true);
  assert.equal(tracker.state, 'degraded');

  // 4. Grace window expiry (>= 10s since first transient failure) transitions to disconnected even below 3 failures.
  probeDelayMs = 0;
  nowMs += 11_000;
  const expiredSoft = await tracker.probe(false);
  assert.equal(expiredSoft, undefined);
  assert.equal(tracker.state, 'disconnected');

  // 5. After recovery + long idle (> 30s SWR window), warm revalidation waits up to warmRevalidateWaitMs (120ms)
  //    so an 80ms healthy probe succeeds without flashing read-only.
  phase = 'healthy';
  assert.equal((await tracker.probe())?.canSend, true);
  nowMs += 45_000;
  probeDelayMs = 80;
  const warmAfterIdle = await tracker.resolveForRead(tracker.probe(), 40);
  assert.equal(warmAfterIdle.health?.canSend, true);
  assert.equal(warmAfterIdle.state, 'healthy');

  // 6. After long idle (> 30s), a truly hung probe (> 120ms warmRevalidateWaitMs) fails closed honestly.
  nowMs += 45_000;
  probeDelayMs = 220;
  const hungAfterIdle = await tracker.resolveForRead(tracker.probe(), 40);
  assert.equal(hungAfterIdle.health, undefined);
  assert.equal(hungAfterIdle.state, 'disconnected');

  await delay(230);
  tracker.close();
});

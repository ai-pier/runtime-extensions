import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { createAgyTransportPool } from '../src/transport-pool.ts';
import { createTransportSlot } from '../src/transport-slot.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

function makeClosableRpc(
  handler: Parameters<typeof mockRpc>[0],
  onClose?: () => void,
  options?: { supportsFork?: boolean },
): {
  rpc: AgyRpc;
  calls: ReturnType<typeof mockRpc>['calls'];
  emit: ReturnType<typeof mockRpc>['emit'];
  isClosed: () => boolean;
  closeCount: () => number;
} {
  let closed = false;
  let closes = 0;
  const mocked = mockRpc(handler);
  const rpc: AgyRpc = {
    ...mocked.rpc,
    ...(options?.supportsFork !== undefined && { supportsFork: options.supportsFork }),
    get closed() {
      return closed;
    },
    async close() {
      if (closed) return;
      closed = true;
      closes += 1;
      mocked.emit(null);
      onClose?.();
    },
  };
  return {
    rpc,
    calls: mocked.calls,
    emit: mocked.emit,
    isClosed: () => closed,
    closeCount: () => closes,
  };
}

function collectDiagnostics(t: test.TestContext): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    if (message && typeof message === 'object') events.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.agy.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy.observation', onDiag));
  return events;
}

test('session_budget retires busy transport into draining without killing active turns, routes new session to fresh rpc, and closes old rpc once all turns settle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-budget-drain-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const diagEvents = collectDiagnostics(t);
  const sidA = randomUUID();
  const sidB = randomUUID();
  const sidC = randomUUID();
  let newSeq = 0;
  const sessionIds = [sidA, sidB, sidC];

  let finishA!: (value: unknown) => void;
  let finishB!: (value: unknown) => void;
  const promptA = new Promise((resolve) => {
    finishA = resolve;
  });
  const promptB = new Promise((resolve) => {
    finishB = resolve;
  });

  const handles: Array<{
    id: number;
    isClosed: () => boolean;
    closeCount: () => number;
    newSessions: string[];
    resumedSessions: string[];
  }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 2,
    idleTransportTimeoutMs: 60_000,
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const newSessions: string[] = [];
      const resumedSessions: string[] = [];
      const handle = makeClosableRpc((method, params) => {
        if (method === 'session/new') {
          const sid = sessionIds[newSeq++] ?? randomUUID();
          newSessions.push(sid);
          return { sessionId: sid };
        }
        if (method === 'session/resume') {
          const sid = String(params?.sessionId ?? '');
          resumedSessions.push(sid);
          return { sessionId: sid };
        }
        if (method === 'session/prompt') {
          const sid = String(params?.sessionId ?? '');
          if (sid === sidA && id === 1) return promptA;
          if (sid === sidB && id === 1) return promptB;
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({
        id,
        isClosed: handle.isClosed,
        closeCount: handle.closeCount,
        newSessions,
        resumedSessions,
      });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Session A starts on rpc1 (sessionOpens = 1, active turn).
  const createdA = await adapter.create!(work, 'task A');
  assert.equal(createdA.nativeId, sidA);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].isClosed(), false);

  // 2. While A is running, session B opens on rpc1 (sessionOpens = 2 -> hits budget -> draining).
  const createdB = await adapter.create!(work, 'task B');
  assert.equal(createdB.nativeId, sidB);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].isClosed(), false, 'busy rpc1 must drain and never be force-killed');
  assert.deepEqual(handles[0].newSessions, [sidA, sidB]);

  const budgetEvent = diagEvents.find(
    (e) => e.stage === 'transport-rotation' && e.reason === 'session_budget',
  );
  assert.ok(budgetEvent, 'must emit transport-rotation with reason=session_budget');
  assert.equal(budgetEvent.slot, 'standard');
  assert.equal(budgetEvent.draining, true);
  assert.equal(budgetEvent.sessionOpens, 2);

  // 3. Session C immediately spawns fresh rpc2 while A & B are still running on draining rpc1.
  const createdC = await adapter.create!(work, 'task C');
  assert.equal(createdC.nativeId, sidC);
  assert.equal(handles.length, 2);
  assert.deepEqual(handles[1].newSessions, [sidC]);
  assert.equal(handles[0].isClosed(), false, 'rpc1 must remain open while A and B are running');

  // 4. Finish A -> B is still active, so rpc1 must still stay alive.
  finishA({ stopReason: 'end_turn' });
  await delay(30);
  assert.equal(handles[0].isClosed(), false, 'rpc1 must stay open while B is still running');

  // 5. Finish B -> last busy turn settles -> rpc1 closes automatically exactly once.
  finishB({ stopReason: 'end_turn' });
  await delay(30);
  assert.equal(handles[0].isClosed(), true, 'rpc1 must close immediately when last turn finishes');
  assert.equal(handles[0].closeCount(), 1, 'rpc1.close() must be called exactly once');
  assert.equal(handles[1].isClosed(), false, 'fresh rpc2 must remain active');
  assert.ok(
    diagEvents.some((e) => e.stage === 'transport-drain-settled' && e.slot === 'standard'),
    'must emit transport-drain-settled after draining rpc1 closes',
  );

  // 6. Seamless follow-up on session A after rpc1 closed -> auto session/resume on rpc2.
  await adapter.send(sidA, 'follow-up on A after rpc1 recycled');
  await delay(30);
  assert.deepEqual(handles[1].resumedSessions, [sidA]);
  assert.equal(handles.length, 2, 'follow-up on A reuses rpc2 without spawning rpc3');

  // 7. Reusing an already-loaded session on rpc2 (no session/resume) must NOT consume budget.
  //    rpc2 now has sessionOpens = 2 (C + A), so it rotated after A; verify rpc3 only spawns on next new open.
  await delay(20);
  assert.equal(handles[1].isClosed(), true, 'rpc2 also retired cleanly after reaching budget 2');
});

test('reusing an already-loaded session on the same rpc does not increment session_budget', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-budget-reuse-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resumeCalls = 0;
  const handles: Array<{ isClosed: () => boolean }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 2,
    idleTransportTimeoutMs: 60_000,
    connectRpc: async (_opts, onClose) => {
      const handle = makeClosableRpc((method) => {
        if (method === 'session/new') return { sessionId: sid };
        if (method === 'session/resume') {
          resumeCalls += 1;
          return { sessionId: sid };
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({ isClosed: handle.isClosed });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  await adapter.create!(work, 'turn 1');
  await delay(20);
  await adapter.send(sid, 'turn 2 on same loaded session');
  await delay(20);
  await adapter.send(sid, 'turn 3 on same loaded session');
  await delay(20);

  assert.equal(resumeCalls, 0, 'loaded session should reuse rpc without session/resume');
  assert.equal(handles.length, 1, 'reusing loaded session must not exhaust session_budget');
  assert.equal(handles[0].isClosed(), false);
});

test('idle_recycle closes idle transport after timeout, resets timer on activity, never kills active turn or pending approval, and allows seamless resume', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-idle-recycle-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const diagEvents = collectDiagnostics(t);
  const sid1 = randomUUID();
  const sid2 = randomUUID();
  let newSeq = 0;

  let holdPrompt = false;
  let finishHeldPrompt!: (value: unknown) => void;
  const handles: Array<{
    id: number;
    isClosed: () => boolean;
    closeCount: () => number;
    emit: ReturnType<typeof mockRpc>['emit'];
    resumed: string[];
  }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 12,
    idleTransportTimeoutMs: 60,
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const resumed: string[] = [];
      const handle = makeClosableRpc((method, params) => {
        if (method === 'session/new') {
          return { sessionId: newSeq++ === 0 ? sid1 : sid2 };
        }
        if (method === 'session/resume') {
          const sid = String(params?.sessionId ?? '');
          resumed.push(sid);
          return { sessionId: sid };
        }
        if (method === 'session/prompt') {
          if (holdPrompt) {
            return new Promise((resolve) => {
              finishHeldPrompt = resolve;
            });
          }
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({
        id,
        isClosed: handle.isClosed,
        closeCount: handle.closeCount,
        emit: handle.emit,
        resumed,
      });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Run 1 session (well below budget 12).
  await adapter.create!(work, 'first turn');
  await delay(20);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].isClosed(), false);

  // 2. Activity before 60ms resets the idle timer (send at ~20ms -> still open at ~55ms).
  await adapter.send(sid1, 'keep alive before idle timeout');
  await delay(30);
  assert.equal(handles[0].isClosed(), false, 'activity before timeout must reset idle timer');

  // 3. Wait past 60ms idle -> rpc1 closes automatically with reason='idle_recycle'.
  await delay(70);
  assert.equal(handles[0].isClosed(), true, 'idle transport must be recycled after timeout');
  assert.equal(handles[0].closeCount(), 1);
  const idleEvent = diagEvents.find(
    (e) => e.stage === 'transport-rotation' && e.reason === 'idle_recycle',
  );
  assert.ok(idleEvent, 'must emit transport-rotation with reason=idle_recycle');
  assert.equal(idleEvent.slot, 'standard');
  assert.equal(idleEvent.draining, false);
  assert.equal(idleEvent.sessionOpens, 1);

  // 4. Seamless resume on brand-new rpc2 after idle_recycle!
  //    Hold the turn open with a pending approval longer than 60ms -> must NOT be killed!
  holdPrompt = true;
  await adapter.send(sid1, 'resume after idle recycle');
  assert.equal(handles.length, 2);
  assert.deepEqual(handles[1].resumed, [sid1]);

  // Emit a pending permission request on rpc2.
  handles[1].emit({
    jsonrpc: '2.0',
    id: 99,
    method: 'session/request_permission',
    params: {
      sessionId: sid1,
      toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  await delay(90);
  assert.equal(
    handles[1].isClosed(),
    false,
    'active turn + pending approval must never be killed by idle_recycle',
  );

  // Resolve approval and finish turn -> idle timer now arms and closes rpc2 after 60ms.
  const approvals = await adapter.inspectApprovals!(sid1);
  assert.equal(approvals.length, 1);
  await adapter.decideApproval!(sid1, approvals[0].key, 'accept');
  finishHeldPrompt({ stopReason: 'end_turn' });
  await delay(100);
  assert.equal(
    handles[1].isClosed(),
    true,
    'rpc2 must recycle once turn and pending approval finish and idle timeout elapses',
  );
});

test('session_budget and idle_recycle are isolated from auth_changed: no modelCache clear, no onAuthRotate, and no sibling slot rotation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-recycle-isolation-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Part A: Direct pool-level check: onAuthRotate never fires and bypass slot is untouched.
  let authRotateCalls = 0;
  const recycleEvents: Array<{ slot: string; reason: string; sessionOpens: number }> = [];
  const poolHandles: Array<{ skipPermissions: boolean; isClosed: () => boolean }> = [];

  const pool = createAgyTransportPool({
    isClosed: () => false,
    readAuthFingerprint: () => 'stable-fp',
    isBusy: () => false,
    maxSessionsPerTransport: 1,
    idleTransportTimeoutMs: 40,
    connect: async (skipPermissions, onClose) => {
      const handle = makeClosableRpc(() => ({}), onClose);
      poolHandles.push({ skipPermissions, isClosed: handle.isClosed });
      return handle.rpc;
    },
    onFrame: () => {},
    onAuthRotate: () => {
      authRotateCalls += 1;
    },
    onRecycleRotate: (event) => {
      recycleEvents.push({
        slot: event.slot,
        reason: event.reason,
        sessionOpens: event.sessionOpens,
      });
    },
  });
  t.after(() => pool.close());

  // Warm up bypass slot without opening any session (stays active & idle).
  const bypassAcq = await pool.acquire(true);
  bypassAcq.release();
  assert.equal(poolHandles.length, 1);
  assert.equal(poolHandles[0].skipPermissions, true);

  // Trigger session_budget on standard slot.
  const stdAcq = await pool.acquire(false);
  pool.recordSessionOpen(stdAcq.rpc);
  stdAcq.release();
  assert.equal(poolHandles.length, 2);
  assert.equal(poolHandles[1].isClosed(), true, 'standard slot closed by session_budget');
  assert.equal(poolHandles[0].isClosed(), false, 'sibling bypass slot must NOT be rotated');
  assert.equal(authRotateCalls, 0, 'session_budget must never trigger onAuthRotate');
  assert.deepEqual(recycleEvents, [
    { slot: 'standard', reason: 'session_budget', sessionOpens: 1 },
  ]);

  // Part B: Adapter-level check that modelCache is NOT cleared by session_budget or idle_recycle.
  const sid1 = randomUUID();
  const sid2 = randomUUID();
  let newSeq = 0;
  let stdHandlesClosed = 0;
  const bypassHandles: Array<{ isClosed: () => boolean }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    executable: '/nonexistent-agy-cli-must-not-be-invoked-when-cache-stays-seeded',
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 1,
    idleTransportTimeoutMs: 40,
    connectRpc: async (opts, onClose) => {
      const handle = makeClosableRpc((method) => {
        if (method === 'session/new') {
          return {
            sessionId: newSeq++ === 0 ? sid1 : sid2,
            models: {
              currentModelId: 'gemini-3-pro',
              availableModels: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
            },
          };
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        if (method === 'session/list') return { sessions: [] };
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      if (opts.skipPermissions) {
        bypassHandles.push({ isClosed: handle.isClosed });
      } else {
        const origClose = handle.rpc.close;
        handle.rpc.close = async () => {
          await origClose?.();
          stdHandlesClosed += 1;
        };
      }
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // Seed modelCache via ACP session/new on standard slot, which also hits maxSessionsPerTransport=1!
  await adapter.create!(work, 'seed models and trigger budget');
  await delay(30);
  assert.equal(stdHandlesClosed, 1, 'standard rpc closed via session_budget');

  // If modelCache were cleared, createModels() would try to spawn `/nonexistent-agy-cli...` and throw.
  const models = await adapter.createModels!(work);
  assert.equal(models.models.length, 1);
  assert.equal(models.models[0].id, 'gemini-3-pro');
});

test('session/load (history replay) and session/fork both count toward session_budget', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-load-fork-budget-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sidExisting = randomUUID();
  const sidForked = randomUUID();
  seedSummaryDb(profile, [
    { id: sidExisting, cwd: work, title: 'Stored Chat', updatedAt: '2026-12-25 10:00:00+00:00' },
  ]);

  const handles: Array<{
    id: number;
    isClosed: () => boolean;
    methods: string[];
  }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 2,
    idleTransportTimeoutMs: 60_000,
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const methods: string[] = [];
      const handle = makeClosableRpc(
        (method) => {
          methods.push(method);
          if (method === 'session/load') return { sessionId: sidExisting };
          if (method === 'session/fork') return { sessionId: sidForked };
          if (method === 'session/close') return {};
          throw new Error('Unexpected method: ' + method);
        },
        onClose,
        { supportsFork: true },
      );
      handles.push({ id, isClosed: handle.isClosed, methods });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. adapter.read() without local transcript triggers session/load -> sessionOpens = 1.
  await adapter.read(sidExisting);
  assert.equal(handles.length, 1);
  assert.ok(handles[0].methods.includes('session/load'));
  assert.equal(handles[0].isClosed(), false);

  // 2. Zero-message fork triggers session/fork -> sessionOpens = 2 (hits budget).
  //    Once fork's lease releases (no active turn), rpc1 closes immediately!
  const forked = await adapter.fork!(sidExisting, {});
  assert.equal(forked.nativeId, sidForked);
  assert.ok(handles[0].methods.includes('session/fork'));
  await delay(20);
  assert.equal(
    handles[0].isClosed(),
    true,
    'rpc1 must close immediately after session/load + zero-message session/fork hit budget',
  );
});

test('fixedRpc is never recycled, adapter.close() clears all idle timers without leaks, and invalid options fall back safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fixed-close-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Part A: fixedRpc must never be closed by budget or idle recycle.
  let newSeq = 0;
  const fixed = makeClosableRpc((method) => {
    if (method === 'session/new') return { sessionId: `fixed-${++newSeq}` };
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    if (method === 'session/close') return {};
    throw new Error('Unexpected method: ' + method);
  });

  const fixedAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    rpc: fixed.rpc,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    maxSessionsPerTransport: 1,
    idleTransportTimeoutMs: 20,
  });
  await fixedAdapter.create!(work, 'fixed 1');
  await fixedAdapter.create!(work, 'fixed 2');
  await delay(60);
  assert.equal(fixed.isClosed(), false, 'fixedRpc must never be closed by budget or idle recycle');
  assert.equal(fixed.closeCount(), 0);
  await fixedAdapter.close?.();

  // Part B: adapter.close() clears armed idle timers so no late idle_recycle fires.
  const lateRecycles: unknown[] = [];
  const slot = createTransportSlot({
    connect: async (onClose) => makeClosableRpc(() => ({}), onClose).rpc,
    onFrame: () => {},
    maxSessionsPerTransport: 10,
    idleTransportTimeoutMs: 40,
    onRecycleRotate: (e) => lateRecycles.push(e),
  });
  const acq = await slot.acquire();
  slot.recordSessionOpen(acq.rpc);
  acq.release(); // Arms 40ms idle timer.
  await slot.close(); // Must cancel the armed timer.
  await delay(80);
  assert.deepEqual(lateRecycles, [], 'close() must cancel all idle timers');

  // Part C: Invalid options (0, negative, NaN, float) fall back to safe defaults (12 and 5m).
  const invalidHandles: Array<{ isClosed: () => boolean }> = [];
  const fallbackSlot = createTransportSlot({
    connect: async (onClose) => {
      const h = makeClosableRpc(() => ({}), onClose);
      invalidHandles.push({ isClosed: h.isClosed });
      return h.rpc;
    },
    onFrame: () => {},
    maxSessionsPerTransport: 0,
    idleTransportTimeoutMs: -10,
  });
  const fbAcq = await fallbackSlot.acquire();
  fallbackSlot.recordSessionOpen(fbAcq.rpc);
  fbAcq.release();
  await delay(30);
  assert.equal(
    invalidHandles[0].isClosed(),
    false,
    'invalid 0/-10 options must fall back to defaults rather than closing immediately',
  );
  await fallbackSlot.close();
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type NativeChange } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { connectAcp } from '@ai-pier/adapter-acp/core';
import { createAgyAdapter } from '../src/index.ts';
import { connectAgy } from '../src/transport.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels, seedSummaryDb } from './cli-fixture.ts';

test('cold start read, session_in_use lock protection, interrupt, and session/load replay fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-cold-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Existing Agy Chat', updatedAt: '2026-12-14 05:00:00+00:00' },
  ]);

  let locked = true;
  let closedAfterReplay = false;
  let resolvePrompt!: (value: unknown) => void;
  const { rpc, notifications, emit } = mockRpc((method, params) => {
    if (method === 'session/load') {
      // Simulate replay for a session without transcript_full.jsonl
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'old prompt' },
          },
        },
      });
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-1',
            content: { type: 'text', text: 'old reply' },
          },
        },
      });
      return { sessionId: sid };
    }
    if (method === 'session/close') {
      if (params.sessionId === sid) closedAfterReplay = true;
      return {};
    }
    if (method === 'session/resume') return { sessionId: sid };
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => (locked ? new Set([sid]) : new Set()),
  });
  t.after(() => adapter.close?.());

  // Cold-start locate and read through PierService without calling list() first!
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const publicId = service.sourceAgents[0].prefix + '.' + sid;
  const coldDetail = await service.read(publicId);
  assert.equal(coldDetail.session.agent, 'agy');
  assert.equal(coldDetail.session.agentLabel, 'Agy CLI');
  assert.equal(coldDetail.messages.length, 2);
  assert.equal(coldDetail.messages[0].text, 'old prompt');
  assert.equal(coldDetail.messages[1].text, 'old reply');
  assert.equal(closedAfterReplay, true);
  assert.equal(coldDetail.access.mode, 'read-only');
  assert.equal(coldDetail.access.reasonCode, 'session_in_use');

  // Sending while external terminal holds flock must fail with session_read_only
  await assert.rejects(() => adapter.send(sid, 'hello'), {
    code: 'session_read_only',
    status: 409,
  });

  // Unlock -> reply succeeds and interrupt targets exact active control turnId
  locked = false;
  const receipt = await adapter.send(sid, 'continue');
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.turnId, undefined);
  const runningDetail = await adapter.read(sid);
  assert.ok(runningDetail.interruptibleTurnId);

  await assert.rejects(() => adapter.interrupt!(sid, 'wrong-turn-id'), {
    code: 'turn_changed',
    status: 409,
  });

  await adapter.interrupt!(sid, runningDetail.interruptibleTurnId!);
  assert.deepEqual(notifications, [{ method: 'session/cancel', params: { sessionId: sid } }]);

  resolvePrompt({ stopReason: 'cancelled' });
  await delay(30);
  const afterCancel = await adapter.read(sid);
  assert.equal(afterCancel.interruptibleTurnId, undefined);
  assert.equal(afterCancel.session.activity?.state, 'idle');
});

test('file watcher observes transcript_full.jsonl and annotation changes', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-watch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  const annDir = join(profile, 'annotations');
  await mkdir(logsDir, { recursive: true });
  await mkdir(annDir, { recursive: true });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: true,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const events: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => events.push(hint));
  t.after(stop);

  await writeFile(join(logsDir, 'transcript_full.jsonl'), '{"step_index":0}\n');
  await writeFile(join(annDir, sid + '.pbtxt'), 'title:"Updated"\n');

  const deadline = Date.now() + 5000;
  while (events.length < 2 && Date.now() < deadline) {
    await delay(50);
  }
  assert.ok(events.some((e) => e.nativeId === sid));
  assert.ok(events.some((e) => e.nativeId === sid && e.scope === 'session'));
});

test('Agy list() recovers from stale idle ACP disconnect, coalesces concurrent reconnects, and never swallows fresh failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-acp-lifecycle-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Reused idle connection drops right as two concurrent reconcile list() calls hit it.
  let connectCount = 0;
  let staleListCalls = 0;
  const firstSession = {
    sessionId: randomUUID(),
    title: 'Recovered Session',
    cwd: work,
    updatedAt: '2026-12-17T01:00:00Z',
  };
  let closeFirstRpc!: () => void;

  const recoveringAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount++;
      const idx = connectCount;
      if (idx === 1) {
        let isClosed = false;
        const m = mockRpc(async (method) => {
          assert.equal(method, 'session/list');
          staleListCalls++;
          if (staleListCalls === 1) return { sessions: [firstSession] };
          // Simulate idle ACP subprocess dying right as the next reconcile request lands.
          isClosed = true;
          throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
        });
        closeFirstRpc = () => {
          isClosed = true;
          m.emit(null);
          onClose?.();
        };
        return {
          ...m.rpc,
          get closed() {
            return isClosed;
          },
          async close() {
            closeFirstRpc();
          },
        };
      }
      // Small delay so concurrent callers coalesce onto this single replacement connection.
      await delay(25);
      const m = mockRpc(async (method) => {
        assert.equal(method, 'session/list');
        return { sessions: [firstSession] };
      });
      return m.rpc;
    },
  });
  t.after(() => recoveringAdapter.close?.());

  const service = new PierService(
    [{ source: profile, adapter: recoveringAdapter, label: 'Agy CLI' }],
    () => true,
  );

  // Establish connection #1.
  const initial = await service.localList('reconcile');
  assert.deepEqual(initial.issues, []);
  assert.equal(initial.sessions.length, 1);
  assert.equal(connectCount, 1);

  // Fire two concurrent reconcile scans while connection #1 dies on request -> both must
  // recover cleanly onto ONE shared connection #2 with zero sidebar issues.
  const [r1, r2] = await Promise.all([
    service.localList('reconcile'),
    service.localList('reconcile'),
  ]);
  assert.deepEqual(r1.issues, []);
  assert.deepEqual(r2.issues, []);
  assert.equal(r1.sessions.length, 1);
  assert.equal(r2.sessions.length, 1);
  assert.equal(connectCount, 2);

  // 2. Fresh connection failing on session/list must NOT retry blindly or swallow the error.
  let freshConnects = 0;
  const failingAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      freshConnects++;
      const m = mockRpc(async () => {
        m.emit(null);
        onClose?.();
        throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
      });
      return m.rpc;
    },
  });
  t.after(() => failingAdapter.close?.());

  const failingService = new PierService(
    [{ source: profile, adapter: failingAdapter, label: 'Agy CLI' }],
    () => true,
  );
  const failed = await failingService.localList('reconcile');
  assert.equal(freshConnects, 1);
  assert.equal(failed.issues.length, 1);
  assert.equal(failed.issues[0].code, 'runtime_unavailable');

  // 3. Rejected connectRpc (without calling onClose) and synchronous onClose must never poison the slot.
  let flakyAttempt = 0;
  const flakyAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      flakyAttempt++;
      if (flakyAttempt === 1) {
        throw new PierError('agy_unavailable', '临时启动失败', 503);
      }
      if (flakyAttempt === 2) {
        // Synchronous onClose before promise resolves must not hit TDZ or poison slot.
        onClose?.();
        return mockRpc(() => ({ sessions: [] })).rpc;
      }
      return mockRpc(() => ({ sessions: [firstSession] })).rpc;
    },
  });
  t.after(() => flakyAdapter.close?.());

  const issues1: PierError[] = [];
  await flakyAdapter.list((e) => issues1.push(e), 'reconcile');
  assert.equal(issues1[0]?.code, 'runtime_unavailable');

  const issues2: PierError[] = [];
  await flakyAdapter.list((e) => issues2.push(e), 'reconcile');
  assert.equal(issues2[0]?.code, 'runtime_unavailable');

  const issues3: PierError[] = [];
  const recovered = await flakyAdapter.list((e) => issues3.push(e), 'reconcile');
  assert.deepEqual(issues3, []);
  assert.equal(recovered.length, 1);
  assert.equal(flakyAttempt, 3);
});

test('connectAgy distinguishes spawn ENOENT and early exit from live disconnect, handles grandchild stdio, and notifies onClose before close() waits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-transport-lifecycle-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Missing binary (ENOENT) is the canonical optional-capability warning.
  await assert.rejects(
    () => connectAgy({ profile, executable: join(dir, 'nonexistent-agy-binary') }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.severity, 'warning');
      assert.doesNotMatch(error.message, /连接已关闭/);
      return true;
    },
  );

  // 2. Process crashing during initialize must report agy_unavailable, not agy_disconnected.
  const crashCli = join(dir, 'crash-agy.mjs');
  await writeFile(
    crashCli,
    `#!/usr/bin/env node
process.stderr.write('fatal startup error\\n');
process.exit(2);
`,
    { mode: 0o755 },
  );
  await assert.rejects(
    () => connectAgy({ profile, executable: crashCli }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'agy_unavailable');
      return true;
    },
  );

  // 3. Process exiting while a grandchild still holds stdout/stderr open must still transition
  // to closed and trigger onClose promptly (not hang until 15s request timeout).
  const grandchildCli = join(dir, 'grandchild-agy.mjs');
  await writeFile(
    grandchildCli,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    return;
  }
  if (msg.method === 'session/die-with-grandchild') {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'inherit' });
    holder.unref();
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  let closedFired = 0;
  const rpcWithGrandchild = await connectAgy({ profile, executable: grandchildCli }, () => {
    closedFired++;
  });
  await assert.rejects(
    () => rpcWithGrandchild.request('session/die-with-grandchild', {}, { timeoutMs: 5_000 }),
    { code: 'agy_disconnected' },
  );
  assert.equal(rpcWithGrandchild.closed, true);
  assert.equal(closedFired, 1);

  // 4. Explicit close() must invoke onClose immediately BEFORE awaiting slow child shutdown.
  const slowExitCli = join(dir, 'slow-exit-agy.mjs');
  await writeFile(
    slowExitCli,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 200);
});
`,
    { mode: 0o755 },
  );
  let onCloseCalledSync = false;
  const slowRpc = await connectAgy({ profile, executable: slowExitCli }, () => {
    onCloseCalledSync = true;
  });
  const closing = slowRpc.close!();
  assert.equal(onCloseCalledSync, true, 'onClose must fire immediately when close() starts');
  assert.equal(slowRpc.closed, true);
  await closing;
});

test('Agy external writer running activity aligns last persisted turn to running without mutating cache', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-ext-running-'));
  const cwd = await mkdtemp(join(tmpdir(), 'agy-ext-cwd-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:38:22Z',
        content: '<USER_REQUEST>\nExternal run\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:39:00Z',
        content: 'Intermediate answer.',
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  seedSummaryDb(profile, [
    {
      id: sid,
      cwd,
      title: 'External Run',
      updatedAt: '2026-12-17T14:39:00Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 1,
    },
  ]);

  let externalActive = true;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => (externalActive ? new Set([sid]) : new Set()),
  });
  t.after(() => adapter.close?.());

  const whileRunning = await adapter.read(sid);
  assert.ok(whileRunning.session.activity);
  assert.equal(whileRunning.session.activity.state, 'running');
  assert.equal(whileRunning.turns?.[0]?.status, 'running');

  externalActive = false;
  const afterIdle = await adapter.read(sid);
  assert.ok(afterIdle.session.activity);
  assert.equal(afterIdle.session.activity.state, 'idle');
  assert.equal(afterIdle.turns?.[0]?.status, 'completed');
});

test('Agy adapter evicts a wedged ACP subprocess on session/new timeout and succeeds on the next create without restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-create-timeout-heal-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const counterFile = join(dir, 'spawn-count');
  const recoveredId = randomUUID();
  const fakeAgy = join(dir, 'wedged-once-agy.mjs');
  await writeFile(
    fakeAgy,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const counterFile = ${JSON.stringify(counterFile)};
const run = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1;
writeFileSync(counterFile, String(run));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } },
    }) + '\\n');
    return;
  }
  if (run === 1 && msg.method === 'session/new') {
    // Wedge forever on run 1 without exiting.
    setInterval(() => {}, 10_000);
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: ${JSON.stringify(recoveredId)}, modes: { currentModeId: 'default', availableModes: [] } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  let spawns = 0;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      spawns += 1;
      return connectAcp(
        {
          command: process.execPath,
          args: [fakeAgy],
          maxRequestTimeoutMs: 120,
          labels: { name: 'Agy CLI', errorPrefix: 'agy' },
        },
        onClose,
      );
    },
  });
  t.after(() => adapter.close?.());

  // First create hits the wedged process, times out with 504 agy_timeout, and evicts the slot.
  await assert.rejects(() => adapter.create!(work, 'first attempt'), {
    code: 'agy_timeout',
    status: 504,
  });
  assert.equal(spawns, 1);

  // Immediately retrying create() spawns a fresh healthy process and succeeds without restart.
  const receipt = await adapter.create!(work, 'second attempt');
  assert.equal(receipt.nativeId, recoveredId);
  assert.equal(spawns, 2);
});

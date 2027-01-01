import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type NativeChange } from '@ai-pier/core';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { createTransportSlot } from '../src/transport-slot.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

function agyConfigOptions(effort = 'high') {
  return [
    {
      id: 'model',
      category: 'model',
      currentValue: 'gemini-4-neon',
      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

async function writeFakeAgyScript(dir: string, name: string, body: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

test('T1.3a: pre-write slot.acquire / initialize disconnects throw 503 runtime_unavailable without sending prompt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-t13-acquire-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Acquire Failure Chat', updatedAt: '2026-12-31T18:00:00Z' },
  ]);

  // 1. Direct transport-slot failures: sync onClose, connect disconnect, and adapter closed.
  const syncCloseSlot = createTransportSlot({
    onFrame: () => {},
    connect: async (onClose) => {
      onClose();
      return mockRpc(() => ({})).rpc;
    },
  });
  await assert.rejects(() => syncCloseSlot.acquire(), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await syncCloseSlot.close();
  await assert.rejects(() => syncCloseSlot.acquire(), {
    code: 'runtime_unavailable',
    status: 503,
  });

  // 2. Real ACP subprocess crashing during initialize (before any session/prompt write).
  const crashInitCli = await writeFakeAgyScript(
    dir,
    'crash-init-agy.mjs',
    `process.stderr.write('init crash\\n'); process.exit(2);`,
  );
  const crashAdapter = createAgyAdapter({
    profile,
    executable: crashInitCli,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => crashAdapter.close?.());

  await assert.rejects(() => crashAdapter.send(sid, 'never written'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => crashAdapter.create!(work, 'never created'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => crashAdapter.fork!(sid, { text: 'never forked' }), {
    code: 'runtime_unavailable',
    status: 503,
  });

  // 3. Closed adapter rejects send() immediately with 503 runtime_unavailable.
  let promptCalls = 0;
  const closedAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async () =>
      mockRpc((method) => {
        if (method === 'session/prompt') promptCalls += 1;
        return {};
      }).rpc,
  });
  await closedAdapter.close!();
  await assert.rejects(() => closedAdapter.send(sid, 'after close'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  assert.equal(promptCalls, 0);
});

test('T1.3b: pre-write session/resume, session/load, session/new, and session/fork disconnects throw 503 runtime_unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-t13-load-resume-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Load/Resume Chat', updatedAt: '2026-12-31T18:00:00Z' },
  ]);

  // 1. Real ACP subprocess exits immediately upon session/resume (never receives session/prompt).
  const promptMarker = join(dir, 'prompt-seen.txt');
  const resumeExitCli = await writeFakeAgyScript(
    dir,
    'resume-exit-agy.mjs',
    `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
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
  if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(promptMarker)}, 'prompt-written');
  }
  if (
    msg.method === 'session/resume' ||
    msg.method === 'session/load' ||
    msg.method === 'session/new' ||
    msg.method === 'session/fork'
  ) {
    process.exit(1);
  }
});
`,
  );

  const adapter = createAgyAdapter({
    profile,
    executable: resumeExitCli,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await assert.rejects(() => adapter.send(sid, 'should fail on resume'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => adapter.read(sid), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => adapter.create!(work, 'should fail on new'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => adapter.fork!(sid, { text: 'should fail on fork' }), {
    code: 'runtime_unavailable',
    status: 503,
  });
  assert.equal(existsSync(promptMarker), false, 'session/prompt must never be written pre-write');

  // 2. session/load disconnecting on an already-loaded leased transport also maps to 503 runtime_unavailable.
  let loadDrops = false;
  const leasedMock = mockRpc((method) => {
    if (method === 'session/resume') return { sessionId: sid };
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    if (method === 'session/load') {
      if (loadDrops) {
        leasedMock.emit(null);
        throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
      }
      return { sessionId: sid };
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected method: ' + method);
  });
  const leasedAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async () => leasedMock.rpc,
  });
  t.after(() => leasedAdapter.close?.());

  await leasedAdapter.send(sid, 'load session onto slot');
  await delay(20);
  loadDrops = true;
  await assert.rejects(() => leasedAdapter.read(sid), {
    code: 'runtime_unavailable',
    status: 503,
  });
});

test('T1.3c: pre-write setConfigOption, set_mode, and pre-prompt disconnect guard throw 503 runtime_unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-t13-config-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Config Disconnect Chat', updatedAt: '2026-12-31T18:00:00Z' },
  ]);

  // 1. Real ACP subprocess succeeds on session/resume & session/new, then exits during set_config_option / set_mode.
  const promptMarker = join(dir, 'config-prompt-seen.txt');
  const configExitCli = await writeFakeAgyScript(
    dir,
    'config-exit-agy.mjs',
    `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1 },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/resume' || msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: ${JSON.stringify(sid)},
        modes: { currentModeId: 'default', availableModes: [] },
        configOptions: ${JSON.stringify(agyConfigOptions('high'))},
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
    process.exit(1);
  }
  if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(promptMarker)}, 'prompt-written');
  }
});
`,
  );

  const adapter = createAgyAdapter({
    profile,
    executable: configExitCli,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await assert.rejects(() => adapter.send(sid, 'effort switch fails', [], { effort: 'low' }), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(
    () => adapter.send(sid, 'mode switch fails', [], { permissionMode: 'plan' }),
    { code: 'runtime_unavailable', status: 503 },
  );
  await assert.rejects(() => adapter.create!(work, 'create effort fails', [], { effort: 'low' }), {
    code: 'runtime_unavailable',
    status: 503,
  });
  assert.equal(existsSync(promptMarker), false, 'session/prompt must never be written');

  // 2. Loaded session: set_config_option drops AND reconnect also drops -> 503 runtime_unavailable.
  let loadedDrop = false;
  let loadedPromptCalls = 0;
  const loadedAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      let closed = false;
      const m = mockRpc((method) => {
        if (method === 'session/resume') {
          if (loadedDrop) {
            closed = true;
            m.emit(null);
            onClose?.();
            throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
          }
          return { sessionId: sid, configOptions: agyConfigOptions('high') };
        }
        if (method === 'session/set_config_option') {
          closed = true;
          m.emit(null);
          onClose?.();
          throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
        }
        if (method === 'session/prompt') {
          loadedPromptCalls += 1;
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      });
      const rpc: AgyRpc = {
        ...m.rpc,
        get closed() {
          return closed;
        },
      };
      return rpc;
    },
  });
  t.after(() => loadedAdapter.close?.());

  await loadedAdapter.send(sid, 'initial healthy turn');
  await delay(20);
  assert.equal(loadedPromptCalls, 1);
  loadedDrop = true;
  await assert.rejects(
    () => loadedAdapter.send(sid, 'drop on live config', [], { effort: 'low' }),
    {
      code: 'runtime_unavailable',
      status: 503,
    },
  );
  assert.equal(loadedPromptCalls, 1, 'prompt must not run when set_config_option disconnects');

  // 3. Transport disconnects right after set_config_option returns and BEFORE launchPromptTurn writes session/prompt.
  let guardPromptCalls = 0;
  let guardClosed = false;
  const guardMock = mockRpc((method) => {
    if (method === 'session/resume') {
      return { sessionId: sid, configOptions: agyConfigOptions('high') };
    }
    if (method === 'session/set_config_option') {
      // Simulate transport closing immediately after ACK, before launchPromptTurn runs.
      guardClosed = true;
      guardMock.emit(null);
      return { configOptions: agyConfigOptions('low') };
    }
    if (method === 'session/prompt') {
      guardPromptCalls += 1;
      return { stopReason: 'end_turn' };
    }
    return {};
  });
  const guardRpc: AgyRpc = {
    ...guardMock.rpc,
    get closed() {
      return guardClosed;
    },
  };
  const guardAdapter = createAgyAdapter({
    profile,
    rpc: guardRpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => guardAdapter.close?.());

  const transitions: NativeChange[] = [];
  t.after(
    await guardAdapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  await assert.rejects(
    () => guardAdapter.send(sid, 'must stop before prompt write', [], { effort: 'low' }),
    { code: 'runtime_unavailable', status: 503 },
  );
  assert.equal(guardPromptCalls, 0, 'pre-write guard must block session/prompt on dead rpc');
  assert.deepEqual(transitions, [], 'pre-write guard must not publish turn.started');
});

test('T1.3d: post-write session/prompt disconnect within admissionMs throws 502 delivery_unknown while preserving explicit RPC rejections', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-t13-post-write-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const forkedSid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Post-Write Disconnect Chat', updatedAt: '2026-12-31T18:00:00Z' },
  ]);

  // 1. Real ACP child process: reads session/prompt from stdin, records marker, exits within admissionMs.
  const promptLog = join(dir, 'prompts-received.log');
  const postWriteExitCli = await writeFakeAgyScript(
    dir,
    'post-write-exit-agy.mjs',
    `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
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
  if (msg.method === 'session/resume' || msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: ${JSON.stringify(sid)}, modes: { currentModeId: 'default', availableModes: [] } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/fork') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: ${JSON.stringify(forkedSid)}, modes: { currentModeId: 'default', availableModes: [] } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(msg.params.prompt) + '\\n');
    // Crash inside the 180ms admission window without emitting any update or response.
    setTimeout(() => process.exit(1), 20);
  }
});
`,
  );

  const realAdapter = createAgyAdapter({
    profile,
    executable: postWriteExitCli,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => realAdapter.close?.());

  await assert.rejects(() => realAdapter.send(sid, 'written to stdin then crashed'), {
    code: 'delivery_unknown',
    status: 502,
  });
  await assert.rejects(() => realAdapter.create!(work, 'create written then crashed'), {
    code: 'delivery_unknown',
    status: 502,
  });
  await assert.rejects(() => realAdapter.fork!(sid, { text: 'fork written then crashed' }), {
    code: 'delivery_unknown',
    status: 502,
  });

  const writtenPrompts = (await readFile(promptLog, 'utf8')).trim().split('\n');
  assert.equal(writtenPrompts.length, 3, 'all three prompts must have been written to ACP stdin');
  assert.match(writtenPrompts[0], /written to stdin then crashed/);
  assert.match(writtenPrompts[1], /create written then crashed/);
  assert.match(writtenPrompts[2], /fork written then crashed/);

  // 2. Deterministic ordering permutations during admissionMs:
  //    (a) emit(null) first, (b) prompt rejects agy_disconnected first, (c) same-batch update + agy_disconnected.
  for (const mode of ['emit-null', 'reject-only', 'same-batch-update'] as const) {
    let rejectPrompt!: (error: unknown) => void;
    const m = mockRpc((method) => {
      if (method === 'session/resume') return { sessionId: sid };
      return {};
    });
    const baseRequest = m.rpc.request;
    // Return the controlled promise directly (matching real connectAcp stdio transport).
    m.rpc.request = (method, params = {}, reqOptions) => {
      if (method !== 'session/prompt') return baseRequest(method, params, reqOptions);
      return new Promise((_resolve, reject) => {
        rejectPrompt = reject;
        queueMicrotask(() => {
          if (mode === 'emit-null') {
            m.emit(null);
            reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
          } else if (mode === 'reject-only') {
            reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
          } else {
            reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
            m.emit({
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'usage_update' } },
            });
          }
        });
      });
    };
    const permAdapter = createAgyAdapter({
      profile,
      rpc: m.rpc,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => permAdapter.close?.());
    await assert.rejects(() => permAdapter.send(sid, `perm-${mode}`), {
      code: 'delivery_unknown',
      status: 502,
    });
    assert.ok(rejectPrompt);
  }

  // 3. adapter.close() during admissionMs window after session/prompt written -> 502 delivery_unknown.
  for (const op of ['send', 'create'] as const) {
    let promptStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });
    const m = mockRpc((method) => {
      if (method === 'session/new' || method === 'session/resume') return { sessionId: sid };
      if (method === 'session/prompt') {
        promptStarted();
        return new Promise(() => {});
      }
      return {};
    });
    const closingAdapter = createAgyAdapter({
      profile,
      rpc: m.rpc,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    const pending =
      op === 'send'
        ? closingAdapter.send(sid, 'closing mid-admission')
        : closingAdapter.create!(work, 'closing create mid-admission');
    await started;
    await closingAdapter.close!();
    await assert.rejects(pending, { code: 'delivery_unknown', status: 502 });
  }

  // 4. Explicit RPC rejection from a live transport during admissionMs is NOT masked as delivery_unknown.
  const explicitError = new PierError('invalid_request', 'Invalid params (-32602)', 400);
  const liveRejectMock = mockRpc((method) => {
    if (method === 'session/resume') return { sessionId: sid };
    if (method === 'session/prompt') return Promise.reject(explicitError);
    return {};
  });
  const liveRejectAdapter = createAgyAdapter({
    profile,
    rpc: liveRejectMock.rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => liveRejectAdapter.close?.());
  await assert.rejects(
    () => liveRejectAdapter.send(sid, 'bad params'),
    (e) => e === explicitError,
  );
});

test('T1.3e: normal send succeeds and recovers cleanly after both pre-write runtime_unavailable and post-write delivery_unknown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-t13-recovery-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Recovery Chat', updatedAt: '2026-12-31T18:00:00Z' },
  ]);

  let attempt = 0;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      attempt += 1;
      const run = attempt;
      if (run === 1) {
        // Attempt 1: pre-write slot.acquire disconnect -> 503 runtime_unavailable.
        throw new PierError('agy_unavailable', 'ACP 启动异常退出。', 503);
      }
      let closed = false;
      const m = mockRpc((method) => {
        if (method === 'session/resume') {
          if (run === 2) {
            // Attempt 2: pre-write session/resume disconnect -> 503 runtime_unavailable.
            closed = true;
            m.emit(null);
            onClose?.();
            throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
          }
          return { sessionId: sid, configOptions: agyConfigOptions('high') };
        }
        if (method === 'session/prompt') {
          if (run === 3) {
            // Attempt 3: post-write disconnect within admissionMs -> 502 delivery_unknown.
            return new Promise((_resolve, reject) => {
              setTimeout(() => {
                closed = true;
                m.emit(null);
                onClose?.();
                reject(new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503));
              }, 15);
            });
          }
          // Attempt 4: normal healthy delivery!
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/load') return { sessionId: sid };
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      });
      return {
        ...m.rpc,
        get closed() {
          return closed;
        },
      };
    },
  });
  t.after(() => adapter.close?.());

  await assert.rejects(() => adapter.send(sid, 'attempt 1'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => adapter.send(sid, 'attempt 2'), {
    code: 'runtime_unavailable',
    status: 503,
  });
  await assert.rejects(() => adapter.send(sid, 'attempt 3'), {
    code: 'delivery_unknown',
    status: 502,
  });

  // Session state must have settled cleanly (no stuck activeTurn or send_in_progress).
  const reqId = randomUUID();
  const receipt = await adapter.send(sid, 'attempt 4 healthy', [], undefined, { requestId: reqId });
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.clientMessageId, reqId);
  assert.equal(attempt, 4);
  const settled = await adapter.read(sid);
  assert.equal(settled.session.activity?.state, 'idle');
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import { connectAcp } from '../src/transport.ts';

test('ACP transport evicts a wedged child on control RPC timeout so subsequent reconnect succeeds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-timeout-evict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const counterFile = join(dir, 'run-count');
  const pidFile = join(dir, 'wedged-pid');
  const agentScript = join(dir, 'flaky-acp.mjs');
  await writeFile(
    agentScript,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const counterFile = ${JSON.stringify(counterFile)};
const pidFile = ${JSON.stringify(pidFile)};
const run = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1;
writeFileSync(counterFile, String(run));
if (run === 1) writeFileSync(pidFile, String(process.pid));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
    }) + '\\n');
    return;
  }
  if (run === 1 && msg.method === 'session/new') {
    // Wedge forever on run 1 without exiting (simulates deadlocked child event loop/IPC).
    setInterval(() => {}, 10_000);
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'healthy-session-' + run },
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  let closeNotifications = 0;
  const wedgedRpc = await connectAcp(
    {
      command: process.execPath,
      args: [agentScript],
      labels: { name: 'TestACP', errorPrefix: 'acp' },
    },
    () => {
      closeNotifications += 1;
    },
  );
  t.after(() => wedgedRpc.close?.());

  await assert.rejects(
    () => wedgedRpc.request('session/new', { cwd: dir }, { timeoutMs: 120 }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'acp_timeout');
      assert.equal(error.status, 504);
      return true;
    },
  );
  assert.equal(wedgedRpc.closed, true, 'wedged RPC must be marked closed on timeout eviction');
  assert.equal(
    closeNotifications,
    1,
    'onClose callback must fire so caller pools evict the handle',
  );

  // Verify the wedged child process is actually terminated rather than leaked.
  const wedgedPid = Number(await readFile(pidFile, 'utf8'));
  const deadline = Date.now() + 3_000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(wedgedPid, 0);
      await delay(30);
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, 'evicted wedged child process must exit');

  // Reconnecting yields a fresh healthy process that creates sessions immediately.
  const healthyRpc = await connectAcp({
    command: process.execPath,
    args: [agentScript],
    labels: { name: 'TestACP', errorPrefix: 'acp' },
  });
  t.after(() => healthyRpc.close?.());
  const created = (await healthyRpc.request('session/new', { cwd: dir }, { timeoutMs: 2_000 })) as {
    sessionId: string;
  };
  assert.equal(created.sessionId, 'healthy-session-2');
});

test('ACP transport does not evict or replay an active streaming session/prompt on a single control timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-timeout-prompt-safe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const promptLog = join(dir, 'prompt-log');
  const agentScript = join(dir, 'streaming-acp.mjs');
  await writeFile(
    agentScript,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const promptLog = ${JSON.stringify(promptLog)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    appendFileSync(promptLog, 'prompt\\n');
    const tick = setInterval(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } },
        },
      }) + '\\n');
    }, 25);
    setTimeout(() => {
      clearInterval(tick);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      }) + '\\n');
    }, 260);
    return;
  }
  if (msg.method === 'session/set_mode') {
    // Intentionally ignore a single control call while prompt is streaming.
    return;
  }
});
`,
    { mode: 0o755 },
  );

  let closeNotifications = 0;
  const rpc = await connectAcp(
    {
      command: process.execPath,
      args: [agentScript],
      labels: { name: 'TestACP', errorPrefix: 'acp' },
    },
    () => {
      closeNotifications += 1;
    },
  );
  t.after(() => rpc.close?.());

  const promptPromise = rpc.request('session/prompt', { sessionId: 's1', prompt: [] });
  await delay(40);
  await assert.rejects(
    () => rpc.request('session/set_mode', { sessionId: 's1', modeId: 'plan' }, { timeoutMs: 80 }),
    { code: 'acp_timeout', status: 504 },
  );

  // Active streaming prompt kept the transport alive; it must finish cleanly without replay.
  assert.equal(rpc.closed, false);
  assert.equal(closeNotifications, 0);
  const promptResult = (await promptPromise) as { stopReason: string };
  assert.equal(promptResult.stopReason, 'end_turn');
  assert.deepEqual((await readFile(promptLog, 'utf8')).trim().split('\n'), ['prompt']);
});

test('ACP transport never evicts a streaming prompt across 3 control timeouts and exempts concurrent short session/close during silent tools', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-timeout-r1-guards-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agentScript = join(dir, 'guarded-acp.mjs');
  await writeFile(
    agentScript,
    `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt' && msg.params.mode === 'streaming') {
    const tick = setInterval(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } },
        },
      }) + '\\n');
    }, 20);
    setTimeout(() => {
      clearInterval(tick);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      }) + '\\n');
    }, 420);
    return;
  }
  if (msg.method === 'session/prompt' && msg.params.mode === 'silent-tool') {
    // No inbound frames at all while the tool executes (simulates long silent shell command).
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn' },
      }) + '\\n');
    }, 320);
    return;
  }
  if (msg.method === 'session/ping') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { ok: true },
    }) + '\\n');
  }
  // Ignore session/load, session/set_mode, and session/close so they hit caller timeoutMs.
});
`,
    { mode: 0o755 },
  );

  let closeNotifications = 0;
  const rpc = await connectAcp(
    {
      command: process.execPath,
      args: [agentScript],
      labels: { name: 'TestACP', errorPrefix: 'acp' },
    },
    () => {
      closeNotifications += 1;
    },
  );
  t.after(() => rpc.close?.());

  // 1. Streaming prompt: 3 consecutive control RPC timeouts must NOT evict the live transport.
  const streamingPrompt = rpc.request('session/prompt', {
    sessionId: 's-stream',
    mode: 'streaming',
    prompt: [],
  });
  await delay(30);
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => rpc.request('session/load', { sessionId: `other-${i}` }, { timeoutMs: 70 }),
      { code: 'acp_timeout', status: 504 },
    );
  }
  assert.equal(rpc.closed, false, 'streaming prompt must survive 3 control timeouts');
  assert.equal(closeNotifications, 0);
  assert.deepEqual(await streamingPrompt, { stopReason: 'end_turn' });

  // 2. Silent tool execution: 2 concurrent short session/close timeouts + 2 overlapping
  //    control timeouts in one window must NOT evict the active prompt.
  const silentPrompt = rpc.request('session/prompt', {
    sessionId: 's-silent',
    mode: 'silent-tool',
    prompt: [],
  });
  await delay(20);
  const closeResults = await Promise.allSettled([
    rpc.request('session/close', { sessionId: 'idle-1' }, { timeoutMs: 60 }),
    rpc.request('session/close', { sessionId: 'idle-2' }, { timeoutMs: 60 }),
  ]);
  for (const res of closeResults) {
    assert.equal(res.status, 'rejected');
    assert.equal((res.reason as PierError).code, 'acp_timeout');
  }
  assert.equal(rpc.closed, false, 'concurrent session/close timeouts must not evict active prompt');

  const overlappingControls = await Promise.allSettled([
    rpc.request('session/set_mode', { sessionId: 's-silent', modeId: 'plan' }, { timeoutMs: 60 }),
    rpc.request('session/set_mode', { sessionId: 's-silent', modeId: 'plan' }, { timeoutMs: 60 }),
  ]);
  for (const res of overlappingControls) {
    assert.equal(res.status, 'rejected');
    assert.equal((res.reason as PierError).code, 'acp_timeout');
  }
  assert.equal(
    rpc.closed,
    false,
    'overlapping concurrent control timeouts count as one window, not two',
  );
  assert.equal(closeNotifications, 0);
  assert.deepEqual(await silentPrompt, { stopReason: 'end_turn' });
  assert.deepEqual(await rpc.request('session/ping', {}, { timeoutMs: 1_000 }), { ok: true });
});

test('ACP late valid JSON-RPC response updates responseSeq and resets consecutive timeout count', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-late-response-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const agentScript = join(dir, 'late-reply-acp.mjs');
  await writeFile(
    agentScript,
    `#!/usr/bin/env node
import readline from 'node:readline';

// Emit periodic notifications so inbound frames keep flowing while testing responseSeq recovery.
const ping = setInterval(() => {
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'usage_update' } },
  }) + '\\n');
}, 25);
ping.unref();

let slowCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/slow') {
    slowCount += 1;
    // Reply AFTER the 60ms caller timeout so the waiter was already removed.
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { late: slowCount },
      }) + '\\n');
    }, 100);
    return;
  }
  if (msg.method === 'session/fast') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { ok: true },
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  let closeNotifications = 0;
  const rpc = await connectAcp(
    {
      command: process.execPath,
      args: [agentScript],
      labels: { name: 'TestACP', errorPrefix: 'acp' },
    },
    () => {
      closeNotifications += 1;
    },
  );
  t.after(() => rpc.close?.());

  // Timeout #1: waiter times out at 60ms, then late response arrives at ~100ms and resets streak.
  await assert.rejects(() => rpc.request('session/slow', {}, { timeoutMs: 60 }), {
    code: 'acp_timeout',
    status: 504,
  });
  await delay(80);
  assert.equal(rpc.closed, false);

  // Timeout #2: because the late response reset consecutiveNoResponseTimeouts, this counts as #1 again.
  await assert.rejects(() => rpc.request('session/slow', {}, { timeoutMs: 60 }), {
    code: 'acp_timeout',
    status: 504,
  });
  assert.equal(rpc.closed, false, 'late response must reset consecutive no-response timeout count');
  assert.equal(closeNotifications, 0);
  assert.deepEqual(await rpc.request('session/fast', {}, { timeoutMs: 1_000 }), { ok: true });
});

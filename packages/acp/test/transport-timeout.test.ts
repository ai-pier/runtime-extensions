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

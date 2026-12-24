import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { createCodexAdapter } from '../src/index.ts';
import { connectCodex, sanitizeCodexChildEnv } from '../src/transport.ts';

test('sanitizeCodexChildEnv strips socks proxy variables (including socks:// and mixed-case keys) while preserving http(s) proxies, no_proxy and extraEnv', () => {
  const cleaned = sanitizeCodexChildEnv(
    {
      ALL_PROXY: 'socks5h://127.0.0.1:1080',
      all_proxy: '  SOCKS5://127.0.0.1:1080 ',
      All_Proxy: 'socks://127.0.0.1:1080',
      HTTP_PROXY: 'socks4a://127.0.0.1:1081',
      http_proxy: 'http://corp-proxy.example:8118',
      HTTPS_PROXY: 'socks4://127.0.0.1:1082',
      https_proxy: 'https://corp-proxy.example:8118',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      KEEP_ME: 'ok',
    },
    '/tmp/codex-home',
    { PIER_CODEX_PROVIDER_KEY: 'secret-placeholder', ALL_PROXY: 'http://explicit-override:8080' },
  );
  assert.equal(cleaned.ALL_PROXY, 'http://explicit-override:8080');
  assert.equal('all_proxy' in cleaned, false);
  assert.equal('All_Proxy' in cleaned, false);
  assert.equal('HTTP_PROXY' in cleaned, false);
  assert.equal(cleaned.http_proxy, 'http://corp-proxy.example:8118');
  assert.equal('HTTPS_PROXY' in cleaned, false);
  assert.equal(cleaned.https_proxy, 'https://corp-proxy.example:8118');
  assert.equal(cleaned.NO_PROXY, '127.0.0.1,localhost');
  assert.equal(cleaned.no_proxy, '127.0.0.1,localhost');
  assert.equal(cleaned.KEEP_ME, 'ok');
  assert.equal(cleaned.CODEX_HOME, '/tmp/codex-home');
  assert.equal(cleaned.PIER_CODEX_PROVIDER_KEY, 'secret-placeholder');
});

test(
  'stdio child spawn does not inherit socks5 ALL_PROXY while preserving corporate https_proxy',
  { timeout: 10000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-env-'));
    const executable = join(home, 'env-rpc.mjs');
    const captured = join(home, 'env.json');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
writeFileSync(${JSON.stringify(captured)}, JSON.stringify({
  ALL_PROXY: process.env.ALL_PROXY ?? null,
  all_proxy: process.env.all_proxy ?? null,
  https_proxy: process.env.https_proxy ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
}));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  const thread = { id: 't1', cwd: home, status: { type: 'idle' }, preview: '', updatedAt: 1700000000 };
  const result = method === 'initialize' ? { codexHome: home } : { thread };
  writeSync(1, JSON.stringify({ id, result }) + '\\n');
});`,
      { mode: 0o700 },
    );
    const saved = {
      ALL_PROXY: process.env.ALL_PROXY,
      all_proxy: process.env.all_proxy,
      https_proxy: process.env.https_proxy,
      NO_PROXY: process.env.NO_PROXY,
    };
    process.env.ALL_PROXY = 'socks5h://127.0.0.1:1080';
    process.env.all_proxy = 'socks5://127.0.0.1:1080';
    process.env.https_proxy = 'http://proxy.internal:8118';
    process.env.NO_PROXY = '127.0.0.1,localhost';
    const adapter = createCodexAdapter({ home, executable, endpoint: 'stdio://' });
    t.after(async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });
    assert.equal((await adapter.lookup('t1')).nativeId, 't1');
    const seen = JSON.parse(await readFile(captured, 'utf8'));
    assert.deepEqual(seen, {
      ALL_PROXY: null,
      all_proxy: null,
      https_proxy: 'http://proxy.internal:8118',
      NO_PROXY: '127.0.0.1,localhost',
    });
  },
);

async function startControlSocketServer(
  socketPath: string,
  home: string,
  onCall: (method: string) => void,
) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const clients = new Set<WebSocket>();
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('message', (raw) => {
      const { id, method } = JSON.parse(raw.toString()) as { id?: number; method: string };
      if (method === 'initialized') return;
      onCall(method);
      const thread = {
        id: 't1',
        cwd: home,
        status: { type: 'idle' },
        preview: 'from-daemon',
        updatedAt: 1700000001,
      };
      const result = method === 'initialize' ? { codexHome: home } : { thread };
      ws.send(JSON.stringify({ id, result }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    broadcast(frame: unknown) {
      const payload = JSON.stringify(frame);
      for (const client of clients) client.send(payload);
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  'fallback stdio reattaches safely across concurrent callers, in-flight ops, slow dead sockets, observer rebind, and explicit stdio://',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-reattach-'));
    // Linux AF_UNIX sun_path is capped at 108 bytes; mirror real Codex by symlinking
    // app-server-control.sock to a short socket path under /tmp when TMPDIR is long.
    const sockDir = await mkdtemp(join('/tmp', 'cdx-'));
    const brokenSockTarget = join(sockDir, 'dead.sock');
    const liveSockTarget = join(sockDir, 'live.sock');
    const controlDir = join(home, 'app-server-control');
    const socketPath = join(controlDir, 'app-server-control.sock');
    const stateFile = join(home, 'stdio-state.json');
    const stdioExited = join(home, 'stdio-exited');
    const executable = join(home, 'stdio-rpc.mjs');

    await writeFile(stateFile, JSON.stringify({ loaded: ['t1'], status: 'active', delayMs: 0 }));
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
process.on('SIGTERM', () => {
  writeFileSync(${JSON.stringify(stdioExited)}, 'exited');
  process.exit(0);
});
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
  const respond = () => {
    let result;
    if (method === 'initialize') result = { codexHome: home };
    else if (method === 'thread/loaded/list') result = { data: st.loaded, nextCursor: null };
    else {
      result = {
        thread: {
          id: 't1',
          cwd: home,
          status: { type: st.status },
          preview: 'from-stdio',
          updatedAt: 1700000000,
        },
      };
    }
    writeSync(1, JSON.stringify({ id, result }) + '\\n');
  };
  if (method === 'thread/read' && st.delayMs > 0) setTimeout(respond, st.delayMs);
  else respond();
});`,
      { mode: 0o700 },
    );

    const daemonCalls: string[] = [];
    let daemonServer: Awaited<ReturnType<typeof startControlSocketServer>> | undefined;
    const adapter = createCodexAdapter({
      home,
      executable,
      controlSocketProbeCooldownMs: 120,
    });
    const explicitStdio = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      controlSocketProbeCooldownMs: 10,
    });
    const observedEvents: Array<{ nativeId?: string; scope: string }> = [];
    let stopObserver: (() => void) | undefined;
    t.after(async () => {
      stopObserver?.();
      await explicitStdio.close?.();
      await adapter.close?.();
      await daemonServer?.close();
      await rm(sockDir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });

    // 1. No control socket -> falls back to stdio:// and attaches observer
    stopObserver = await adapter.observe?.((hint) => observedEvents.push(hint));
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');

    // 2. Non-socket file and slow-failing Unix socket enforce post-probe cooldown without failing callers
    await mkdir(controlDir, { recursive: true });
    await writeFile(socketPath, 'not-a-socket');
    await sleep(140);
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');
    await unlink(socketPath);

    let brokenAccepts = 0;
    const brokenSocketServer = createNetServer((sock) => {
      brokenAccepts++;
      setTimeout(() => sock.destroy(), 80);
    });
    await new Promise<void>((resolve) =>
      brokenSocketServer.listen(brokenSockTarget, () => resolve()),
    );
    await symlink(brokenSockTarget, socketPath);
    await writeFile(stateFile, JSON.stringify({ loaded: [], status: 'idle', delayMs: 0 }));
    await sleep(140);
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');
    assert.equal(brokenAccepts, 1);
    // Immediately calling again must respect post-probe cooldown (still 1 accept, no back-to-back stall).
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');
    assert.equal(brokenAccepts, 1);
    await new Promise<void>((resolve) => brokenSocketServer.close(() => resolve()));
    await unlink(socketPath).catch(() => {});

    // 3. Real managed control socket recovers, but stdio still has an active loaded thread -> MUST NOT switch
    await writeFile(stateFile, JSON.stringify({ loaded: ['t1'], status: 'active', delayMs: 0 }));
    daemonServer = await startControlSocketServer(liveSockTarget, home, (m) => daemonCalls.push(m));
    await symlink(liveSockTarget, socketPath);
    await sleep(140);
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');
    assert.deepEqual(daemonCalls, []);

    // 4. Thread is idle, but an in-flight lookup holds oldRpc across an async delay -> concurrent caller must NOT close oldRpc underneath it
    await writeFile(stateFile, JSON.stringify({ loaded: ['t1'], status: 'idle', delayMs: 320 }));
    const slowLookup = adapter.lookup('t1');
    await sleep(140);
    // Cooldown expired while slowLookup is still holding oldRpc: concurrent lookup must skip reattach.
    const overlappingLookup = adapter.lookup('t1');
    const [slowResult, overlapResult] = await Promise.all([slowLookup, overlappingLookup]);
    assert.equal(slowResult.title, 'from-stdio');
    assert.equal(overlapResult.title, 'from-stdio');
    assert.deepEqual(daemonCalls, []);

    // 5. Once completely idle, concurrent open() callers serialize through reattach and ALL land on the daemon without errors
    await writeFile(stateFile, JSON.stringify({ loaded: ['t1'], status: 'idle', delayMs: 0 }));
    await sleep(140);
    const [first, second] = await Promise.all([adapter.lookup('t1'), adapter.lookup('t1')]);
    assert.equal(first.title, 'from-daemon');
    assert.equal(second.title, 'from-daemon');
    assert.deepEqual(daemonCalls, ['initialize', 'thread/read', 'thread/read']);

    // Verify observer re-bound to the recovered daemon and delivers live notifications
    observedEvents.length = 0;
    daemonServer.broadcast({ method: 'thread/name/updated', params: { threadId: 't1' } });
    await sleep(30);
    assert.ok(
      observedEvents.some((e) => e.nativeId === 't1'),
      'observer must rebind to the recovered control socket',
    );

    // Wait briefly for old stdio child to exit after SIGTERM
    let exited = false;
    for (let i = 0; i < 40; i++) {
      try {
        if ((await readFile(stdioExited, 'utf8')) === 'exited') {
          exited = true;
          break;
        }
      } catch {
        /* still exiting */
      }
      await sleep(25);
    }
    assert.equal(exited, true, 'fallback stdio child should be closed once reattached');

    // 6. Explicit endpoint='stdio://' never reattaches even when a healthy control socket exists
    daemonCalls.length = 0;
    assert.equal((await explicitStdio.lookup('t1')).title, 'from-stdio');
    await sleep(30);
    assert.equal((await explicitStdio.lookup('t1')).title, 'from-stdio');
    assert.deepEqual(daemonCalls, []);
  },
);

test(
  'zero probe cooldown terminates, aborted readQuota does not leak borrows, and readImage/readHtml block reattach until done',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-zero-cooldown-'));
    const sockDir = await mkdtemp(join('/tmp', 'cdx-'));
    const liveSockTarget = join(sockDir, 'live.sock');
    const controlDir = join(home, 'app-server-control');
    const socketPath = join(controlDir, 'app-server-control.sock');
    const stateFile = join(home, 'stdio-state.json');
    const executable = join(home, 'stdio-rpc.mjs');

    await writeFile(
      stateFile,
      JSON.stringify({ initDelayMs: 120, readDelayMs: 0, loaded: [], status: 'idle' }),
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
  const respond = () => {
    let result;
    if (method === 'initialize') result = { codexHome: home };
    else if (method === 'thread/loaded/list') result = { data: st.loaded, nextCursor: null };
    else {
      result = {
        thread: {
          id: 't1',
          cwd: home,
          status: { type: st.status },
          preview: 'from-stdio',
          updatedAt: 1700000000,
          turns: [],
        },
      };
    }
    writeSync(1, JSON.stringify({ id, result }) + '\\n');
  };
  if (method === 'initialize' && st.initDelayMs > 0) setTimeout(respond, st.initDelayMs);
  else if (method === 'thread/read' && st.readDelayMs > 0) setTimeout(respond, st.readDelayMs);
  else respond();
});`,
      { mode: 0o700 },
    );

    const daemonCalls: string[] = [];
    let daemonServer: Awaited<ReturnType<typeof startControlSocketServer>> | undefined;
    const adapter = createCodexAdapter({
      home,
      executable,
      controlSocketProbeCooldownMs: 0,
    });
    t.after(async () => {
      await adapter.close?.();
      await daemonServer?.close();
      await rm(sockDir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });

    // 1. Abort readQuota while open() is still awaiting initialize on fallback stdio://.
    // The detached open() finishes after readQuota's borrow scope exits and must NOT leak activeBorrows.
    const abortController = new AbortController();
    const quotaPromise = adapter.readQuota!({ mode: 'refresh', signal: abortController.signal });
    await sleep(25);
    abortController.abort(new Error('cancelled-before-open'));
    await assert.rejects(quotaPromise, /cancelled-before-open/);
    await sleep(160);

    // 2. With controlSocketProbeCooldownMs=0 and no control socket, open() must probe at most once and return.
    await writeFile(
      stateFile,
      JSON.stringify({ initDelayMs: 0, readDelayMs: 0, loaded: ['t1'], status: 'active' }),
    );
    assert.equal((await adapter.lookup('t1')).title, 'from-stdio');

    // 3. While readHtml and readImage are in flight on fallback stdio://, concurrent lookup must NOT reattach underneath them.
    await mkdir(controlDir, { recursive: true });
    daemonServer = await startControlSocketServer(liveSockTarget, home, (m) => daemonCalls.push(m));
    await writeFile(
      stateFile,
      JSON.stringify({ initDelayMs: 0, readDelayMs: 260, loaded: [], status: 'idle' }),
    );
    const htmlRead = adapter.readHtml!('t1', 'missing').catch((err: unknown) => err);
    const imageRead = adapter.readImage!('t1', 'missing').catch((err: unknown) => err);
    await sleep(40);
    await symlink(liveSockTarget, socketPath);
    const overlappingLookup = await adapter.lookup('t1');
    const [htmlErr, imageErr] = await Promise.all([htmlRead, imageRead]);
    assert.equal(overlappingLookup.title, 'from-stdio');
    assert.deepEqual(daemonCalls, []);
    assert.notEqual((htmlErr as { code?: string })?.code, 'codex_disconnected');
    assert.notEqual((imageErr as { code?: string })?.code, 'codex_disconnected');

    // 4. Once idle (proving neither aborted readQuota nor readHtml/readImage leaked borrows), next open() reattaches immediately.
    await writeFile(
      stateFile,
      JSON.stringify({ initDelayMs: 0, readDelayMs: 0, loaded: [], status: 'idle' }),
    );
    assert.equal((await adapter.lookup('t1')).title, 'from-daemon');
    assert.deepEqual(daemonCalls, ['initialize', 'thread/read']);
  },
);

test(
  'stale dead app-server-control.sock falls back transparently to stdio:// while explicit endpoint still fails closed',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-dead-sock-'));
    const sockBase = process.platform === 'win32' ? tmpdir() : '/tmp';
    const sockDir = await mkdtemp(join(sockBase, 'cdxd-'));
    const deadSockTarget = join(sockDir, 'stale.sock');
    const controlDir = join(home, 'app-server-control');
    const controlSock = join(controlDir, 'app-server-control.sock');
    const executable = join(home, 'stdio-fallback.mjs');
    await mkdir(controlDir, { recursive: true });
    t.after(async () => {
      await rm(sockDir, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    });

    // Create a genuine leftover Unix socket file with no listening server by SIGKILLing
    // a short-lived listener child (mirrors a crashed Codex Desktop process).
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `import('node:net').then(({ createServer }) => {
          const s = createServer();
          s.listen(${JSON.stringify(deadSockTarget)}, () => process.stdout.write('READY\\n'));
        });`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolveReady, rejectReady) => {
      holder.once('error', rejectReady);
      holder.stdout.once('data', () => resolveReady());
    });
    holder.kill('SIGKILL');
    await new Promise<void>((resolveExit) => holder.once('exit', () => resolveExit()));

    // Confirm the stale path really is a Unix socket on disk (causes ECONNREFUSED on connect).
    assert.equal((await stat(deadSockTarget)).isSocket(), true);
    await symlink(deadSockTarget, controlSock);

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  const result =
    method === 'initialize'
      ? { codexHome: home }
      : { thread: { id: 't1', cwd: home, status: { type: 'idle' }, preview: 'from-fallback-stdio', updatedAt: 1700000000 } };
  writeSync(1, JSON.stringify({ id, result }) + '\\n');
});`,
      { mode: 0o700 },
    );

    // 1. Auto-discovered dead control socket transparently falls back to stdio:// with fallbackStdio=true.
    let disconnectedCount = 0;
    const rpc = await connectCodex({ home, executable }, () => {
      disconnectedCount += 1;
    });
    assert.equal(rpc.fallbackStdio, true);
    assert.equal(
      disconnectedCount,
      0,
      'failed dead socket probe must not fire disconnected() before fallback',
    );
    const read = (await rpc.request('thread/read', { threadId: 't1', includeTurns: false })) as {
      thread: { preview: string };
    };
    assert.equal(read.thread.preview, 'from-fallback-stdio');
    await rpc.close?.();

    // 2. Adapter-level lookup also succeeds seamlessly without 503.
    const adapter = createCodexAdapter({ home, executable, controlSocketProbeCooldownMs: 60_000 });
    t.after(() => adapter.close?.());
    assert.equal((await adapter.lookup('t1')).title, 'from-fallback-stdio');

    // 3. Explicit endpoint still fails closed with 503 codex_unavailable (never silently falls back).
    await assert.rejects(
      () => connectCodex({ home, executable, endpoint: 'unix://' + deadSockTarget }, () => {}),
      { code: 'codex_unavailable', status: 503 },
    );
  },
);

test(
  'Codex transport evicts wedged RPC on local timeout without replaying writes so next connect succeeds',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-timeout-evict-'));
    const counterFile = join(home, 'run-count');
    const pidFile = join(home, 'wedged-pid');
    const writeLog = join(home, 'write-log');
    const executable = join(home, 'wedged-codex.mjs');
    t.after(() => rm(home, { recursive: true, force: true }));

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const home = process.env.CODEX_HOME;
const counterFile = ${JSON.stringify(counterFile)};
const pidFile = ${JSON.stringify(pidFile)};
const writeLog = ${JSON.stringify(writeLog)};
const run = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1;
writeFileSync(counterFile, String(run));
if (run === 1) writeFileSync(pidFile, String(process.pid));

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') {
    writeSync(1, JSON.stringify({ id, result: { codexHome: home } }) + '\\n');
    return;
  }
  if (method === 'turn/start') {
    appendFileSync(writeLog, run + ':turn/start\\n');
    // Wedge silently on write timeout test (run 3).
    if (run === 3) return;
  }
  if (run === 1 && method === 'model/list') {
    // Wedge silently on run 1 without exiting.
    setInterval(() => {}, 10_000);
    return;
  }
  if (method === 'model/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [], nextCursor: null } }) + '\\n');
  }
});`,
      { mode: 0o700 },
    );

    // 1. Run 1 wedges on model/list -> rejects 504 codex_timeout, fires disconnected(), kills child.
    let disconnects1 = 0;
    const rpc1 = await connectCodex(
      { home, executable, endpoint: 'stdio://', requestTimeoutMs: 120 },
      () => {
        disconnects1 += 1;
      },
    );
    t.after(() => rpc1.close?.());

    await assert.rejects(() => rpc1.request('model/list', { includeHidden: false, limit: 100 }), {
      code: 'codex_timeout',
      status: 504,
    });
    assert.equal(disconnects1, 1, 'wedged transport must trigger disconnected() for pool eviction');

    const wedgedPid = Number(await readFile(pidFile, 'utf8'));
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(wedgedPid, 0);
        await sleep(30);
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, 'evicted wedged codex child must exit');

    // 2. Run 2 reconnects cleanly and succeeds immediately.
    const rpc2 = await connectCodex(
      { home, executable, endpoint: 'stdio://', requestTimeoutMs: 1_000 },
      () => {},
    );
    t.after(() => rpc2.close?.());
    const models = (await rpc2.request('model/list', { includeHidden: false, limit: 100 })) as {
      data: unknown[];
    };
    assert.deepEqual(models.data, []);

    // 3. Write timeout (turn/start) returns 502 delivery_unknown, NEVER replays, and evicts after 2 silent timeouts.
    let disconnects3 = 0;
    const rpc3 = await connectCodex(
      { home, executable, endpoint: 'stdio://', requestTimeoutMs: 120 },
      () => {
        disconnects3 += 1;
      },
    );
    t.after(() => rpc3.close?.());
    await assert.rejects(() => rpc3.request('turn/start', { threadId: 't1', input: [] }), {
      code: 'delivery_unknown',
      status: 502,
    });
    assert.deepEqual((await readFile(writeLog, 'utf8')).trim().split('\n'), ['3:turn/start']);
    assert.equal(disconnects3, 0, 'single write timeout does not prematurely kill transport');
    await assert.rejects(() => rpc3.request('turn/start', { threadId: 't1', input: [] }), {
      code: 'delivery_unknown',
      status: 502,
    });
    assert.equal(disconnects3, 1, 'consecutive silent timeouts evict wedged transport');
  },
);

test(
  'Codex transport does not evict on abandoned slow thread/list with in-flight turn/start or concurrent slow reads during streaming',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-timeout-r1-guards-'));
    const executable = join(home, 'streaming-codex.mjs');
    t.after(() => rm(home, { recursive: true, force: true }));

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const home = process.env.CODEX_HOME;
let streamTimer;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') {
    writeSync(1, JSON.stringify({ id, result: { codexHome: home } }) + '\\n');
    return;
  }
  if (method === 'thread/list') {
    // Slow disk-walk scan that exceeds requestTimeoutMs (simulates abandoned reconcile walk).
    return;
  }
  if (method === 'turn/start') {
    // Healthy turn/start arrives shortly before thread/list times out and replies cleanly.
    setTimeout(() => {
      writeSync(1, JSON.stringify({ id, result: { turn: { id: 'turn-ok' } } }) + '\\n');
    }, 100);
    return;
  }
  if (method === 'stream/begin') {
    streamTimer = setInterval(() => {
      writeSync(
        1,
        JSON.stringify({
          method: 'item/agentMessage/delta',
          params: { threadId: 't1', turnId: 'turn-ok', delta: 'x' },
        }) + '\\n',
      );
    }, 20);
    writeSync(1, JSON.stringify({ id, result: { started: true } }) + '\\n');
    return;
  }
  if (method === 'stream/end') {
    clearInterval(streamTimer);
    writeSync(1, JSON.stringify({ id, result: { stopped: true } }) + '\\n');
    return;
  }
  if (method === 'thread/read') {
    // Slow reads during streaming hit local timeout.
    return;
  }
  if (method === 'model/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [], nextCursor: null } }) + '\\n');
  }
});`,
      { mode: 0o700 },
    );

    let disconnects = 0;
    const rpc = await connectCodex(
      { home, executable, endpoint: 'stdio://', requestTimeoutMs: 140 },
      () => {
        disconnects += 1;
      },
    );
    t.after(() => rpc.close?.());

    // 1. Slow thread/list started first, then healthy turn/start is submitted before thread/list
    //    times out: thread/list times out with 504, transport stays intact, turn/start succeeds!
    const slowList = rpc.request('thread/list', { limit: 100 });
    await sleep(80);
    const healthyTurn = rpc.request('turn/start', { threadId: 't1', input: [] });
    await assert.rejects(() => slowList, { code: 'codex_timeout', status: 504 });
    assert.equal(
      disconnects,
      0,
      'abandoned thread/list timeout must not tear down in-flight turn/start',
    );
    assert.deepEqual(await healthyTurn, { turn: { id: 'turn-ok' } });

    // 2. Even standalone single slow thread/list timeout does not evict a healthy process.
    await assert.rejects(() => rpc.request('thread/list', { limit: 100 }), {
      code: 'codex_timeout',
      status: 504,
    });
    assert.equal(disconnects, 0, 'single slow thread/list timeout must not evict');

    // 3. During active item/agentMessage/delta streaming, concurrent and sequential slow
    //    thread/read timeouts must NEVER evict the healthy transport.
    await rpc.request('stream/begin', {});
    await sleep(30);
    const concurrentReads = await Promise.allSettled([
      rpc.request('thread/read', { threadId: 't1', includeTurns: false }),
      rpc.request('thread/read', { threadId: 't1', includeTurns: false }),
    ]);
    for (const res of concurrentReads) {
      assert.equal(res.status, 'rejected');
      assert.equal((res.reason as { code?: string }).code, 'codex_timeout');
    }
    await assert.rejects(
      () => rpc.request('thread/read', { threadId: 't1', includeTurns: false }),
      {
        code: 'codex_timeout',
        status: 504,
      },
    );
    assert.equal(
      disconnects,
      0,
      'streaming deltas must prevent read timeouts from evicting transport',
    );
    await rpc.request('stream/end', {});
    assert.deepEqual(await rpc.request('model/list', { includeHidden: false, limit: 100 }), {
      data: [],
      nextCursor: null,
    });
  },
);

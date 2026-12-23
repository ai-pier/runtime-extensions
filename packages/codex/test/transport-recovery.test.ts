import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { createCodexAdapter } from '../src/index.ts';
import { sanitizeCodexChildEnv } from '../src/transport.ts';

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

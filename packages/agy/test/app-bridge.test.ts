import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyAppBridgeClient } from '../src/app-bridge.ts';

async function withSocketServer(
  t: { after: (fn: () => void) => void },
  handle: (socket: import('node:net').Socket) => void,
) {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'ab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, 'b.sock');
  const server: Server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return socketPath;
}

test('post-write socket reset is classified delivery_unknown, not a retryable bridge error', async (t) => {
  const socketPath = await withSocketServer(t, (socket) => {
    socket.once('data', () => socket.destroy());
  });
  const bridge = createAgyAppBridgeClient(socketPath);
  await assert.rejects(
    () => bridge.send({ conversationId: 'c1', text: 'hello' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'delivery_unknown');
      assert.equal((error as { status?: number }).status, 502);
      return true;
    },
  );
});

test('create after write with no response is also delivery_unknown', async (t) => {
  const socketPath = await withSocketServer(t, (socket) => {
    socket.once('data', () => socket.destroy());
  });
  const bridge = createAgyAppBridgeClient(socketPath);
  await assert.rejects(() => bridge.create({ text: 'new' }), { code: 'delivery_unknown' });
});

test('pre-write missing socket keeps the read-only availability classification', async (t) => {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'abm-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = createAgyAppBridgeClient(join(root, 'a.sock'));
  await assert.rejects(() => bridge.send({ conversationId: 'c1', text: 'hello' }), {
    code: 'session_read_only',
    status: 409,
  });
});

test('concurrent non-force health probes coalesce into a single UDS round-trip', async (t) => {
  let connections = 0;
  const socketPath = await withSocketServer(t, (socket) => {
    connections += 1;
    socket.once('data', () => {
      setTimeout(() => {
        socket.end(
          JSON.stringify({
            ok: true,
            protocolVersion: 1,
            canSend: true,
            canCreate: false,
          }) + '\n',
        );
      }, 25);
    });
  });

  const bridge = createAgyAppBridgeClient(socketPath);
  const [a, b, c] = await Promise.all([bridge.health(), bridge.health(), bridge.health()]);
  assert.equal(connections, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(a?.canSend, true);

  // Subsequent non-force probe hits short cache without opening a socket.
  const cached = await bridge.health();
  assert.equal(connections, 1);
  assert.deepEqual(cached, a);

  // Explicit force=true bypasses cache and performs a fresh probe.
  const forced = await bridge.health(true);
  assert.equal(connections, 2);
  assert.equal(forced?.canSend, true);
});

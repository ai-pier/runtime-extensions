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
  const root = await mkdtemp(join(tmpdir(), 'agy-bridge-'));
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
  const root = await mkdtemp(join(tmpdir(), 'agy-bridge-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = createAgyAppBridgeClient(join(root, 'absent.sock'));
  await assert.rejects(() => bridge.send({ conversationId: 'c1', text: 'hello' }), {
    code: 'session_read_only',
    status: 409,
  });
});

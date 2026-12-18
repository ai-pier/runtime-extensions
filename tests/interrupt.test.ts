import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildServer } from '../apps/daemon/src/server.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import type { Detail } from '../packages/core/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createCodexAdapter } from '../packages/codex/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

test('interrupt targets the displayed native turn, serializes with other writes and replays exactly once across restarts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-interrupt-'));
  const nativeId = randomUUID();
  let current = 'one';
  let owns = true;
  let loseReceipt = false;
  const dispatched: string[] = [];
  let server: ReturnType<typeof buildServer> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function boot(visible = true) {
    const adapter = createCodexAdapter({
      rpc: {
        async request(method, params) {
          const header = {
            id: nativeId,
            cwd: directory,
            updatedAt: 1,
            preview: 'interrupt target',
            status: { type: 'active' },
          };
          if (method === 'thread/list') return { data: [header] };
          if (method === 'thread/read')
            return {
              thread: { ...header, turns: [{ id: current, status: 'inProgress', items: [] }] },
            };
          if (method === 'thread/loaded/list') return { data: owns ? [nativeId] : [] };
          if (method === 'turn/interrupt') {
            assert.equal(params.threadId, nativeId);
            assert.equal(params.turnId, current);
            dispatched.push(current);
            if (loseReceipt) throw new PierError('delivery_unknown', 'receipt lost', 502);
            return {};
          }
          throw Error('unexpected native method: ' + method);
        },
      },
    });
    const journal = new SendJournal(directory);
    server = buildServer({
      journal,
      service: new PierService([{ source: 'same-profile', adapter }], () => visible),
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    return new PierClient({ baseUrl, token: journal.token });
  }
  const client = await boot();
  const id = (await client.list()).sessions[0].id;
  const original = await client.read(id);
  assert.equal(original.interruptibleTurnId, 'one');
  current = 'two';
  const stale = randomUUID();
  await assert.rejects(client.interrupt(id, original.interruptibleTurnId!, stale), {
    code: 'turn_changed',
  });
  assert.equal((await client.operation(stale)).state, 'failed');
  assert.deepEqual(dispatched, []);
  owns = false;
  assert.equal((await client.read(id)).interruptibleTurnId, undefined);
  await assert.rejects(client.interrupt(id, 'two', randomUUID()), { code: 'turn_changed' });
  assert.deepEqual(dispatched, []);
  owns = true;
  const key = randomUUID();
  const receipt = await client.interrupt(id, 'two', key);
  assert.deepEqual(receipt, { nativeId, turnId: 'two' });
  const operation = await client.operation(key);
  assert.equal(operation.kind, 'interrupt');
  assert.equal(operation.state, 'completed');
  current = 'three';
  await server!.close();
  server = undefined;
  const reopened = await boot();
  assert.deepEqual(await reopened.interrupt(id, 'two', key), receipt);
  await assert.rejects(reopened.interrupt(id, 'three', key), { code: 'request_conflict' });
  await assert.rejects(reopened.send(id, 'two', key), { code: 'request_conflict' });
  assert.deepEqual(dispatched, ['two']);
  loseReceipt = true;
  const unknown = randomUUID();
  await assert.rejects(reopened.interrupt(id, 'three', unknown), { code: 'delivery_unknown' });
  await assert.rejects(reopened.interrupt(id, 'three', unknown), { code: 'delivery_unknown' });
  assert.equal((await reopened.operation(unknown)).state, 'unknown');
  assert.deepEqual(dispatched, ['two', 'three']);
  await server!.close();
  server = undefined;
  const restricted = await boot(false);
  await assert.rejects(restricted.interrupt(id, 'two', key), { status: 404 });
  assert.deepEqual(dispatched, ['two', 'three']);
});

test('changing the native interruptible turn while access and activity stay the same publishes a capability event', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-interrupt-events-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const detail: Detail = {
    acceptsImages: false,
    session: {
      id: 'codex.test.native',
      agent: 'codex',
      nativeId: 'native',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      title: 'fixture',
      activity: { state: 'running' },
    },
    messages: [],
    access: { mode: 'reply' },
    interruptibleTurnId: 'first',
  };
  store.catalog({ sessions: [detail.session], issues: [] }, () => true, ['codex']);
  store.detail(detail);
  const before = store.bounds().last;
  store.detail({ ...detail, interruptibleTurnId: 'second' });
  store.detail({ ...detail, interruptibleTurnId: 'second' });
  store.detail({ ...detail, interruptibleTurnId: undefined });
  assert.deepEqual(
    store.page(before).map((row) => row.event.type),
    ['session.capabilities', 'session.capabilities'],
  );
});

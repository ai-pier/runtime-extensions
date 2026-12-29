import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import extension from '../src/extension.ts';
import { createPiAdapter, type PiAdapter, type PiRpc } from '../src/index.ts';
import { mockPi } from './mock-pi.ts';

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error('Expected Pi state was not observed');
}

async function setup(t: TestContext) {
  const mock = await mockPi();
  const adapters: PiAdapter[] = [];
  const create = (extra: Partial<Parameters<typeof createPiAdapter>[0]> = {}) => {
    const adapter = createPiAdapter({
      ...mock.options,
      authorizeResume: async () => true,
      ...extra,
    });
    adapters.push(adapter);
    return adapter;
  };
  t.after(async () => {
    try {
      for (const adapter of adapters) await adapter.close!();
    } finally {
      await mock.close();
    }
  });
  return { mock, create };
}

test('Pi extension declares broker hosting, reports canConfigureReply and replySelection while idle and running, and switches thinking level mid-conversation', async (t) => {
  assert.equal(extension.hosting, 'broker');
  const { mock, create } = await setup(t);
  const adapter = create();

  const created = await adapter.create!(mock.cwd, 'First prompt', [], {
    model: 'example/mock-model',
    effort: 'low',
  });
  const idleDetail = await adapter.read(created.nativeId);
  assert.equal(idleDetail.canConfigureReply, true);
  assert.deepEqual(idleDetail.replySelection, {
    model: 'example/mock-model',
    effort: 'low',
  });

  const idleModels = await adapter.replyModels!(created.nativeId);
  assert.deepEqual(idleModels.current, {
    model: 'example/mock-model',
    effort: 'low',
  });

  // Invalid effort fails closed without killing the healthy owned writer
  await assert.rejects(
    adapter.send(created.nativeId, 'invalid effort', [], { effort: 'ultra-invalid' }),
    { code: 'reply_settings_invalid', status: 409 },
  );
  assert.equal((await adapter.read(created.nativeId)).access.mode, 'reply');

  // Switch effort mid-conversation on persistent owned RPC process
  const second = await adapter.send(created.nativeId, 'Raise effort', [], { effort: 'high' });
  assert.equal(second.nativeId, created.nativeId);
  const afterSwitch = await adapter.read(created.nativeId);
  assert.equal(afterSwitch.canConfigureReply, true);
  assert.deepEqual(afterSwitch.replySelection, {
    model: 'example/mock-model',
    effort: 'high',
  });

  // While a turn is running, canConfigureReply stays true and replySelection + replyModels remain available
  const runningTurn = adapter.send(created.nativeId, 'wait');
  const turnId = await until(
    async () => (await adapter.read(created.nativeId)).interruptibleTurnId,
  );
  const runningDetail = await adapter.read(created.nativeId);
  assert.equal(runningDetail.canConfigureReply, true);
  assert.equal(runningDetail.interruptibleTurnId, turnId);
  assert.deepEqual(runningDetail.replySelection, {
    model: 'example/mock-model',
    effort: 'high',
  });
  const runningModels = await adapter.replyModels!(created.nativeId);
  assert.deepEqual(runningModels.current, {
    model: 'example/mock-model',
    effort: 'high',
  });

  await adapter.interrupt!(created.nativeId, turnId);
  await runningTurn;
});

test('Pi cleanly restarts persistent RPC process when live set_thinking_level fails mid-conversation', async (t) => {
  const { mock, create } = await setup(t);
  const { connectPi } = await import('../src/rpc.ts');
  let connectCount = 0;
  let failOnce = true;

  const adapter = create({
    connect: async (opts) => {
      const inner: PiRpc = await connectPi(opts);
      connectCount += 1;
      const attempt = connectCount;
      return {
        get cleanlyClosed() {
          return inner.cleanlyClosed;
        },
        observe: (listener) => inner.observe(listener),
        respond: (id, fields) => inner.respond(id, fields),
        close: () => inner.close(),
        async request(type, fields) {
          if (
            attempt === 1 &&
            type === 'set_thinking_level' &&
            fields?.level === 'high' &&
            failOnce
          ) {
            failOnce = false;
            throw new PierError('pi_command_failed', 'Live thinking level switch refused.', 502);
          }
          return inner.request(type, fields);
        },
      };
    },
  });

  const created = await adapter.create!(mock.cwd, 'Initial', [], { effort: 'low' });
  assert.equal(connectCount, 1);

  await adapter.send(created.nativeId, 'Switch after restart', [], { effort: 'high' });
  assert.equal(connectCount, 2, 'adapter must reopen Pi session when live switch fails');
  const detail = await adapter.read(created.nativeId);
  assert.equal(detail.canConfigureReply, true);
  assert.deepEqual(detail.replySelection, {
    model: 'example/mock-model',
    effort: 'high',
  });
});

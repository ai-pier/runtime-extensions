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

  // Invalid effort or unsupported serviceTier fails closed without killing the healthy owned writer (P1-04)
  await assert.rejects(
    adapter.send(created.nativeId, 'invalid effort', [], { effort: 'ultra-invalid' }),
    { code: 'reply_settings_invalid', status: 409 },
  );
  for (const tier of ['priority', '']) {
    await assert.rejects(
      adapter.send(created.nativeId, 'unsupported tier', [], {
        serviceTier: tier,
      } as unknown as Record<string, unknown>),
      { code: 'reply_settings_unavailable', status: 409 },
    );
  }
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

test('Pi rejects unsupported serviceTier before any RPC, session creation, or ownership writes (R2 P1-04)', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { mock, create } = await setup(t);
  const adapter = create();

  const countActiveWriters = () => {
    const db = new DatabaseSync(join(mock.stateDir, 'pi-ownership.sqlite'));
    try {
      const row = db
        .prepare("SELECT count(*) AS count FROM writers WHERE state='active'")
        .get() as {
        count: number;
      };
      return row.count;
    } finally {
      db.close();
    }
  };

  // Seed one released cold session so cold send & fork paths are also exercised
  const seeded = await adapter.create!(mock.cwd, 'Seed session');
  await adapter.close!();
  const coldAdapter = create();

  const commandsBefore = (await mock.commands()).length;
  const sessionsBefore = (await coldAdapter.list()).length;
  const activeWritersBefore = countActiveWriters();

  for (const rawTier of ['fast', '', null, false]) {
    const badSettings = { serviceTier: rawTier } as unknown as Record<string, unknown>;
    await assert.rejects(coldAdapter.create!(mock.cwd, 'bad create', [], badSettings), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
    await assert.rejects(coldAdapter.send(seeded.nativeId, 'bad cold send', [], badSettings), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
    await assert.rejects(coldAdapter.fork!(seeded.nativeId, { settings: badSettings }), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
    await assert.rejects(
      coldAdapter.fork!(seeded.nativeId, { text: 'bad fork with text', settings: badSettings }),
      { code: 'reply_settings_unavailable', status: 409 },
    );
  }

  assert.equal((await mock.commands()).length, commandsBefore, 'must not spawn or call any RPC');
  assert.equal((await coldAdapter.list()).length, sessionsBefore, 'must not create any session');
  assert.equal(countActiveWriters(), activeWritersBefore, 'must not write active ownership rows');
});

test('Pi fails closed immediately on 1st ACK mismatch with 0 reopens and 0 prompts (R2 P1-08)', async (t) => {
  const { mock, create } = await setup(t);
  const { connectPi } = await import('../src/rpc.ts');
  let connectCount = 0;
  let setThinkingCalls = 0;
  let promptCalls = 0;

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
          if (type === 'set_thinking_level' && fields?.level === 'high') {
            setThinkingCalls += 1;
            // Attempt 1 silently ACKs stale level, whereas attempt 2 WOULD succeed if reopened
            if (attempt === 1) return { level: 'low' };
          }
          if (type === 'prompt') promptCalls += 1;
          return inner.request(type, fields);
        },
      };
    },
  });

  const created = await adapter.create!(mock.cwd, 'Initial', [], { effort: 'low' });
  assert.equal(connectCount, 1);
  assert.equal(promptCalls, 1);

  await assert.rejects(adapter.send(created.nativeId, 'Must not send', [], { effort: 'high' }), {
    code: 'reply_settings_mismatch',
    status: 409,
  });
  assert.equal(connectCount, 1, 'reply_settings_mismatch must never reopen Pi process');
  assert.equal(setThinkingCalls, 1, 'reply_settings_mismatch must never retry set_thinking_level');
  assert.equal(promptCalls, 1, 'silent ACK mismatch must never dispatch prompt');
});

test('Pi releases durable ownership after clean pre-prompt reopen failure on RPC error (P1-09)', async (t) => {
  const { mock, create } = await setup(t);
  const { connectPi } = await import('../src/rpc.ts');
  let connectCount = 0;
  let promptCalls = 0;

  const adapter = create({
    connect: async (opts) => {
      const inner: PiRpc = await connectPi(opts);
      connectCount += 1;
      return {
        get cleanlyClosed() {
          return inner.cleanlyClosed;
        },
        observe: (listener) => inner.observe(listener),
        respond: (id, fields) => inner.respond(id, fields),
        close: () => inner.close(),
        async request(type, fields) {
          if (type === 'set_thinking_level' && fields?.level === 'high') {
            throw new PierError('pi_command_failed', 'RPC refused thinking switch.', 502);
          }
          if (type === 'prompt') promptCalls += 1;
          return inner.request(type, fields);
        },
      };
    },
  });

  const created = await adapter.create!(mock.cwd, 'Initial', [], { effort: 'low' });
  assert.equal(connectCount, 1);
  assert.equal(promptCalls, 1);

  await assert.rejects(
    adapter.send(created.nativeId, 'Fails before prompt across reopen', [], { effort: 'high' }),
    { code: 'pi_command_failed' },
  );
  assert.equal(connectCount, 2, 'RPC command failure retries once on reopened session');
  assert.equal(promptCalls, 1, 'failed reopen config must never dispatch prompt');

  // Both initial and reopened processes exited cleanly before prompt -> fresh adapter reacquires ownership!
  const freshAdapter = create();
  const recovered = await freshAdapter.send(created.nativeId, 'Recovered on fresh adapter');
  assert.equal(recovered.nativeId, created.nativeId);
});

test('Pi cold read folds latest assistant model chronologically after model switches (P1-10)', async (t) => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { mock, create } = await setup(t);

  const sessionFolder = join(mock.sessionDir, '--encoded-dir--');
  await mkdir(sessionFolder, { recursive: true });
  const rawId = 'pi-cold-fold-1';
  const sessionFile = join(sessionFolder, `${rawId}.jsonl`);
  const t0 = '2026-12-29T10:00:00.000Z';
  const t1 = '2026-12-29T10:01:00.000Z';
  const t2 = '2026-12-29T10:02:00.000Z';
  await writeFile(
    sessionFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: rawId, timestamp: t0, cwd: mock.cwd }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: t0,
        message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: t0,
        message: {
          role: 'assistant',
          provider: 'example',
          model: 'model-old',
          content: [{ type: 'text', text: 'old reply' }],
          stopReason: 'stop',
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        timestamp: t1,
        message: { role: 'user', content: [{ type: 'text', text: 'second' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: t2,
        message: {
          role: 'assistant',
          provider: 'example',
          model: 'model-new',
          content: [{ type: 'text', text: 'new reply' }],
          stopReason: 'stop',
        },
      }),
    ].join('\n') + '\n',
  );

  const reader = create();
  const listed = await reader.list();
  const target = listed.find((item) => item.nativeId.includes(rawId) || item.title === 'first');
  assert.ok(target);
  const coldDetail = await reader.read(target.nativeId);
  assert.equal(coldDetail.lastReplyModel, 'model-new');
  assert.equal(coldDetail.replySelection?.model, 'example/model-new');
});

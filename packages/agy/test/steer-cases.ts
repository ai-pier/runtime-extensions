import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PierError, type NativeChange } from '@ai-pier/core';
import { createAgyAdapter, type AgyOptions } from '../src/index.ts';
import { diagnostics } from '../src/session.ts';
import { mockRpc } from './mock-rpc.ts';

async function runningTurn(
  t: TestContext,
  checkWriters: AgyOptions['checkWriters'] = async () => new Set(),
  admit = true,
) {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const prompts: Array<{
    text: string;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];
  const progress = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Working' } },
    },
  };
  const { rpc, emit, notifications, calls } = mockRpc((method) =>
    method === 'session/new' ? { sessionId } : {},
  );
  // Return the controlled promise directly, as the stdio transport does.
  const request = rpc.request;
  rpc.request = (method, params = {}) => {
    if (method !== 'session/prompt') return request(method, params);
    if (!prompts.length && admit) emit(progress);
    const [{ text }] = params.prompt as { text: string }[];
    return new Promise((resolve, reject) => prompts.push({ text, resolve, reject }));
  };
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters,
  });
  t.after(() => adapter.close!());
  const events: NativeChange[] = [];
  t.after(await adapter.observe!((e) => events.push(e)));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const initial = adapter.create!(profile, 'Start', [], undefined, { requestId: randomUUID() });
  if (admit) await initial;
  else await t.waitFor(() => assert.ok(prompts[0]));
  const read = () => adapter.read(sessionId);
  const turnId = (await read()).steerableTurnId!;
  assert.ok(turnId);
  const steer = (text: string) =>
    adapter.send(sessionId, text, [], undefined, {
      requestId: randomUUID(),
      delivery: { mode: 'steer', turnId },
    });
  const persist = async (...inputs: string[]) => {
    const logs = join(profile, 'brain', sessionId, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    const rows = ['Start', ...inputs].map((content, step_index) =>
      JSON.stringify({ type: 'USER_INPUT', step_index, content }),
    );
    await writeFile(join(logs, 'transcript_full.jsonl'), rows.join('\n') + '\n');
  };
  const chunk = (text: string) =>
    emit({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'M',
          content: { type: 'text', text },
        },
      },
    });
  const terminal = () =>
    events.flatMap((e) =>
      e.transition && e.transition.type !== 'turn.started' ? [e.transition] : [],
    );
  return {
    initial,
    chunk,
    adapter,
    sessionId,
    turnId,
    prompts,
    steer,
    persist,
    read,
    terminal,
    emit,
    progress,
    notifications,
    calls,
    events,
  };
}

test('overlapping steers wait for admission despite live updates, then cancel only prompt 3', async (t) => {
  const {
    adapter,
    sessionId,
    turnId,
    prompts,
    steer,
    persist,
    read,
    terminal,
    emit,
    progress,
    notifications,
  } = await runningTurn(t);
  let admitted = false;
  const second = steer('Second').then((receipt) => {
    admitted = true;
    return receipt;
  });
  await t.waitFor(() => assert.ok(prompts[1]));
  prompts[0].resolve({ stopReason: 'end_turn' });
  const third = steer('Third');
  emit(progress);
  t.mock.timers.tick(179);
  assert.equal((await read()).steerableTurnId, turnId);
  assert.equal(admitted, false);
  assert.deepEqual(
    prompts.map((p) => p.text),
    ['Start', 'Second'],
  );
  t.mock.timers.tick(1);
  const receipt2 = await second;
  await t.waitFor(() => assert.ok(prompts[2]));
  assert.equal(prompts[2].text, 'Third');
  prompts[1].resolve({ stopReason: 'end_turn' });
  t.mock.timers.tick(180);
  const receipt3 = await third;
  assert.deepEqual(terminal(), []);
  await persist('Second', 'Third');
  const active = await read();
  assert.equal(active.interruptibleTurnId, turnId);
  assert.deepEqual(
    active.messages.slice(1).map((m) => m.sourceMessageId),
    [receipt2.clientMessageId, receipt3.clientMessageId],
  );
  await adapter.interrupt!(sessionId, turnId);
  assert.deepEqual(notifications, [{ method: 'session/cancel', params: { sessionId } }]);
  prompts[2].resolve({ stopReason: 'cancelled' });
  await t.waitFor(() =>
    assert.deepEqual(terminal(), [{ type: 'turn.interrupted', turnId: 'turn-2' }]),
  );
  assert.equal((await read()).session.activity?.state, 'idle');
});

test('protocol rejection keeps the previous prompt and its original history boundary', async (t) => {
  const { prompts, steer, persist, read, turnId, terminal, emit, progress } = await runningTurn(t);
  const sent = steer('Rejected');
  await t.waitFor(() => assert.ok(prompts[1]));
  emit(progress);
  await setImmediate();
  const error = new PierError('invalid_request', 'Invalid params (-32602)', 400);
  prompts[1].reject(error);
  await assert.rejects(sent, (e) => e === error);
  assert.equal((await read()).steerableTurnId, turnId);
  await persist('Rejected');
  prompts[0].resolve({ stopReason: 'end_turn' });
  await t.waitFor(() =>
    assert.deepEqual(terminal(), [{ type: 'turn.completed', turnId: 'turn-0' }]),
  );
  assert.equal((await read()).messages.at(-1)?.sourceMessageId, 'step-1');
});

for (const type of ['turn.completed', 'turn.failed'] as const) {
  test(`steer rejection replays a concurrent ${type} from the previous owner`, async (t) => {
    const { prompts, steer, read, turnId, terminal } = await runningTurn(t);
    const sent = steer('Rejected');
    await t.waitFor(() => assert.ok(prompts[1]));
    if (type === 'turn.completed') prompts[0].resolve({ stopReason: 'end_turn' });
    else prompts[0].reject(new Error('Previous prompt failed'));
    await setImmediate();
    assert.equal((await read()).steerableTurnId, turnId);
    const error = new PierError('agy_protocol', 'Waiting for an answer (-32603)', 502);
    prompts[1].reject(error);
    await assert.rejects(sent, (e) => e === error);
    assert.deepEqual(terminal(), [{ type, turnId }]);
    assert.equal((await read()).session.activity?.state, 'idle');
  });
}

test('disconnect during admission leaves the unconfirmed steer out of persisted history', async (t) => {
  const { prompts, steer, persist, read, emit, terminal } = await runningTurn(t);
  await persist('Unconfirmed');
  const sent = steer('Unconfirmed');
  await t.waitFor(() => assert.ok(prompts[1]));
  const error = new PierError('agy_disconnected', 'Disconnected', 503);
  prompts[0].reject(error);
  prompts[1].reject(error);
  emit(null);
  await assert.rejects(sent, { code: 'delivery_unknown', status: 502 });
  await t.waitFor(() => assert.deepEqual(terminal(), [{ type: 'turn.failed', turnId: 'turn-0' }]));
  assert.equal((await read()).messages.at(-1)?.sourceMessageId, 'step-1');
});

for (const stopReason of ['end_turn', 'cancelled']) {
  test(`immediate steer ${stopReason} records the input before resolving the terminal turn`, async (t) => {
    const { prompts, steer, persist, read, terminal } = await runningTurn(t);
    await persist('Quick');
    const sent = steer('Quick');
    await t.waitFor(() => assert.ok(prompts[1]));
    prompts[0].resolve({ stopReason: 'end_turn' });
    prompts[1].resolve({ stopReason });
    const receipt = await sent;
    const type = stopReason === 'end_turn' ? 'turn.completed' : 'turn.interrupted';
    assert.deepEqual(terminal(), [{ type, turnId: 'turn-1' }]);
    assert.equal((await read()).messages.at(-1)?.sourceMessageId, receipt.clientMessageId);
  });
}

test('three concurrent steers acquire writer checks and prompts in call order', async (t) => {
  let checks = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let block = false;
  const { prompts, steer } = await runningTurn(t, async () => {
    if (block && ++checks === 1) await gate;
    return new Set();
  });
  block = true;
  const pending = ['A', 'B', 'C'].map(steer);
  await setImmediate();
  assert.equal(checks, 1);
  release();
  for (const [index, sent] of pending.entries()) {
    await t.waitFor(() => assert.ok(prompts[index + 1]));
    prompts[index].resolve({ stopReason: 'end_turn' });
    t.mock.timers.tick(180);
    await sent;
  }
  assert.equal(checks, 3);
  assert.deepEqual(
    prompts.map((p) => p.text),
    ['Start', 'A', 'B', 'C'],
  );
  prompts[3].resolve({ stopReason: 'end_turn' });
});

test('a queued steer observes a new external writer before sending its prompt', async (t) => {
  let locked = false;
  const { prompts, steer } = await runningTurn(t, async (_, ids) => new Set(locked ? ids : []));
  const first = steer('First');
  await t.waitFor(() => assert.ok(prompts[1]));
  const queued = steer('Queued');
  await setImmediate();
  locked = true;
  prompts[0].resolve({ stopReason: 'end_turn' });
  t.mock.timers.tick(180);
  await first;
  await assert.rejects(queued, { code: 'session_read_only' });
  assert.equal(prompts.length, 2);
  prompts[1].resolve({ stopReason: 'end_turn' });
});

test('queued steers recheck pending questions and turn completion', async (t) => {
  const { prompts, steer, emit, sessionId, adapter, read } = await runningTurn(t);
  const first = steer('First');
  await t.waitFor(() => assert.ok(prompts[1]));
  const blocked = steer('While asking');
  prompts[0].resolve({ stopReason: 'end_turn' });
  emit({
    id: 'question',
    method: 'elicitation/create',
    params: {
      sessionId,
      mode: 'form',
      message: 'Destination?',
      requestedSchema: { type: 'object', properties: { city: { type: 'string' } } },
    },
  });
  t.mock.timers.tick(180);
  await first;
  await assert.rejects(blocked, { code: 'session_read_only' });
  const { key } = (await read()).pendingQuestions![0];
  await adapter.answerQuestion!(sessionId, { key, action: 'skip' }, randomUUID());

  const last = steer('Last');
  const stale = steer('Too late');
  await t.waitFor(() => assert.ok(prompts[2]));
  prompts[1].resolve({ stopReason: 'end_turn' });
  prompts[2].resolve({ stopReason: 'end_turn' });
  await last;
  await assert.rejects(stale, { code: 'turn_changed' });
  assert.deepEqual(
    prompts.map((p) => p.text),
    ['Start', 'First', 'Last'],
  );
});

test('a late error from a detached prompt cannot fail its successor', async (t) => {
  const { prompts, steer, read, turnId, terminal } = await runningTurn(t);
  const sent = steer('Next');
  await t.waitFor(() => assert.ok(prompts[1]));
  t.mock.timers.tick(180);
  await sent;
  prompts[0].reject(new PierError('agy_protocol', 'Detached prompt failed', 502));
  await setImmediate();
  assert.equal((await read()).steerableTurnId, turnId);
  prompts[1].resolve({ stopReason: 'end_turn' });
  await t.waitFor(() => assert.deepEqual(terminal(), [{ type: 'turn.completed', turnId }]));
});

test('unconfirmed steer responses cannot claim completion or a persisted user input', async (t) => {
  const { prompts, steer, persist, read, terminal, turnId } = await runningTurn(t);
  for (const response of [{}, null, undefined, { stopReason: 111 }, { stopReason: '' }]) {
    const next = prompts.length;
    const sent = steer('Unknown');
    await t.waitFor(() => assert.ok(prompts[next]));
    prompts[next].resolve(response);
    await assert.rejects(sent, { code: 'delivery_unknown', status: 502 });
    assert.equal((await read()).steerableTurnId, turnId);
  }
  await persist('Unknown');
  prompts[0].resolve({ stopReason: 'end_turn' });
  await t.waitFor(() =>
    assert.deepEqual(terminal(), [{ type: 'turn.completed', turnId: 'turn-0' }]),
  );
  assert.equal((await read()).messages.at(-1)?.sourceMessageId, 'step-1');
});

test('a malformed steer replays buffered updates before finishing the previous prompt', async (t) => {
  const { prompts, steer, events, chunk, terminal, turnId } = await runningTurn(t);
  const sent = steer('Unknown');
  await t.waitFor(() => assert.ok(prompts[1]));
  chunk('A');
  prompts[0].resolve({ stopReason: 'end_turn' });
  await setImmediate();
  chunk('B');
  t.mock.timers.tick(60);
  const texts = () => events.flatMap((e) => (e.liveText ? [e.liveText.text] : []));
  assert.deepEqual(texts(), ['A']);
  prompts[1].resolve({});
  await assert.rejects(sent, { code: 'delivery_unknown', status: 502 });
  assert.deepEqual(texts(), ['A', 'AB']);
  assert.deepEqual(terminal(), [{ type: 'turn.completed', turnId }]);
});

test('an initial prompt error wins over a usage update in the same input batch', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-batch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const error = new PierError('invalid_request', 'Invalid params (-32602)', 400);
  const { rpc, emit } = mockRpc(() => ({}));
  rpc.request = (method) => {
    if (method === 'session/new') return Promise.resolve({ sessionId });
    assert.equal(method, 'session/prompt');
    return new Promise((_, reject) =>
      queueMicrotask(() => {
        reject(error);
        emit({
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'usage_update' } },
        });
      }),
    );
  };
  const adapter = createAgyAdapter({ profile, rpc, watchFiles: false });
  t.after(() => adapter.close!());
  await assert.rejects(adapter.create!(profile, 'Start'), (e) => e === error);
});

test('closing a fixed RPC during steer admission never schedules an idle session/close', async (t) => {
  const { adapter, prompts, steer, calls } = await runningTurn(t);
  const sent = steer('Closing');
  await t.waitFor(() => assert.ok(prompts[1]));
  prompts[0].resolve({ stopReason: 'end_turn' });
  await adapter.close!();
  t.mock.timers.tick(180);
  await assert.rejects(sent, { code: 'delivery_unknown', status: 502 });
  t.mock.timers.tick(31_000);
  assert.equal(
    calls.some((call) => call.method === 'session/close'),
    false,
  );
});

test('same-batch detach and first chunk keep the new reply together across admission', async (t) => {
  const { prompts, steer, chunk, events } = await runningTurn(t);
  chunk('A');
  const sent = steer('Next');
  await t.waitFor(() => assert.ok(prompts[1]));
  prompts[0].resolve({ stopReason: 'end_turn' });
  chunk('B1');
  await setImmediate();
  t.mock.timers.tick(180);
  await sent;
  chunk('B2');
  t.mock.timers.tick(60);
  assert.deepEqual(
    events.flatMap((e) => (e.liveText ? [e.liveText.text] : [])),
    ['A', 'B1B2'],
  );
  prompts[1].resolve({ stopReason: 'end_turn' });
});

test('one bad buffered update cannot block the next chunk or prompt completion', async (t) => {
  const { prompts, steer, chunk, emit, events, sessionId, terminal, turnId } = await runningTurn(t);
  const sent = steer('Next');
  await t.waitFor(() => assert.ok(prompts[1]));
  prompts[0].resolve({ stopReason: 'end_turn' });
  await setImmediate();
  const errors: unknown[] = [];
  const observe = (data: unknown) => errors.push(data);
  diagnostics.subscribe(observe);
  t.after(() => {
    diagnostics.unsubscribe(observe);
  });
  const update = (value: object) =>
    emit({ method: 'session/update', params: { sessionId, update: value } });
  const before = events.length;
  update({ sessionUpdate: 'session_info_update', title: 'Updated' });
  assert.equal(events[before]?.scope, 'session');
  update({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      get text() {
        throw new TypeError('bad chunk');
      },
    },
  });
  chunk('OK');
  await setImmediate();
  assert.deepEqual(errors, []);
  prompts[1].resolve({ stopReason: 'end_turn' });
  await sent;
  assert.deepEqual(errors, [{ stage: 'observer', method: 'session/update', code: 'TypeError' }]);
  assert.ok(events.some((e) => e.liveText?.text === 'OK'));
  assert.deepEqual(terminal(), [{ type: 'turn.completed', turnId }]);
});

test('unadmitted initial prompt and steer retain both errors around a same-batch update', async (t) => {
  const { initial, prompts, steer, emit, sessionId, terminal, turnId } = await runningTurn(
    t,
    undefined,
    false,
  );
  const sent = steer('Next');
  await t.waitFor(() => assert.ok(prompts[1]));
  const first = new PierError('invalid_request', 'Invalid params (-32602)', 400);
  const second = new PierError('agy_protocol', 'Rejected (-32603)', 502);
  prompts[0].reject(first);
  emit({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'usage_update' } },
  });
  prompts[1].reject(second);
  await Promise.all([
    assert.rejects(initial, (e) => e === first),
    assert.rejects(sent, (e) => e === second),
  ]);
  assert.deepEqual(terminal(), [{ type: 'turn.failed', turnId }]);
});

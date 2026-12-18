import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PierError, type NativeChange } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

async function runningTurn(t: TestContext) {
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
  const { rpc, emit, notifications } = mockRpc((method, params, send) => {
    if (method === 'session/new') return { sessionId };
    if (method !== 'session/prompt') return {};
    if (!prompts.length) send(progress);
    const [{ text }] = params.prompt as { text: string }[];
    return new Promise((resolve, reject) => prompts.push({ text, resolve, reject }));
  });
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close!());
  const events: NativeChange[] = [];
  t.after(await adapter.observe!((e) => events.push(e)));
  await adapter.create!(profile, 'Start', [], undefined, { requestId: randomUUID() });
  const read = () => adapter.read(sessionId);
  const turnId = (await read()).steerableTurnId!;
  assert.ok(turnId);
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
  const terminal = () =>
    events.flatMap((e) =>
      e.transition && e.transition.type !== 'turn.started' ? [e.transition] : [],
    );
  return {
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
  const error = Object.assign(new Error('Invalid params'), { code: -32602 });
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
    const error = Object.assign(new Error('Waiting for an answer'), { code: -32603 });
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

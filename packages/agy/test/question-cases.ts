import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeChange } from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

test('ACP forms ask even in full-access mode, preserve native values, and expire with the turn', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-questions-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const form = {
    method: 'elicitation/create',
    id: 0,
    params: {
      mode: 'form',
      sessionId,
      message: 'Plan a trip',
      requestedSchema: {
        type: 'object',
        properties: {
          destination: {
            title: 'Where?',
            type: 'string',
            oneOf: [
              { const: 'JP', title: 'Japan' },
              { const: 'IT', title: 'Italy' },
            ],
          },
          interests: { type: 'array', items: { type: 'string', enum: ['food', 'music'] } },
          note: { type: 'string', title: 'Any notes?' },
          nights: { type: 'integer', minimum: 1, maximum: 14 },
          direct: { type: 'boolean' },
        },
        required: ['destination'],
      },
    },
  };
  let resolvePrompt!: (value: unknown) => void;
  const prompt = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const { rpc, responses, calls, emit } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId };
    if (method === 'session/prompt') {
      send(form);
      return prompt;
    }
    return {};
  });
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());
  const events: NativeChange[] = [];
  t.after(await adapter.observe!((event) => events.push(event)));
  const receipt = await adapter.create!(profile, 'Ask me', [], { permissionMode: 'full-access' });
  assert.equal(receipt.nativeId, sessionId);
  assert.equal(receipt.turnId, undefined);
  const detail = await adapter.read(sessionId);
  assert.equal(detail.session.activity?.state, 'waiting-input');
  assert.deepEqual(detail.access, { mode: 'read-only', reason: 'Agy CLI 正在等待回答。' });
  assert.equal(detail.steerableTurnId, undefined);
  assert.ok(detail.interruptibleTurnId);
  assert.equal(detail.canReview, false);
  assert.deepEqual(responses, []);
  const pending = detail.pendingQuestions?.[0];
  assert.ok(pending);
  assert.equal(pending.turnId, detail.interruptibleTurnId);
  assert.equal(pending.blocking, true);
  assert.equal(pending.skip, 'decline');
  assert.deepEqual(pending.questions[0].options?.[0], { value: 'JP', label: 'Japan' });
  assert.equal(pending.questions[0].allowCustom, false);
  assert.equal(pending.questions[1].multiple, true);
  assert.equal(pending.questions[2].allowCustom, true);
  const { key } = pending;
  const submit = (answers: Record<string, string[]>) =>
    adapter.answerQuestion!(sessionId, { key, action: 'submit', answers }, randomUUID());
  await assert.rejects(submit({ destination: ['Japan'] }), { status: 400 });
  await assert.rejects(submit({ destination: ['JP'], nights: ['15'] }), { status: 400 });
  assert.equal((await adapter.read(sessionId)).pendingQuestions?.[0].key, key);
  events.length = 0;
  await submit({
    destination: ['JP'],
    interests: ['food', 'music'],
    note: ['In May'],
    nights: ['3'],
    direct: ['false'],
  });
  assert.deepEqual(responses, [
    {
      id: 0,
      result: {
        action: 'accept',
        content: {
          destination: 'JP',
          interests: ['food', 'music'],
          note: 'In May',
          nights: 3,
          direct: false,
        },
      },
    },
  ]);
  const resumed = await adapter.read(sessionId);
  assert.equal(resumed.session.activity?.state, 'running');
  assert.equal(resumed.access.mode, 'reply');
  assert.equal(resumed.steerableTurnId, pending.turnId);
  assert.ok(events.some((e) => e.scope === 'session' && e.nativeId === sessionId));
  await assert.rejects(submit({ destination: ['IT'] }), { status: 409 });
  assert.equal(calls.filter((call) => call.method === 'session/prompt').length, 1);

  emit({ ...form, id: 'next' });
  const skipKey = (await adapter.read(sessionId)).pendingQuestions![0].key;
  await adapter.answerQuestion!(sessionId, { key: skipKey, action: 'skip' }, randomUUID());
  assert.deepEqual(responses.at(-1), { id: 'next', result: { action: 'decline' } });
  emit({ ...form, id: 'bad', params: { ...form.params, requestedSchema: {} } });
  assert.deepEqual(responses.at(-1), { id: 'bad', result: { action: 'cancel' } });
  const errors: number[] = [];
  rpc.respondError = (_id, code) => errors.push(code);
  emit({ ...form, id: 'unsupported', params: { ...form.params, mode: 'url' } });
  assert.deepEqual(errors, [-32602]);
  emit({ ...form, id: 'withdrawn' });
  emit({ ...form, id: 'expired' });
  emit({ method: '$/cancel_request', params: { requestId: 'withdrawn' } });
  assert.deepEqual(responses.at(-1), { id: 'withdrawn', result: { action: 'cancel' } });
  assert.equal((await adapter.read(sessionId)).pendingQuestions?.length, 1);
  const expired = (await adapter.read(sessionId)).pendingQuestions![0].key;
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(0);
  await assert.rejects(
    adapter.answerQuestion!(sessionId, { key: expired, action: 'skip' }, randomUUID()),
    { status: 409 },
  );
});

test('Agy q1 and q1_other share one question, bound to its original ACP connection', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-write-in-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const form = {
    method: 'elicitation/create',
    id: 'choice',
    params: {
      mode: 'form',
      sessionId,
      message: 'The agent has a question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Which day?',
            oneOf: [
              { const: '1', title: 'Monday' },
              { const: '2', title: 'Friday' },
            ],
          },
          q1_other: { type: 'string', title: 'Other' },
        },
      },
    },
  };
  const owner = mockRpc((method, _, emit) => {
    if (method === 'session/new') return { sessionId };
    if (method === 'session/prompt') {
      emit(form);
      return new Promise(() => {});
    }
    return {};
  });
  const other = mockRpc((method) => (method === 'session/new' ? { sessionId: randomUUID() } : {}));
  const adapter = createAgyAdapter({
    profile,
    connectRpc: async ({ skipPermissions }) => (skipPermissions ? owner.rpc : other.rpc),
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());
  await adapter.create!(profile, 'Ask me', [], { permissionMode: 'full-access' });
  await adapter.create!(profile, 'Unrelated session');
  other.emit({ ...form, id: 'wrong-connection' });
  other.emit({ method: '$/cancel_request', params: { requestId: 'choice' } });
  assert.deepEqual(other.responses, [{ id: 'wrong-connection', result: { action: 'cancel' } }]);
  const pending = async () => (await adapter.read(sessionId)).pendingQuestions![0];
  const first = await pending();
  assert.equal(first.questions.length, 1);
  assert.equal(first.questions[0].allowCustom, true);
  assert.equal(first.questions[0].customId, 'q1_other');
  const answer = (key: string, value: string, field = 'q1') =>
    adapter.answerQuestion!(
      sessionId,
      { key, action: 'submit', answers: { [field]: [value] } },
      randomUUID(),
    );
  await answer(first.key, '2');
  assert.deepEqual(owner.responses.at(-1), {
    id: 'choice',
    result: { action: 'accept', content: { q1: '2' } },
  });
  owner.emit({ ...form, id: 'write-in' });
  // A typed '2' must not be mistaken for an explicit selection of Friday.
  await answer((await pending()).key, '2', 'q1_other');
  assert.deepEqual(owner.responses.at(-1), {
    id: 'write-in',
    result: { action: 'accept', content: { q1_other: '2' } },
  });
  owner.emit({ ...form, id: 'lost' });
  const lost = await pending();
  owner.emit(null);
  await assert.rejects(answer(lost.key, '1'), { status: 409 });
  assert.equal(owner.responses.length, 2);
  assert.equal(other.responses.length, 1);
});

test('ACP steering is blocked by pending forms and permissions and resumes after skipping', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const first = randomUUID();
  let locked = false;
  let prompts = 0;
  let detach!: (value: unknown) => void;
  const { rpc, calls, emit, responses } = mockRpc((method, _, send) => {
    if (method === 'session/new') return { sessionId };
    if (method !== 'session/prompt') throw new Error('Unexpected ACP call: ' + method);
    if (++prompts === 1) {
      send({
        id: 'question',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Destination?',
          requestedSchema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      });
      return new Promise((resolve) => {
        detach = resolve;
      });
    }
    detach({ stopReason: 'end_turn' });
    return new Promise(() => {});
  });
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(locked ? [sessionId] : []),
  });
  t.after(() => adapter.close?.());
  const events: NativeChange[] = [];
  t.after(await adapter.observe!((event) => events.push(event)));
  assert.equal(adapter.supportsTurnDelivery, true);
  const created = await adapter.create!(profile, 'Start', [], undefined, { requestId: first });
  assert.equal(created.clientMessageId, first);
  assert.equal(created.turnId, undefined);
  const detail = await adapter.read(sessionId);
  assert.equal(detail.steerableTurnId, undefined);
  const turnId = detail.interruptibleTurnId!;
  assert.ok(turnId);
  const key = detail.pendingQuestions![0].key;
  const requestId = randomUUID();
  const delivery = { mode: 'steer' as const, turnId };
  const steer = (id = randomUUID()) =>
    adapter.send(sessionId, 'More context', [], undefined, { requestId: id, delivery });
  await assert.rejects(adapter.send(sessionId, 'Plain'), { code: 'session_read_only' });
  await assert.rejects(steer(), { code: 'session_read_only' });
  assert.equal((await adapter.read(sessionId)).pendingQuestions![0].key, key);
  await adapter.answerQuestion!(sessionId, { key, action: 'skip' }, randomUUID());
  assert.deepEqual(responses, [{ id: 'question', result: { action: 'decline' } }]);
  assert.equal((await adapter.read(sessionId)).steerableTurnId, turnId);
  await assert.rejects(
    adapter.send(sessionId, 'Queue', [], undefined, {
      requestId,
      delivery: { mode: 'queue', turnId },
    }),
    { code: 'queue_unavailable' },
  );
  await assert.rejects(
    adapter.send(randomUUID(), 'Wrong session', [], undefined, { requestId, delivery }),
    { code: 'turn_changed' },
  );
  await assert.rejects(
    adapter.send(sessionId, 'Stale', [], undefined, {
      requestId,
      delivery: { ...delivery, turnId: 'old' },
    }),
    { code: 'turn_changed' },
  );
  await assert.rejects(
    adapter.send(sessionId, 'Change', [], { model: 'different' }, { requestId, delivery }),
    { code: 'reply_settings_unavailable' },
  );
  locked = true;
  assert.equal((await adapter.read(sessionId)).steerableTurnId, undefined);
  await assert.rejects(steer(), { code: 'session_read_only' });
  locked = false;
  assert.equal(prompts, 1);
  assert.deepEqual(await steer(requestId), {
    nativeId: sessionId,
    turnId,
    clientMessageId: requestId,
  });
  assert.deepEqual(calls.at(-1), {
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'More context' }] },
  });
  const after = await adapter.read(sessionId);
  assert.equal(after.steerableTurnId, turnId);
  assert.equal(after.messages[0].sourceMessageId, first);
  assert.equal(after.interruptibleTurnId, turnId);
  assert.equal(after.session.activity?.state, 'running');
  assert.equal(events.filter((e) => e.transition?.type === 'turn.started').length, 1);
  assert.ok(!events.some((e) => e.transition?.type === 'turn.completed'));
  emit({
    id: 'permission',
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { name: 'run_command' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  });
  assert.equal((await adapter.read(sessionId)).steerableTurnId, undefined);
  await assert.rejects(steer(), { code: 'session_read_only' });
  emit(null);
  await assert.rejects(steer(), { code: 'turn_changed' });
  assert.equal(prompts, 2);
});

test('Agy steered turn emits completion for the final steered turn while preserving original request correlation', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-terminal-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  let finish!: (value: unknown) => void;
  let promptCalls = 0;
  const { rpc, calls, emit } = mockRpc((method, _params, send, options) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      promptCalls++;
      if (promptCalls === 1) {
        queueMicrotask(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'orig-1',
                content: { type: 'text', text: 'original' },
              },
            },
          });
        });
      } else {
        finish({ stopReason: 'end_turn' });
        assert.equal(options?.timeoutMs, undefined);
      }
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
    return {};
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const events: NativeChange[] = [];
  t.after(await adapter.observe!((change) => events.push(change)));

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requestId = randomUUID();
  const receipt = await adapter.create!(profile, 'Initial prompt', [], undefined, { requestId });
  assert.deepEqual(receipt, { nativeId: sid, clientMessageId: requestId });

  const running = await adapter.read(sid);
  assert.ok(running.steerableTurnId);
  const steerRequestId = randomUUID();
  const steering = adapter.send(sid, 'Please revise', [], undefined, {
    requestId: steerRequestId,
    delivery: { mode: 'steer', turnId: running.steerableTurnId },
  });
  const chunk = (text: string) =>
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'orig-1',
          content: { type: 'text', text },
        },
      },
    });
  await t.waitFor(() => assert.equal(promptCalls, 2));
  chunk('rev');
  t.mock.timers.tick(180);
  assert.deepEqual(await steering, {
    nativeId: sid,
    turnId: running.steerableTurnId,
    clientMessageId: steerRequestId,
  });

  chunk('ised');
  t.mock.timers.tick(60);
  const live = events.flatMap((c) => (c.liveText ? [c.liveText] : []));
  assert.deepEqual(
    live.map((change) => change.text),
    ['original', 'revised'],
  );
  assert.notEqual(live[0].itemId, live[1].itemId);

  t.mock.timers.tick(31_000);
  assert.ok(!calls.some((c) => c.method === 'session/close'));
  assert.ok(!events.some((c) => c.transition?.type === 'turn.completed'));
  const active = await adapter.read(sid);
  assert.equal(active.session.activity?.state, 'running');
  assert.equal(active.steerableTurnId, running.steerableTurnId);
  t.mock.timers.reset();

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:10:00Z',
        content: 'Initial prompt',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:10:01Z',
        content: 'original',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:10:02Z',
        content: 'Please revise',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:10:03Z',
        content: 'revised',
      }),
    ].join('\n') + '\n',
  );

  // While ACP prompt is still active after disk flush, readObserved exposes running status + distinct revision.
  const midObserved = await adapter.readObserved!(sid, { changedTurns: [], rewritten: false });
  assert.equal(midObserved.detail.turns?.at(-1)?.status, 'running');

  finish({ stopReason: 'end_turn' });
  const completions = () => events.filter((c) => c.transition?.type === 'turn.completed');
  await t.waitFor(() => assert.equal(completions().length, 1));
  const [completed] = completions();
  assert.equal(completed?.transition?.turnId, 'turn-2');
  assert.equal(completed?.changedTurn, 'turn-2');

  const detail = await adapter.read(sid);
  const doneObserved = await adapter.readObserved!(sid, { changedTurns: [], rewritten: false });
  assert.equal(doneObserved.detail.turns?.at(-1)?.status, 'completed');
  assert.notEqual(
    midObserved.history?.turns.at(-1)?.revision,
    doneObserved.history?.turns.at(-1)?.revision,
  );
  const finalExchange = selectExchanges(
    detail.messages.filter((m) => m.turnId === completed!.transition!.turnId && !m.provisional),
  ).at(-1);
  assert.equal(finalExchange?.answer.map((m) => m.text).join(''), 'revised');
  // Original request AND confirmed steer request both correlate to their exact persisted disk turns.
  const origUser = detail.messages.find(
    (m) => m.role === 'user' && m.sourceMessageId === requestId && !m.provisional,
  );
  assert.equal(origUser?.turnId, 'turn-0');
  assert.equal(detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'completed');
  const steerUser = detail.messages.find(
    (m) => m.role === 'user' && m.sourceMessageId === steerRequestId && !m.provisional,
  );
  assert.equal(steerUser?.turnId, 'turn-2');
  assert.equal(detail.turns?.find((turn) => turn.id === 'turn-2')?.status, 'completed');
});

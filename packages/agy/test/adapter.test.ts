import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type LiveMessage,
  type NativeChange,
  type NativeStreamUpdate,
  type ReplyModels,
  type SessionMcpProvider,
} from '@ai-pier/core';
import { canonicalMessage, projectLiveMessages } from '@ai-pier/core/live';
import { PierService } from '@ai-pier/core/service';
import { selectExchanges, visibleAnswer } from '@ai-pier/core/timeline';
import extension from '../src/extension.ts';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { connectAgy } from '../src/transport.ts';

const sampleModels: ReplyModels = {
  controls: { model: true, effort: true },
  current: { model: 'gemini-4-neon', effort: 'high' },
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      aliases: ['gemini-4-neon-low', 'gemini-4-neon-high'],
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'high', description: 'High' },
      ],
      defaultEffort: 'high',
      acceptsImages: true,
    },
  ],
};

function mockRpc(
  handler: (
    method: string,
    params: Record<string, unknown>,
    emit: (frame: Record<string, unknown> | null) => void,
    options?: Parameters<AgyRpc['request']>[2],
  ) => unknown | Promise<unknown>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const responses: Array<{ id: string | number; result: unknown }> = [];
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const listener of [...observers]) listener(frame);
  };
  const rpc: AgyRpc = {
    async request(method, params = {}, options) {
      calls.push({ method, params });
      return handler(method, params, emit, options);
    },
    notify(method, params = {}) {
      notifications.push({ method, params });
    },
    respond(id, result) {
      responses.push({ id, result });
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };
  return { rpc, calls, notifications, responses, emit };
}

function seedSummaryDb(
  profile: string,
  sessions: Array<{
    id: string;
    cwd: string;
    title: string;
    updatedAt: string;
    status?: string;
    notFullyIdle?: number;
  }>,
) {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed)
     VALUES (?, ?, ?, 2, ?, ?, ?, '', ?, 0)`,
  );
  for (const s of sessions) {
    stmt.run(
      s.id,
      s.title,
      s.title,
      s.updatedAt,
      JSON.stringify(['file://' + s.cwd]),
      s.status ?? 'CASCADE_RUN_STATUS_IDLE',
      s.notFullyIdle ?? 0,
    );
  }
  db.close();
}

test('RuntimeExtension exports protocol v1 metadata and rejects unknown options', () => {
  assert.equal(extension.protocolVersion, 1);
  assert.equal(extension.id, 'agy');
  assert.equal(extension.label, 'Agy CLI');
  const mcp: SessionMcpProvider = {
    servers: () => ({}),
    remember: () => {},
    access: () => undefined,
  };
  assert.throws(
    () =>
      extension.create({
        env: {},
        options: { unknownOption: 'x' },
        sessionMcp: () => mcp,
      }),
    /Invalid runtime option/,
  );
});

test('create, stream, MCP injection, permission approval, and stale approval rejection work end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-full-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((r) => {
    resolvePrompt = r;
  });

  const { rpc, calls, responses, emit } = mockRpc((method, params) => {
    if (method === 'session/new') {
      return {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          ],
        },
        modes: { currentModeId: 'default', availableModes: [] },
        configOptions: [
          {
            id: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      };
    }
    if (method === 'session/set_mode') return {};
    if (method === 'session/set_config_option') return {};
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-1',
              content: { type: 'text', text: 'Working on it' },
            },
          },
        });
      });
      return promptDone;
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const remembered = new Map<string, 'read' | 'read-write'>();
  const mcp: SessionMcpProvider = {
    servers: (access) => ({
      pier: { command: '/usr/bin/env', args: ['node', 'mcp.js'], env: { ACCESS: access } },
    }),
    remember: (id, access) => remembered.set(id, access),
    access: (id) => remembered.get(id),
  };

  const adapter = createAgyAdapter({
    profile,
    rpc,
    mcp,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => observed.push(change));
  t.after(stopObserve);

  const streams: NativeStreamUpdate[] = [];
  const reqId = randomUUID();
  const receipt = await adapter.create!(
    work,
    'Run check',
    [{ mediaType: 'image/png', data: 'AAAA' }],
    { model: 'gemini-4-neon', effort: 'low', permissionMode: 'accept-edits' },
    {
      pierMcp: 'read-write',
      requestId: reqId,
      onStream: (_id, update) => streams.push(update),
    },
  );
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.clientMessageId, reqId);
  assert.equal(receipt.turnId, undefined);
  assert.equal(adapter.pierMcpAccess!(sid), 'read-write');

  // Verify stdio MCP server, mode, effort, and image block were sent to ACP.
  const newCall = calls.find((c) => c.method === 'session/new');
  assert.deepEqual(newCall?.params.mcpServers, [
    {
      name: 'pier',
      command: '/usr/bin/env',
      args: ['node', 'mcp.js'],
      env: [{ name: 'ACCESS', value: 'read-write' }],
    },
  ]);
  assert.ok(
    calls.some((c) => c.method === 'session/set_mode' && c.params.modeId === 'accept-edits'),
  );
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'low',
    ),
  );
  const promptCall = calls.find((c) => c.method === 'session/prompt');
  assert.deepEqual(promptCall?.params.prompt, [
    { type: 'text', text: 'Run check' },
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
  ]);

  // Verify live stream arrived
  assert.deepEqual(streams, [
    { type: 'start', messageId: 'step-1' },
    { type: 'delta', messageId: 'step-1', text: 'Working on it' },
  ]);

  // Simulate ACP permission request mid-turn
  emit({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: {
        toolCallId: 'call-99',
        name: 'run_command',
        kind: 'execute',
        title: 'npm test',
        rawInput: { CommandLine: 'npm test' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });

  const waitingDetail = await adapter.read(sid);
  assert.equal(waitingDetail.session.activity?.state, 'waiting-approval');
  assert.equal(waitingDetail.canReview, true);
  assert.equal(waitingDetail.access.mode, 'read-only');
  assert.ok(waitingDetail.interruptibleTurnId);

  const approvals = await adapter.inspectApprovals!(sid);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].title, 'Agy CLI 请求执行命令');
  assert.match(approvals[0].description, /npm test/);
  assert.deepEqual(approvals[0].choices, ['accept', 'decline']);

  await adapter.decideApproval!(sid, approvals[0].key, 'accept');
  assert.deepEqual(responses, [
    { id: 'perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
  ]);
  await assert.rejects(() => adapter.decideApproval!(sid, approvals[0].key, 'accept'), {
    code: 'approval_stale',
    status: 409,
  });

  // Finish turn
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(30);
  assert.deepEqual(streams.at(-1), {
    type: 'complete',
    messageId: 'step-1',
    sourceMessageId: `${waitingDetail.interruptibleTurnId}:s0`,
  });
  assert.ok(observed.some((c) => c.transition?.type === 'turn.completed'));
});

for (const status of ['completed', 'failed', 'interrupted'] as const) {
  test(`Agy turn.${status} resolves only newly persisted inputs`, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'agy-terminal-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const sid = randomUUID();
    seedSummaryDb(profile, [
      { id: sid, cwd: profile, title: 'Existing', updatedAt: '2026-12-14T05:00:00Z' },
    ]);
    const logs = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    let transcript = '';
    const append = async (...rows: Record<string, unknown>[]) => {
      transcript += rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
      await writeFile(join(logs, 'transcript_full.jsonl'), transcript);
    };
    await append(
      { step_index: 0, type: 'USER_INPUT', content: 'old' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old answer' },
    );
    const answer = 'Final reply\n\nWith a second paragraph.';
    const { rpc } = mockRpc(async (method) => {
      if (method === 'session/resume') return { sessionId: sid };
      assert.equal(method, 'session/prompt');
      if (status === 'interrupted') return { stopReason: 'cancelled' };
      await append(
        { step_index: 7, type: 'USER_INPUT', content: 'next' },
        {
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          content: 'progress',
          tool_calls: [{ name: 'ls' }],
        },
        {
          step_index: 9,
          type: 'PLANNER_RESPONSE',
          status: status === 'failed' ? 'ERROR' : 'DONE',
          thinking: 'reasoning',
          content: answer,
        },
      );
      if (status === 'failed') throw new Error('prompt failed');
      return { stopReason: 'end_turn' };
    });
    const adapter = createAgyAdapter({
      profile,
      rpc,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());
    const events: NativeChange[] = [];
    const streams: NativeStreamUpdate[] = [];
    t.after(await adapter.observe!((change) => events.push(change)));
    const requestId = randomUUID();
    const sent = adapter.send(sid, 'next', [], undefined, {
      requestId,
      onStream: (update) => streams.push(update),
    });
    const receipt = status === 'failed' ? await assert.rejects(sent, /prompt failed/) : await sent;
    const transitions = events.filter((change) => change.transition);
    assert.equal(transitions.length, 2);
    const [started, event] = transitions;
    const turnId = status === 'interrupted' ? started.transition!.turnId : 'turn-7';
    assert.deepEqual(event.transition, { type: `turn.${status}`, turnId });
    assert.equal(event.changedTurn, turnId);
    if (receipt) assert.equal(receipt.turnId, status === 'interrupted' ? undefined : turnId);
    if (status === 'failed') assert.deepEqual(streams, [{ type: 'turnFailed', turnId }]);
    if (status === 'interrupted') return;
    const { detail } = await adapter.readObserved!(sid, {
      changedTurns: [turnId],
      rewritten: false,
    });
    await append({ step_index: 10, type: 'USER_INPUT', content: 'later' });
    const { history } = await adapter.read(sid, { recentTurns: 1 });
    const page = await adapter.readHistory!(sid, { turns: 1, before: history!.before! });
    for (const view of [detail, page]) {
      assert.equal(view.turns?.find((turn) => turn.id === turnId)?.status, status);
      const messages = view.messages.filter((message) => message.turnId === turnId);
      assert.equal(messages[0].sourceMessageId, requestId);
      const [final] = visibleAnswer(messages);
      assert.equal(final.role, 'assistant');
      assert.ok(!final.presentation && !final.provisional && final.phase !== 'commentary');
      assert.equal(final.text, answer);
    }
  });
}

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
  assert.equal(detail.access.mode, 'reply');
  assert.ok(detail.steerableTurnId);
  assert.equal(detail.canReview, false);
  assert.deepEqual(responses, []);
  const pending = detail.pendingQuestions?.[0];
  assert.ok(pending);
  assert.equal(pending.turnId, detail.steerableTurnId);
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
  assert.equal((await adapter.read(sessionId)).session.activity?.state, 'running');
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

test('explicit ACP steering keeps the owning turn and pending form, including on unknown delivery', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const first = randomUUID();
  let locked = false;
  let prompts = 0;
  const { rpc, calls, emit, responses } = mockRpc((method, _, send, options) => {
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
      return new Promise(() => {});
    }
    assert.ok(options?.timeoutMs && options.timeoutMs <= 5000);
    if (prompts === 2 || prompts === 5) return { stopReason: 'end_turn' };
    if (prompts === 3) throw new PierError('agy_timeout', 'ACP timeout', 504);
    return {};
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
  const turnId = detail.steerableTurnId!;
  assert.ok(turnId);
  const key = detail.pendingQuestions![0].key;
  const requestId = randomUUID();
  const delivery = { mode: 'steer' as const, turnId };
  const steer = (id = randomUUID()) =>
    adapter.send(sessionId, 'More context', [], undefined, { requestId: id, delivery });
  await assert.rejects(adapter.send(sessionId, 'Plain'), { status: 409 });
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
  await assert.rejects(steer(), { code: 'delivery_unknown' });
  await assert.rejects(steer(), { code: 'delivery_unknown' });
  const after = await adapter.read(sessionId);
  assert.equal(after.pendingQuestions![0].key, key);
  assert.equal(after.messages[0].sourceMessageId, first);
  assert.equal(after.interruptibleTurnId, turnId);
  assert.equal(after.session.activity?.state, 'waiting-input');
  assert.equal(events.filter((e) => e.transition?.type === 'turn.started').length, 1);
  assert.ok(!events.some((e) => e.transition?.type === 'turn.completed'));
  await adapter.answerQuestion!(sessionId, { key, action: 'skip' }, randomUUID());
  assert.deepEqual(responses, [{ id: 'question', result: { action: 'decline' } }]);
  assert.equal((await adapter.read(sessionId)).steerableTurnId, turnId);
  assert.equal((await steer()).turnId, turnId);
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
  assert.equal(prompts, 5);
});

test('cold start read, session_in_use lock protection, interrupt, and session/load replay fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-cold-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Existing Agy Chat', updatedAt: '2026-12-14 05:00:00+00:00' },
  ]);

  let locked = true;
  let closedAfterReplay = false;
  let resolvePrompt!: (value: unknown) => void;
  const { rpc, notifications, emit } = mockRpc((method, params) => {
    if (method === 'session/load') {
      // Simulate replay for a session without transcript_full.jsonl
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'old prompt' },
          },
        },
      });
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-1',
            content: { type: 'text', text: 'old reply' },
          },
        },
      });
      return { sessionId: sid };
    }
    if (method === 'session/close') {
      if (params.sessionId === sid) closedAfterReplay = true;
      return {};
    }
    if (method === 'session/resume') return { sessionId: sid };
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => (locked ? new Set([sid]) : new Set()),
  });
  t.after(() => adapter.close?.());

  // Cold-start locate and read through PierService without calling list() first!
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const publicId = service.sourceAgents[0].prefix + '.' + sid;
  const coldDetail = await service.read(publicId);
  assert.equal(coldDetail.session.agent, 'agy');
  assert.equal(coldDetail.session.agentLabel, 'Agy CLI');
  assert.equal(coldDetail.messages.length, 2);
  assert.equal(coldDetail.messages[0].text, 'old prompt');
  assert.equal(coldDetail.messages[1].text, 'old reply');
  assert.equal(closedAfterReplay, true);
  assert.equal(coldDetail.access.mode, 'read-only');
  assert.equal(coldDetail.access.reasonCode, 'session_in_use');

  // Sending while external terminal holds flock must fail with session_read_only
  await assert.rejects(() => adapter.send(sid, 'hello'), {
    code: 'session_read_only',
    status: 409,
  });

  // Unlock -> reply succeeds and interrupt targets exact active control turnId
  locked = false;
  const receipt = await adapter.send(sid, 'continue');
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.turnId, undefined);
  const runningDetail = await adapter.read(sid);
  assert.ok(runningDetail.interruptibleTurnId);

  await assert.rejects(() => adapter.interrupt!(sid, 'wrong-turn-id'), {
    code: 'turn_changed',
    status: 409,
  });

  await adapter.interrupt!(sid, runningDetail.interruptibleTurnId!);
  assert.deepEqual(notifications, [{ method: 'session/cancel', params: { sessionId: sid } }]);

  resolvePrompt({ stopReason: 'cancelled' });
  await delay(30);
  const afterCancel = await adapter.read(sid);
  assert.equal(afterCancel.interruptibleTurnId, undefined);
  assert.equal(afterCancel.session.activity?.state, 'idle');
});

test('file watcher observes transcript_full.jsonl and annotation changes', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-watch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  const annDir = join(profile, 'annotations');
  await mkdir(logsDir, { recursive: true });
  await mkdir(annDir, { recursive: true });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: true,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const events: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => events.push(hint));
  t.after(stop);

  await writeFile(join(logsDir, 'transcript_full.jsonl'), '{"step_index":0}\n');
  await writeFile(join(annDir, sid + '.pbtxt'), 'title:"Updated"\n');

  const deadline = Date.now() + 5000;
  while (events.length < 2 && Date.now() < deadline) {
    await delay(50);
  }
  assert.ok(events.some((e) => e.nativeId === sid));
  assert.ok(events.some((e) => e.nativeId === sid && e.scope === 'session'));
});

test('full-access mode isolates bypass transport, auto-approves fallback permission requests, and switches cleanly to standard modes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-full-access-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bypassSid = randomUUID();
  const standardSid = randomUUID();
  let resolveBypassPrompt!: (value: unknown) => void;
  let resolveStandardPrompt!: (value: unknown) => void;
  const connectFlags: boolean[] = [];

  const standard = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: standardSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/resume') {
      return { sessionId: bypassSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveStandardPrompt = r;
      });
    }
    throw new Error('Unexpected standard RPC method: ' + method);
  });

  const bypass = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: bypassSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveBypassPrompt = r;
      });
    }
    throw new Error('Unexpected bypass RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      return opts.skipPermissions ? bypass.rpc : standard.rpc;
    },
  });
  t.after(() => adapter.close?.());

  const modes = await adapter.permissionModes!();
  const fullAccess = modes.find((m) => m.id === 'full-access');
  assert.ok(fullAccess);
  assert.equal(fullAccess.requiresConfirmation, true);

  // 1. Create a session in full-access mode -> uses bypass transport and skips invalid session/set_mode.
  await adapter.create!(work, 'Run full access task', [], { permissionMode: 'full-access' });
  assert.deepEqual(connectFlags, [true]);
  assert.equal(
    bypass.calls.some((c) => c.method === 'session/set_mode'),
    false,
  );

  // Server mode updates reporting 'default' must not clobber full-access replySelection.
  bypass.emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: bypassSid,
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    },
  });
  const detailDuringBypass = await adapter.read(bypassSid);
  assert.equal(detailDuringBypass.replySelection?.permissionMode, 'full-access');

  // If the server ever still sends session/request_permission on a full-access session, auto-approve it.
  bypass.emit({
    jsonrpc: '2.0',
    id: 'mcp-perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: bypassSid,
      toolCall: { toolCallId: 'c-1', name: 'call_mcp_tool', kind: 'other' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  assert.deepEqual(bypass.responses, [
    { id: 'mcp-perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } },
  ]);
  assert.equal((await adapter.inspectApprovals!(bypassSid)).length, 0);

  // 2. A concurrent standard-transport disconnect must NOT disrupt the active bypass session.
  await adapter.create!(work, 'Standard task', [], { permissionMode: 'default' });
  assert.deepEqual(connectFlags, [true, false]);
  standard.emit(null);
  await delay(20);
  const stillRunning = await adapter.read(bypassSid);
  assert.equal(stillRunning.session.activity?.state, 'running');

  // Finish bypass turn cleanly.
  resolveBypassPrompt({ stopReason: 'end_turn' });
  await delay(20);

  // 3. Switching the same session from full-access -> accept-edits closes on bypass and resumes on standard.
  await adapter.send(bypassSid, 'Now ask before commands', [], { permissionMode: 'accept-edits' });
  assert.ok(
    bypass.calls.some((c) => c.method === 'session/close' && c.params.sessionId === bypassSid),
  );
  assert.ok(
    standard.calls.some((c) => c.method === 'session/resume' && c.params.sessionId === bypassSid),
  );
  assert.ok(
    standard.calls.some(
      (c) =>
        c.method === 'session/set_mode' &&
        c.params.sessionId === bypassSid &&
        c.params.modeId === 'accept-edits',
    ),
  );

  // Now permission requests require manual approval again.
  standard.emit({
    jsonrpc: '2.0',
    id: 'std-perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: bypassSid,
      toolCall: { toolCallId: 'c-2', name: 'run_command', kind: 'execute' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  assert.equal((await adapter.inspectApprovals!(bypassSid)).length, 1);
  assert.equal(standard.responses.length, 0);

  resolveStandardPrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('full-access agy session retains full-access and auto-approves after interrupted turn, disconnect, and follow-up send without permissionMode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-interrupted-perm-'));
  const profile = join(dir, 'profile');
  const work = join(dir, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = 'bypass-interrupted-sid';
  let promptCount = 0;
  let resolvePrompt!: (value: unknown) => void;
  const connectFlags: boolean[] = [];

  const createBypassMock = () => {
    const mock = mockRpc((method) => {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/resume') {
        // Simulate server emitting current_mode_update='default' DURING session/resume!
        mock.emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
          },
        });
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/close') return {};
      if (method === 'session/prompt') {
        promptCount += 1;
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected bypass RPC method: ' + method);
    });
    return mock;
  };

  let activeBypass = createBypassMock();
  let disconnectBypass: (() => void) | undefined;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts, onClose) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      assert.equal(opts.skipPermissions, true, 'must stay on bypass transport');
      activeBypass = createBypassMock();
      disconnectBypass = () => {
        activeBypass.emit(null);
        onClose?.();
      };
      return activeBypass.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // Turn 1 created in full-access, then ends as interrupted (stopReason: cancelled) + transport drops
  await adapter.create!(work, 'First turn', [], { permissionMode: 'full-access' });
  assert.equal(promptCount, 1);
  resolvePrompt({ stopReason: 'cancelled' });
  await delay(20);
  disconnectBypass?.();
  await delay(20);

  // Turn 2: follow-up send WITHOUT repeating permissionMode
  await adapter.send(sid, 'Continue turn 2');
  assert.equal(promptCount, 2);
  assert.deepEqual(connectFlags, [true, true]);

  // Mid-resume current_mode_update='default' must NOT downgrade replySelection from full-access
  const detail = await adapter.read(sid);
  assert.equal(detail.replySelection?.permissionMode, 'full-access');

  // Subsequent write_file & run_command permission requests MUST auto-approve without waiting-approval
  activeBypass.emit({
    jsonrpc: '2.0',
    id: 'write-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: { toolCallId: 'tc-w', name: 'write_file', kind: 'edit' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      ],
    },
  });
  activeBypass.emit({
    jsonrpc: '2.0',
    id: 'cmd-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: { toolCallId: 'tc-c', name: 'run_command', kind: 'execute' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      ],
    },
  });
  assert.equal((await adapter.inspectApprovals!(sid)).length, 0);
  assert.equal(activeBypass.responses.length, 2);

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('fork() supports zero-turn read-only plan fork on locked sessions and retains plan across cold replay and resume', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fork-plan-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origId = randomUUID();
  const forkedId = randomUUID();
  seedSummaryDb(profile, [
    { id: origId, cwd: work, title: 'Locked Parent', updatedAt: '2026-12-16 01:00:00+00:00' },
  ]);

  let resolvePrompt!: (value: unknown) => void;
  let disconnect: (() => void) | undefined;
  const allCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const createStandardMock = () => {
    const mock = mockRpc((method, params, emit) => {
      allCalls.push({ method, params });
      if (method === 'session/fork') {
        assert.equal(params.sessionId, origId);
        assert.equal(params.cwd, work);
        return {
          sessionId: forkedId,
          modes: { currentModeId: 'default', availableModes: [] },
          configOptions: [
            {
              id: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      if (method === 'session/load') {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Parent turn' },
            },
          },
        });
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-1',
              content: { type: 'text', text: 'Parent answer' },
            },
          },
        });
        // Simulate cold replay reporting 'default' after disconnect.
        return { sessionId: forkedId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/resume') {
        return { sessionId: forkedId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
      if (method === 'session/close') return {};
      if (method === 'session/prompt') {
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected RPC method: ' + method);
    });
    return mock;
  };

  const rememberedMcp = new Map<string, 'read' | 'read-write'>([[origId, 'read-write']]);
  const mcp: SessionMcpProvider = {
    servers: (access) => ({
      pier: { command: '/usr/bin/env', args: ['node', 'mcp.js'], env: { ACCESS: access } },
    }),
    remember: (id, access) => rememberedMcp.set(id, access),
    access: (id) => rememberedMcp.get(id),
  };

  const connectFlags: boolean[] = [];
  const adapter = createAgyAdapter({
    profile,
    mcp,
    watchFiles: false,
    listModels: async () => sampleModels,
    // Parent session is actively locked by an external terminal, yet fork MUST succeed.
    checkWriters: async (_p, ids) => new Set(ids.filter((id) => id === origId)),
    connectRpc: async (opts, onClose) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      const m = createStandardMock();
      disconnect = () => {
        m.emit(null);
        onClose?.();
      };
      return m.rpc;
    },
  });
  t.after(() => adapter.close?.());

  assert.equal(adapter.forkRequiresPrompt, false);
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  assert.deepEqual(service.runtimeSources(), [
    { id: 'agy', label: 'Agy CLI', canCreate: true, canFork: true },
  ]);

  // Zero-turn read-only fork: permissionMode='plan' + pierMcp='read' overrides parent's read-write!
  const receipt = await adapter.fork!(origId, {
    settings: { permissionMode: 'plan' },
    pierMcp: 'read',
  });
  assert.equal(receipt.nativeId, forkedId);
  assert.equal(receipt.turnId, undefined);
  assert.deepEqual(connectFlags, [false]);
  assert.equal(adapter.pierMcpAccess!(origId), 'read-write');
  assert.equal(adapter.pierMcpAccess!(forkedId), 'read');
  const forkCall = allCalls.find((c) => c.method === 'session/fork');
  assert.deepEqual(forkCall?.params.mcpServers, [
    {
      name: 'pier',
      command: '/usr/bin/env',
      args: ['node', 'mcp.js'],
      env: [{ name: 'ACCESS', value: 'read' }],
    },
  ]);
  assert.ok(
    allCalls.some(
      (c) =>
        c.method === 'session/set_mode' &&
        c.params.sessionId === forkedId &&
        c.params.modeId === 'plan',
    ),
  );

  // Reading the zero-turn forked session replays inherited turns while preserving MCP & plan mode.
  const detailLoaded = await adapter.read(forkedId);
  assert.equal(detailLoaded.messages.length, 2);
  assert.equal(detailLoaded.messages[0].text, 'Parent turn');
  assert.equal(detailLoaded.messages[1].text, 'Parent answer');
  const loadCall = allCalls.find((c) => c.method === 'session/load');
  assert.deepEqual(loadCall?.params.mcpServers, forkCall?.params.mcpServers);

  // Simulate transport disconnect (unloaded) -> cold read() and replyModels() must STILL report 'plan'.
  disconnect?.();
  await delay(20);
  const detailCold = await adapter.read(forkedId);
  assert.equal(detailCold.replySelection?.permissionMode, 'plan');
  const modelsCold = await adapter.replyModels!(forkedId);
  assert.equal(modelsCold.current?.permissionMode, 'plan');

  // Follow-up send without repeating permissionMode resumes and re-applies session/set_mode('plan')!
  const setModesBefore = allCalls.filter((c) => c.method === 'session/set_mode').length;
  await adapter.send(forkedId, 'Analyze safely');
  const setModesAfter = allCalls.filter((c) => c.method === 'session/set_mode');
  assert.equal(setModesAfter.length, setModesBefore + 1);
  assert.equal(setModesAfter.at(-1)?.params.modeId, 'plan');

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('fork() with prompt, images, streaming, and post-fork transcript merges inherited prefix and anchors requestId accurately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fork-prompt-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origId = randomUUID();
  const forkedId = randomUUID();
  seedSummaryDb(profile, [
    { id: origId, cwd: work, title: 'Source Chat', updatedAt: '2026-12-16 01:00:00+00:00' },
  ]);

  let resolvePrompt!: (value: unknown) => void;
  let loadCount = 0;
  const { rpc, calls, emit } = mockRpc((method, params) => {
    if (method === 'session/fork') {
      return {
        sessionId: forkedId,
        modes: { currentModeId: 'default', availableModes: [] },
        configOptions: [
          {
            id: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      };
    }
    if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: forkedId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-3',
              content: { type: 'text', text: 'Plan summary' },
            },
          },
        });
      });
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    if (method === 'session/load') {
      loadCount += 1;
      // Full ACP replay contains both inherited turn (step 0..1) and post-fork turn (step 2..3).
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: forkedId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Original context' },
          },
        },
      });
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: forkedId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-1',
            content: { type: 'text', text: 'Original reply' },
          },
        },
      });
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: forkedId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Forked question' },
          },
        },
      });
      emit({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: forkedId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-3',
            content: { type: 'text', text: 'Plan summary' },
          },
        },
      });
      return { sessionId: forkedId, modes: { currentModeId: 'plan', availableModes: [] } };
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const rememberedMcp = new Map<string, 'read' | 'read-write'>([[origId, 'read-write']]);
  const mcp: SessionMcpProvider = {
    servers: (access) => ({
      pier: { command: '/usr/bin/env', args: ['node', 'mcp.js'], env: { ACCESS: access } },
    }),
    remember: (id, access) => rememberedMcp.set(id, access),
    access: (id) => rememberedMcp.get(id),
  };

  const adapter = createAgyAdapter({
    profile,
    rpc,
    mcp,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const streamed: Array<{ id: string; update: NativeStreamUpdate }> = [];
  const reqId = randomUUID();
  const receipt = await adapter.fork!(origId, {
    text: 'Forked question',
    images: [{ mediaType: 'image/png', data: 'AAAA' }],
    settings: { model: 'gemini-4-neon', effort: 'low', permissionMode: 'plan' },
    requestId: reqId,
    onStream: (id, update) => streamed.push({ id, update }),
  });

  assert.equal(receipt.nativeId, forkedId);
  assert.equal(receipt.clientMessageId, reqId);
  assert.equal(receipt.turnId, undefined);
  // Omitting pierMcp inherits parent MCP access.
  assert.equal(adapter.pierMcpAccess!(forkedId), 'read-write');
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.sessionId === forkedId &&
        c.params.configId === 'thought_level' &&
        c.params.value === 'low',
    ),
  );
  assert.ok(streamed.some((s) => s.id === forkedId && s.update.type === 'delta'));

  // Flush post-fork transcript_full.jsonl starting at step_index: 2 (matches real Agy CLI behavior).
  const logsDir = join(profile, 'brain', forkedId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:05:00Z',
        content: '<USER_REQUEST>\nForked question\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:05:02Z',
        model: 'gemini-4-neon-low',
        content: 'Plan summary',
      }),
    ].join('\n') + '\n',
  );

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);

  // First read hydrates inherited prefix ONCE via session/load and merges with post-fork JSONL.
  const detail1 = await adapter.read(forkedId);
  assert.equal(loadCount, 1);
  assert.equal(detail1.turns?.length, 2);
  assert.equal(detail1.turns?.[0].id, 'inherited-0');
  assert.equal(detail1.turns?.[1].id, 'turn-2');
  assert.equal(detail1.messages[0].text, 'Original context');
  assert.equal(detail1.messages[1].text, 'Original reply');
  assert.equal(detail1.messages[2].text, 'Forked question');
  // requestId MUST anchor to the post-fork turn, NOT the inherited turn!
  assert.notEqual(detail1.messages[0].sourceMessageId, reqId);
  assert.equal(detail1.messages[2].sourceMessageId, reqId);
  assert.equal(detail1.messages[3].text, 'Plan summary');
  assert.equal(detail1.lastReplyModel, 'gemini-4-neon-low');

  // Second read hits cached inherited prefix without calling session/load again.
  const detail2 = await adapter.read(forkedId);
  assert.equal(loadCount, 1);
  assert.equal(detail2.messages.length, 4);
});

test('fork() isolates standard vs bypass transports and rejects invalid states and unsupported CLI', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fork-guards-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origId = randomUUID();
  const missingDirId = randomUUID();
  const sameIdBugId = randomUUID();
  const planForkId = randomUUID();
  const bypassForkId = randomUUID();
  seedSummaryDb(profile, [
    { id: origId, cwd: work, title: 'Bypass Parent', updatedAt: '2026-12-16 01:00:00+00:00' },
    {
      id: missingDirId,
      cwd: join(dir, 'deleted-dir'),
      title: 'Missing Dir',
      updatedAt: '2026-12-16 01:00:00+00:00',
    },
    { id: sameIdBugId, cwd: work, title: 'Same ID', updatedAt: '2026-12-16 01:00:00+00:00' },
  ]);

  const connectFlags: boolean[] = [];
  const standard = mockRpc((method, params) => {
    if (method === 'session/fork') {
      if (params.sessionId === sameIdBugId) return { sessionId: sameIdBugId };
      return { sessionId: planForkId, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/close') return {};
    throw new Error('Unexpected standard method: ' + method);
  });
  const bypass = mockRpc((method) => {
    if (method === 'session/fork') {
      return { sessionId: bypassForkId, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected bypass method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      return opts.skipPermissions ? bypass.rpc : standard.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Fork into plan mode uses standardSlot; fork into full-access uses bypassSlot without set_mode.
  const planFork = await adapter.fork!(origId, { settings: { permissionMode: 'plan' } });
  assert.equal(planFork.nativeId, planForkId);
  const bypassFork = await adapter.fork!(origId, { settings: { permissionMode: 'full-access' } });
  assert.equal(bypassFork.nativeId, bypassForkId);
  assert.deepEqual(connectFlags, [false, true]);
  assert.equal(
    bypass.calls.some((c) => c.method === 'session/set_mode'),
    false,
  );
  assert.ok(
    standard.calls.some(
      (c) =>
        c.method === 'session/set_mode' &&
        c.params.sessionId === planForkId &&
        c.params.modeId === 'plan',
    ),
  );

  // 2. Nonexistent session -> 404 session_not_found
  await assert.rejects(() => adapter.fork!(randomUUID(), {}), {
    code: 'session_not_found',
    status: 404,
  });

  // 3. Inaccessible cwd -> 409 invalid_directory
  await assert.rejects(() => adapter.fork!(missingDirId, {}), {
    code: 'invalid_directory',
    status: 409,
  });

  // 4. Unsupported permissionMode -> 409 permission_mode_unavailable
  await assert.rejects(() => adapter.fork!(origId, { settings: { permissionMode: 'unknown' } }), {
    code: 'permission_mode_unavailable',
    status: 409,
  });

  // 5. Same sessionId echoed back -> 502 agy_protocol (never mutate parent)
  await assert.rejects(() => adapter.fork!(sameIdBugId, {}), {
    code: 'agy_protocol',
    status: 502,
  });

  // 6. Older agy CLI without sessionCapabilities.fork -> 409 fork_unavailable
  const legacyRpc: AgyRpc = {
    supportsFork: false,
    async request(method) {
      throw new Error('Should not invoke ' + method);
    },
  };
  const legacyAdapter = createAgyAdapter({
    profile,
    rpc: legacyRpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => legacyAdapter.close?.());
  await assert.rejects(
    () => legacyAdapter.fork!(origId, { settings: { permissionMode: 'plan' } }),
    {
      code: 'fork_unavailable',
      status: 409,
    },
  );
});

test('agy CLI aligns active/flushed text+image sourceMessageId and never hardcodes liveText phase to final_answer before tool calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-timeline-align-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const pngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  let resolvePrompt!: (value: unknown) => void;

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => observed.push(hint));
  t.after(stop);

  const reqId = randomUUID();
  await adapter.create!(
    work,
    'Analyze these two images',
    [
      { mediaType: 'image/png', data: pngB64 },
      { mediaType: 'image/png', data: pngB64 },
    ],
    undefined,
    { requestId: reqId },
  );

  // 1. While active before disk flush, text + both images share reqId and render as one exchange.
  const activeDetail = await adapter.read(sid);
  const activeUsers = activeDetail.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    activeUsers.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', reqId],
      ['userImage', reqId],
      ['userImage', reqId],
    ],
  );
  assert.equal(selectExchanges(activeDetail.messages).length, 1);
  assert.equal(selectExchanges(activeDetail.messages)[0].prompt.length, 3);
  const firstImgKey =
    activeUsers[1].presentation?.kind === 'attachment' ? activeUsers[1].presentation.imageKey : '';
  assert.ok(firstImgKey);
  assert.deepEqual(
    Buffer.from(await adapter.readImage!(sid, firstImgKey)),
    Buffer.from(pngB64, 'base64'),
  );

  // 2. Live ACP stream without onStream: commentary before tool_call flushes as commentary (not final_answer),
  // and post-tool text without messageId uses a separate itemId without hardcoding final_answer.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Let me inspect both images.' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-img',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/tmp/a.png' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Both images are identical.' },
      },
    },
  });
  await delay(90);

  const liveTexts = observed.flatMap((c) => (c.liveText ? [c.liveText] : []));
  assert.equal(liveTexts.length, 2);
  assert.equal(liveTexts[0].text, 'Let me inspect both images.');
  assert.equal(liveTexts[0].phase, 'commentary');
  assert.equal(liveTexts[1].text, 'Both images are identical.');
  assert.equal(liveTexts[1].phase, undefined);
  assert.notEqual(liveTexts[0].itemId, liveTexts[1].itemId);

  // 3. After disk flush, submittedRequests updates text + all uploaded images to reqId so they stay one exchange.
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  const uploadDir = join(profile, 'brain', sid, '.user_uploaded');
  await mkdir(logsDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });
  const imgA = join(uploadDir, 'a.png');
  const imgB = join(uploadDir, 'b.png');
  await writeFile(imgA, Buffer.from(pngB64, 'base64'));
  await writeFile(imgB, Buffer.from(pngB64, 'base64'));
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:00:00Z',
        content: `<USER_REQUEST>\nAnalyze these two images\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- ${imgA}\n- ${imgB}\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:02Z',
        content: 'Both images are identical.',
      }),
    ].join('\n') + '\n',
  );
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);

  const flushedDetail = await adapter.read(sid);
  const flushedUsers = flushedDetail.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    flushedUsers.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', reqId],
      ['userImage', reqId],
      ['userImage', reqId],
    ],
  );
  assert.equal(selectExchanges(flushedDetail.messages).length, 1);
  assert.equal(selectExchanges(flushedDetail.messages)[0].prompt.length, 3);
  assert.equal(flushedDetail.messages.at(-1)?.phase, 'final_answer');
});

test('Agy live ACP update_steps and plan updates notify observers, survive overlay before/after disk flush, and deduplicate once persisted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-plan-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((r) => {
    resolvePrompt = r;
  });

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') return promptDone;
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => observed.push(change));
  t.after(stopObserve);

  const receipt = await adapter.create!(work, 'Plan live task');
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.turnId, undefined);
  const initialDetail = await adapter.read(sid);
  const controlTurnId = initialDetail.interruptibleTurnId!;
  assert.ok(controlTurnId);
  observed.length = 0;

  // 1. Live update_steps before transcript_full.jsonl exists.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'live-steps-1',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Inspect', status: 'in_progress' },
            { title: 'Ship', status: 'pending' },
          ],
        },
      },
    },
  });
  assert.ok(observed.some((c) => c.scope === 'messages' && c.changedTurn === controlTurnId));

  const liveOnly = await adapter.read(sid);
  const liveOnlyPlans = liveOnly.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(liveOnlyPlans.length, 1);
  assert.equal(liveOnlyPlans[0].text, '');
  assert.deepEqual(liveOnlyPlans[0].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'in_progress' },
      { text: 'Ship', status: 'pending' },
    ],
  });

  // 2. Disk flushes USER_INPUT first (turn is now flushed), BEFORE update_steps hits disk.
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const userRow = JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-16T03:00:00Z',
    content: '<USER_REQUEST>\nPlan live task\n</USER_REQUEST>',
  });
  await writeFile(join(logsDir, 'transcript_full.jsonl'), userRow + '\n');

  // Native ACP plan update also notifies observers and surfaces over flushed USER_INPUT.
  observed.length = 0;
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect', status: 'done' },
          { content: 'Ship', status: 'in_progress' },
        ],
      },
    },
  });
  assert.ok(observed.some((c) => c.scope === 'messages' && c.changedTurn === controlTurnId));

  const flushedMidTurn = await adapter.read(sid);
  const midTurnPlans = flushedMidTurn.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(midTurnPlans.length, 2);
  assert.deepEqual(midTurnPlans[1].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'completed' },
      { text: 'Ship', status: 'in_progress' },
    ],
  });

  // 3. Once transcript_full.jsonl flushes both step snapshots, overlay deduplicates with zero duplicate cards.
  const persistedRows = [
    userRow,
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-16T03:00:01Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Inspect', status: 'in_progress' },
              { title: 'Ship', status: 'pending' },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-16T03:00:02Z',
      content: 'OK',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-16T03:00:03Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Inspect', status: 'done' },
              { title: 'Ship', status: 'in_progress' },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-16T03:00:04Z',
      content: 'OK',
    }),
  ];
  await writeFile(join(logsDir, 'transcript_full.jsonl'), persistedRows.join('\n') + '\n');

  const dedupedMidTurn = await adapter.read(sid);
  assert.equal(dedupedMidTurn.messages.filter((m) => m.presentation?.kind === 'plan').length, 2);

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
  const completedDetail = await adapter.read(sid);
  assert.equal(completedDetail.messages.filter((m) => m.presentation?.kind === 'plan').length, 2);
});

test('Agy live overlay never appends an older unmatched ACP plan after a newer persisted disk plan', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-plan-order-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((r) => {
    resolvePrompt = r;
  });

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') return promptDone;
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await adapter.create!(work, 'Verify ordering');

  // ACP sends an early native `plan` (pending), then an `update_steps` tool call (completed).
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'Task A', status: 'pending' }],
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-done',
        name: 'update_steps',
        status: 'completed',
        rawInput: { steps: [{ title: 'Task A', status: 'done' }] },
      },
    },
  });

  // Disk persists USER_INPUT + only the later update_steps (ACP `plan` is never in transcript_full.jsonl).
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T03:10:00Z',
        content: '<USER_REQUEST>\nVerify ordering\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T03:10:01Z',
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: 'Task A', status: 'done' }] } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T03:10:02Z',
        content: 'OK',
      }),
    ].join('\n') + '\n',
  );

  // Latest plan MUST stay completed; the earlier unmatched pending ACP plan must NOT be appended after it.
  const midRead = await adapter.read(sid);
  const plans = midRead.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].presentation, {
    kind: 'plan',
    steps: [{ text: 'Task A', status: 'completed' }],
  });

  // If a newer live plan arrives after the matched disk snapshot, only that newer delta is appended.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-next',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Task A', status: 'done' },
            { title: 'Task B', status: 'in_progress' },
          ],
        },
      },
    },
  });
  const nextRead = await adapter.read(sid);
  const nextPlans = nextRead.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(nextPlans.length, 2);
  assert.deepEqual(nextPlans.at(-1)?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Task A', status: 'completed' },
      { text: 'Task B', status: 'in_progress' },
    ],
  });

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('Agy list() recovers from stale idle ACP disconnect, coalesces concurrent reconnects, and never swallows fresh failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-acp-lifecycle-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Reused idle connection drops right as two concurrent reconcile list() calls hit it.
  let connectCount = 0;
  let staleListCalls = 0;
  const firstSession = {
    sessionId: randomUUID(),
    title: 'Recovered Session',
    cwd: work,
    updatedAt: '2026-12-17T01:00:00Z',
  };
  let closeFirstRpc!: () => void;

  const recoveringAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount++;
      const idx = connectCount;
      if (idx === 1) {
        let isClosed = false;
        const m = mockRpc(async (method) => {
          assert.equal(method, 'session/list');
          staleListCalls++;
          if (staleListCalls === 1) return { sessions: [firstSession] };
          // Simulate idle ACP subprocess dying right as the next reconcile request lands.
          isClosed = true;
          throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
        });
        closeFirstRpc = () => {
          isClosed = true;
          m.emit(null);
          onClose?.();
        };
        return {
          ...m.rpc,
          get closed() {
            return isClosed;
          },
          async close() {
            closeFirstRpc();
          },
        };
      }
      // Small delay so concurrent callers coalesce onto this single replacement connection.
      await delay(25);
      const m = mockRpc(async (method) => {
        assert.equal(method, 'session/list');
        return { sessions: [firstSession] };
      });
      return m.rpc;
    },
  });
  t.after(() => recoveringAdapter.close?.());

  const service = new PierService(
    [{ source: profile, adapter: recoveringAdapter, label: 'Agy CLI' }],
    () => true,
  );

  // Establish connection #1.
  const initial = await service.localList('reconcile');
  assert.deepEqual(initial.issues, []);
  assert.equal(initial.sessions.length, 1);
  assert.equal(connectCount, 1);

  // Fire two concurrent reconcile scans while connection #1 dies on request -> both must
  // recover cleanly onto ONE shared connection #2 with zero sidebar issues.
  const [r1, r2] = await Promise.all([
    service.localList('reconcile'),
    service.localList('reconcile'),
  ]);
  assert.deepEqual(r1.issues, []);
  assert.deepEqual(r2.issues, []);
  assert.equal(r1.sessions.length, 1);
  assert.equal(r2.sessions.length, 1);
  assert.equal(connectCount, 2);

  // 2. Fresh connection failing on session/list must NOT retry blindly or swallow the error.
  let freshConnects = 0;
  const failingAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      freshConnects++;
      const m = mockRpc(async () => {
        m.emit(null);
        onClose?.();
        throw new PierError('agy_disconnected', 'Agy CLI ACP 连接已关闭。', 503);
      });
      return m.rpc;
    },
  });
  t.after(() => failingAdapter.close?.());

  const failingService = new PierService(
    [{ source: profile, adapter: failingAdapter, label: 'Agy CLI' }],
    () => true,
  );
  const failed = await failingService.localList('reconcile');
  assert.equal(freshConnects, 1);
  assert.equal(failed.issues.length, 1);
  assert.equal(failed.issues[0].code, 'agy_disconnected');

  // 3. Rejected connectRpc (without calling onClose) and synchronous onClose must never poison the slot.
  let flakyAttempt = 0;
  const flakyAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      flakyAttempt++;
      if (flakyAttempt === 1) {
        throw new PierError('agy_unavailable', '临时启动失败', 503);
      }
      if (flakyAttempt === 2) {
        // Synchronous onClose before promise resolves must not hit TDZ or poison slot.
        onClose?.();
        return mockRpc(() => ({ sessions: [] })).rpc;
      }
      return mockRpc(() => ({ sessions: [firstSession] })).rpc;
    },
  });
  t.after(() => flakyAdapter.close?.());

  const issues1: PierError[] = [];
  await flakyAdapter.list((e) => issues1.push(e), 'reconcile');
  assert.equal(issues1[0]?.code, 'agy_unavailable');

  const issues2: PierError[] = [];
  await flakyAdapter.list((e) => issues2.push(e), 'reconcile');
  assert.equal(issues2[0]?.code, 'agy_disconnected');

  const issues3: PierError[] = [];
  const recovered = await flakyAdapter.list((e) => issues3.push(e), 'reconcile');
  assert.deepEqual(issues3, []);
  assert.equal(recovered.length, 1);
  assert.equal(flakyAttempt, 3);
});

test('connectAgy distinguishes spawn ENOENT and early exit from live disconnect, handles grandchild stdio, and notifies onClose before close() waits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-transport-lifecycle-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Missing binary (ENOENT) must report agy_unavailable, never "ACP 连接已关闭".
  await assert.rejects(
    () => connectAgy({ profile, executable: join(dir, 'nonexistent-agy-binary') }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'agy_unavailable');
      assert.doesNotMatch(error.message, /连接已关闭/);
      return true;
    },
  );

  // 2. Process crashing during initialize must report agy_unavailable, not agy_disconnected.
  const crashCli = join(dir, 'crash-agy.mjs');
  await writeFile(
    crashCli,
    `#!/usr/bin/env node
process.stderr.write('fatal startup error\\n');
process.exit(2);
`,
    { mode: 0o755 },
  );
  await assert.rejects(
    () => connectAgy({ profile, executable: crashCli }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'agy_unavailable');
      return true;
    },
  );

  // 3. Process exiting while a grandchild still holds stdout/stderr open must still transition
  // to closed and trigger onClose promptly (not hang until 15s request timeout).
  const grandchildCli = join(dir, 'grandchild-agy.mjs');
  await writeFile(
    grandchildCli,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    return;
  }
  if (msg.method === 'session/die-with-grandchild') {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'inherit' });
    holder.unref();
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  let closedFired = 0;
  const rpcWithGrandchild = await connectAgy({ profile, executable: grandchildCli }, () => {
    closedFired++;
  });
  await assert.rejects(
    () => rpcWithGrandchild.request('session/die-with-grandchild', {}, { timeoutMs: 5_000 }),
    { code: 'agy_disconnected' },
  );
  assert.equal(rpcWithGrandchild.closed, true);
  assert.equal(closedFired, 1);

  // 4. Explicit close() must invoke onClose immediately BEFORE awaiting slow child shutdown.
  const slowExitCli = join(dir, 'slow-exit-agy.mjs');
  await writeFile(
    slowExitCli,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 200);
});
`,
    { mode: 0o755 },
  );
  let onCloseCalledSync = false;
  const slowRpc = await connectAgy({ profile, executable: slowExitCli }, () => {
    onCloseCalledSync = true;
  });
  const closing = slowRpc.close!();
  assert.equal(onCloseCalledSync, true, 'onClose must fire immediately when close() starts');
  assert.equal(slowRpc.closed, true);
  await closing;
});

test('agy CLI aligns streamed assistant sourceMessageId with flushed transcript_full.jsonl across multi-round wakeups and retires live messages without duplicates', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-stream-reconcile-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  let emitFileChange!: (change: NativeChange) => void;
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: true,
    observeFiles: async (_profile, publishChange) => {
      emitFileChange = publishChange;
      return () => {};
    },
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const timeline: string[] = [];
  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((hint) => {
    observed.push(hint);
    timeline.push(`observe:${hint.scope}`);
  });
  t.after(stopObserve);

  const reqId = randomUUID();
  const liveRows = new Map<string, LiveMessage>();
  const streamEvents: NativeStreamUpdate[] = [];
  const streamErrors: unknown[] = [];
  function applyStreamUpdate(update: NativeStreamUpdate) {
    streamEvents.push(update);
    try {
      if (update.type === 'start') {
        assert.equal(
          liveRows.has(update.messageId),
          false,
          `stream messageId must be unique: ${update.messageId}`,
        );
        liveRows.set(update.messageId, {
          id: `live:${reqId}:${update.messageId}`,
          turnId: reqId,
          anchor: 'submission',
          text: update.text ?? '',
          at: new Date().toISOString(),
        });
      } else if (update.type === 'delta') {
        const row = liveRows.get(update.messageId);
        assert.ok(row && !row.sourceMessageId, `delta must target open stream ${update.messageId}`);
        row.text += update.text;
      } else if (update.type === 'complete') {
        const row = liveRows.get(update.messageId);
        assert.ok(
          row && !row.sourceMessageId,
          `complete must target open stream ${update.messageId}`,
        );
        row.sourceMessageId = update.sourceMessageId;
        timeline.push(`complete:${update.messageId}`);
      }
    } catch (error) {
      streamErrors.push(error);
    }
  }

  await adapter.create!(work, '排查飞书插件绑定失败', [], undefined, {
    requestId: reqId,
    onStream: (_id, update) => applyStreamUpdate(update),
  });

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');

  const writeRows = async (rows: unknown[]) => {
    await writeFile(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  const userRow = {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-17T22:40:00Z',
    content: '<USER_REQUEST>\n排查飞书插件绑定失败\n</USER_REQUEST>',
  };

  // Round 1: commentary text + tool call -> commentary stream closes on tool_call.
  const commentaryText = '先运行全量单测和类型检查。';
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: commentaryText },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-test',
        name: 'run_command',
        kind: 'command',
        status: 'completed',
      },
    },
  });

  // Round 2 (exact screenshot scenario): assistant outputs progress text and pauses waiting for a
  // background review task with NO tool_call and NO end_turn yet; Agy CLI flushes PLANNER_RESPONSE to disk.
  const reviewProgressText =
    '全量单测 (14/14)、类型检查、格式检查及发布包声明严检均已通过（0 报错），正在进行第 2 轮审查复查。';
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: reviewProgressText.slice(0, 18) },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: reviewProgressText.slice(18) },
      },
    },
  });

  const round2Rows = [
    userRow,
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:05Z',
      content: commentaryText,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-17T22:40:15Z',
      content: 'ok',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:22Z',
      content: reviewProgressText,
    },
  ];
  await writeRows(round2Rows);
  timeline.length = 0;
  // Initial transcript_full.jsonl creation emits scope: 'session' from watch.ts ('add' event).
  emitFileChange({ nativeId: sid, scope: 'session' });

  // Wait for observeFiles handler to close the flushed open stream BEFORE publishing the change.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (timeline.includes('observe:session')) break;
    await delay(10);
  }
  assert.equal(liveRows.size, 2);
  for (const row of liveRows.values()) {
    assert.ok(row.sourceMessageId, 'flushed stream should be completed before read');
  }
  const completeIdx = timeline.findIndex((entry) => entry.startsWith('complete:'));
  const observeIdx = timeline.indexOf('observe:session');
  assert.ok(
    completeIdx >= 0 && observeIdx > completeIdx,
    `complete must fire before publish(change), got ${JSON.stringify(timeline)}`,
  );

  const midDetail = await adapter.read(sid);
  for (const row of liveRows.values()) {
    assert.equal(
      canonicalMessage(midDetail.messages, row),
      true,
      `expected canonical reconciliation for ${row.id}`,
    );
  }
  const projectedMid = projectLiveMessages(midDetail.messages, [...liveRows.values()]);
  assert.equal(
    projectedMid.filter((m) => m.provisional).length,
    0,
    'no provisional duplicate should remain once flushed to transcript_full.jsonl',
  );
  assert.deepEqual(
    projectedMid.filter((m) => m.role === 'assistant').map((m) => m.text),
    [commentaryText, reviewProgressText],
  );
  for (const [id, row] of [...liveRows]) {
    if (canonicalMessage(midDetail.messages, row)) liveRows.delete(id);
  }
  assert.equal(liveRows.size, 0);

  // Round 3 & 4: tool-less wakeup followed by an identical short reply ("好的。") twice in the same turn.
  // Monotonic matching must keep Round 4 provisional until its own disk row flushes (no cross-match to Round 3).
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '好的。' },
      },
    },
  });
  const round3Rows = [
    ...round2Rows,
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:00Z',
      content: '<SYSTEM_MESSAGE>wakeup 1</SYSTEM_MESSAGE>',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:05Z',
      content: '好的。',
    },
  ];
  await writeRows(round3Rows);
  timeline.length = 0;
  emitFileChange({ nativeId: sid, scope: 'messages' });
  const round3Deadline = Date.now() + 5_000;
  while (Date.now() < round3Deadline) {
    if (timeline.includes('observe:messages')) break;
    await delay(10);
  }
  const r3CompleteIdx = timeline.findIndex((entry) => entry.startsWith('complete:'));
  const r3ObserveIdx = timeline.indexOf('observe:messages');
  assert.ok(
    r3CompleteIdx >= 0 && r3ObserveIdx > r3CompleteIdx,
    `Round 3 flushed stream must close before publish(messages), got ${JSON.stringify(timeline)}`,
  );
  const round3Detail = await adapter.read(sid);
  for (const [id, row] of [...liveRows]) {
    assert.equal(canonicalMessage(round3Detail.messages, row), true);
    liveRows.delete(id);
  }

  // Round 4 streams the exact same text "好的。", NOT flushed to disk yet -> must stay open & provisional!
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '好的。' },
      },
    },
  });
  assert.equal(liveRows.size, 1);
  const round4Row = [...liveRows.values()][0];
  const beforeRound4Flush = await adapter.read(sid);
  assert.equal(
    round4Row.sourceMessageId,
    undefined,
    'unflushed identical text in Round 4 must NOT falsely match Round 3 disk message',
  );
  assert.equal(canonicalMessage(beforeRound4Flush.messages, round4Row), false);
  const projectedBeforeFlush = projectLiveMessages(beforeRound4Flush.messages, [round4Row]);
  assert.equal(projectedBeforeFlush.filter((m) => m.provisional).length, 1);

  // Now Round 4 flushes and turn finishes -> reconciles cleanly with zero duplicates!
  await writeRows([
    ...round3Rows,
    {
      step_index: 6,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T22:42:00Z',
      content: '<SYSTEM_MESSAGE>wakeup 2</SYSTEM_MESSAGE>',
    },
    {
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:42:05Z',
      content: '好的。',
    },
  ]);
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(50);

  const finalDetail = await adapter.read(sid);
  assert.ok(round4Row.sourceMessageId);
  assert.equal(canonicalMessage(finalDetail.messages, round4Row), true);
  const projectedFinal = projectLiveMessages(finalDetail.messages, [round4Row]);
  assert.equal(projectedFinal.filter((m) => m.provisional).length, 0);
  assert.deepEqual(streamErrors, []);
  assert.deepEqual(
    projectedFinal.filter((m) => m.role === 'assistant').map((m) => m.text),
    [commentaryText, reviewProgressText, '好的。', '好的。'],
  );
});

test('agy CLI scopes streamed assistant alignment per turn (with steer), retires cancelled turns, and keeps reused explicit messageIds distinct', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-stream-guards-'));
  const profile = join(dir, 'profile');
  const work = join(dir, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let promptCalls = 0;
  let resolveTurn!: (value: unknown) => void;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      promptCalls += 1;
      if (promptCalls === 2) return { stopReason: 'end_turn' };
      return new Promise((r) => {
        resolveTurn = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const reqId = randomUUID();
  const liveRows = new Map<string, LiveMessage>();
  const streamErrors: unknown[] = [];
  const receipt = await adapter.create!(work, '第一轮', [], undefined, {
    requestId: reqId,
    onStream: (_id, update) => {
      try {
        if (update.type === 'start') {
          assert.equal(liveRows.has(update.messageId), false);
          liveRows.set(update.messageId, {
            id: `live:${reqId}:${update.messageId}`,
            turnId: reqId,
            anchor: 'submission',
            text: update.text ?? '',
            at: new Date().toISOString(),
          });
        } else if (update.type === 'delta') {
          const row = liveRows.get(update.messageId);
          assert.ok(row && !row.sourceMessageId);
          row.text += update.text;
        } else if (update.type === 'complete') {
          const row = liveRows.get(update.messageId);
          assert.ok(row && !row.sourceMessageId);
          row.sourceMessageId = update.sourceMessageId;
        }
      } catch (error) {
        streamErrors.push(error);
      }
    },
  });

  // 1. Explicit messageId 'm-1' closed -> switched to 'm-2' -> reused 'm-1' in two chunks without splitting!
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '第一段' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-2',
        content: { type: 'text', text: '第二段' },
      },
    },
  });
  // Steer the active turn and reuse explicit messageId 'm-1' in two chunks!
  const steerable = (await adapter.read(sid)).steerableTurnId!;
  assert.ok(steerable);
  await adapter.send(sid, '补充引导', [], undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: steerable },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '引导后' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: '被中断' },
      },
    },
  });
  // Unflushed ghost segment that must NOT steal a subsequent external turn's identical reply.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-ghost',
        content: { type: 'text', text: '外部回复' },
      },
    },
  });

  // Cancel the turn; Agy CLI persists CANCELED PLANNER_RESPONSE for '引导后被中断', plus an external Turn 3 exists on disk.
  resolveTurn({ stopReason: 'cancelled' });
  await delay(30);

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:50:00Z',
        content: '<USER_REQUEST>\n第一轮\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:50:01Z',
        content: '第一段',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:50:02Z',
        content: '第二段',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:50:03Z',
        content: '<USER_REQUEST>\n补充引导\n</USER_REQUEST>',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: '2026-12-17T22:50:04Z',
        content: '引导后被中断',
      },
      {
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T22:51:00Z',
        content: '<USER_REQUEST>\n外部终端提问\n</USER_REQUEST>',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T22:51:01Z',
        content: '外部回复',
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );

  // Reused 'm-1' chunks must stay merged in one stream (4 total streams: m-1, m-2, m-1-*, m-ghost).
  assert.equal(liveRows.size, 4);
  const steeredStream = [...liveRows.values()].find((r) => r.text === '引导后被中断');
  assert.ok(steeredStream?.sourceMessageId, 'cancelled turn must close open stream');
  const ghostStream = liveRows.get('m-ghost')!;
  assert.ok(ghostStream.sourceMessageId);

  const detail = await adapter.read(sid);
  assert.equal(
    canonicalMessage(detail.messages, steeredStream),
    true,
    'post-steer CANCELED reply must reconcile cleanly',
  );
  assert.equal(
    canonicalMessage(detail.messages, ghostStream),
    false,
    'unflushed segment from Turn 1 must NOT match external Turn 3 reply',
  );
  assert.deepEqual(streamErrors, []);
  const externalReply = detail.messages.find((m) => m.text === '外部回复');
  assert.equal(externalReply?.sourceMessageId, 'step-6');
});

test('Agy early streaming receipt omits synthetic turnId so clientMessageId correlates with persisted turn', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-stream-correlate-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  let resolvePrompt!: (value: unknown) => void;
  const promptDone = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const { rpc } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'live-1',
              content: { type: 'text', text: 'Streaming...' },
            },
          },
        });
      });
      return promptDone;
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

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  const receipt = await adapter.create!(profile, 'Run delegated task', [], undefined, {
    requestId,
  });
  assert.deepEqual(receipt, { nativeId: sid, clientMessageId: requestId });
  const runningDetail = await adapter.read(sid);
  assert.ok(runningDetail.interruptibleTurnId);
  assert.ok(runningDetail.steerableTurnId);

  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:00:00Z',
        content: 'Run delegated task',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:00:01Z',
        content: 'Checking...',
        tool_calls: [{ name: 'ls' }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T10:00:02Z',
        content: 'Delegated task done',
      }),
    ].join('\n') + '\n',
  );
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(30);

  const completed = transitions.find((c) => c.transition?.type === 'turn.completed');
  assert.equal(completed?.transition?.turnId, 'turn-0');
  const detail = await adapter.read(sid);
  const sourceMsg = detail.messages.find(
    (m) => m.role === 'user' && m.sourceMessageId === receipt.clientMessageId && !m.provisional,
  );
  assert.equal(sourceMsg?.turnId, 'turn-0');
  assert.equal(detail.turns?.find((turn) => turn.id === sourceMsg!.turnId)?.status, 'completed');
});

test('Agy ACP disconnect overrides running disk turn status across read, readObserved, and readHistory', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-disconnect-running-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  const { rpc, emit } = mockRpc((method, _params, send) => {
    if (method === 'session/new') return { sessionId: sid };
    if (method === 'session/prompt') {
      queueMicrotask(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'live-1',
              content: { type: 'text', text: 'Working...' },
            },
          },
        });
      });
      return new Promise(() => {});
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

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  await adapter.create!(profile, 'Disconnect mid-run', [], undefined, { requestId });

  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:05:00Z',
        content: 'Disconnect mid-run',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:05:01Z',
        content: 'Working...',
      }),
    ].join('\n') + '\n',
  );

  emit(null);
  await delay(30);

  const failedEvent = transitions.find((c) => c.transition?.type === 'turn.failed');
  assert.equal(failedEvent?.transition?.turnId, 'turn-0');

  const detail = await adapter.read(sid);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');

  const observed = await adapter.readObserved!(sid, {
    changedTurns: ['turn-0'],
    rewritten: false,
  });
  assert.equal(observed.detail.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');

  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:05:00Z',
        content: 'Disconnect mid-run',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-17T10:05:01Z',
        content: 'Working...',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T10:06:00Z',
        content: 'Later turn',
      }),
    ].join('\n') + '\n',
  );
  const recent = await adapter.read(sid, { recentTurns: 1 });
  assert.ok(recent.history?.before);
  const page = await adapter.readHistory!(sid, { turns: 1, before: recent.history!.before! });
  assert.equal(page.turns?.find((turn) => turn.id === 'turn-0')?.status, 'failed');
});

test('Agy steered turn emits completion for the final steered turn while preserving original request correlation', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-steer-terminal-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  let resolveInitial!: (value: unknown) => void;
  const initialDone = new Promise((resolve) => {
    resolveInitial = resolve;
  });
  let promptCalls = 0;
  const { rpc } = mockRpc((method, _params, send) => {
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
        return initialDone;
      }
      return { stopReason: 'end_turn' };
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

  const transitions: NativeChange[] = [];
  t.after(
    await adapter.observe!((change) => {
      if (change.transition) transitions.push(change);
    }),
  );

  const requestId = randomUUID();
  const receipt = await adapter.create!(profile, 'Initial prompt', [], undefined, { requestId });
  assert.deepEqual(receipt, { nativeId: sid, clientMessageId: requestId });

  const running = await adapter.read(sid);
  assert.ok(running.steerableTurnId);
  const steerRequestId = randomUUID();
  const steerReceipt = await adapter.send(sid, 'Please revise', [], undefined, {
    requestId: steerRequestId,
    delivery: { mode: 'steer', turnId: running.steerableTurnId },
  });
  assert.deepEqual(steerReceipt, {
    nativeId: sid,
    turnId: running.steerableTurnId,
    clientMessageId: steerRequestId,
  });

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

  resolveInitial({ stopReason: 'end_turn' });
  await delay(30);

  const completed = transitions.find((c) => c.transition?.type === 'turn.completed');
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

test('Agy external writer running activity aligns last persisted turn to running without mutating cache', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-ext-running-'));
  const cwd = await mkdtemp(join(tmpdir(), 'agy-ext-cwd-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sid = randomUUID();
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:38:22Z',
        content: '<USER_REQUEST>\nExternal run\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:39:00Z',
        content: 'Intermediate answer.',
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  seedSummaryDb(profile, [
    {
      id: sid,
      cwd,
      title: 'External Run',
      updatedAt: '2026-12-17T14:39:00Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 1,
    },
  ]);

  let externalActive = true;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => (externalActive ? new Set([sid]) : new Set()),
  });
  t.after(() => adapter.close?.());

  const whileRunning = await adapter.read(sid);
  assert.equal(whileRunning.session.activity.state, 'running');
  assert.equal(whileRunning.turns?.[0]?.status, 'running');

  externalActive = false;
  const afterIdle = await adapter.read(sid);
  assert.equal(afterIdle.session.activity.state, 'idle');
  assert.equal(afterIdle.turns?.[0]?.status, 'completed');
});

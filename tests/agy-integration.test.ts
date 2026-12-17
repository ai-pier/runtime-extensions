import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createAgyAdapter, type AgyRpc } from '../packages/agy/src/index.ts';
import type { ReplyModels } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

const models: ReplyModels = {
  controls: { model: true, effort: true },
  current: { model: 'gemini-4-neon', effort: 'high' },
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'high', description: 'High' },
      ],
      defaultEffort: 'high',
      acceptsImages: true,
    },
  ],
};

test('Agy CLI full HTTP daemon flow: runtime discovery, create, stream, approval, interrupt, pagination, and tool body', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-http-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const zeroForkSid = randomUUID();
  const promptForkSid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  const promptResolvers = new Map<string, (value: unknown) => void>();
  let forkCount = 0;
  let cancelled = false;
  const setModes: Array<{ sessionId: string; modeId: string }> = [];
  const decided: Array<{ id: string | number; result: unknown }> = [];

  const rpc: AgyRpc = {
    async request(method, params = {}) {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/fork') {
        forkCount += 1;
        const nextId = forkCount === 1 ? zeroForkSid : promptForkSid;
        return { sessionId: nextId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/set_mode') {
        setModes.push({
          sessionId: String(params.sessionId),
          modeId: String(params.modeId),
        });
        return {};
      }
      if (method === 'session/set_config_option') return {};
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: String(params.sessionId ?? sid) };
      }
      if (method === 'session/load') {
        const targetId = String(params.sessionId ?? sid);
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: targetId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Turn one' },
            },
          },
        });
        return { sessionId: targetId, modes: { currentModeId: 'plan', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        const targetId = String(params.sessionId ?? sid);
        return new Promise((r) => {
          promptResolvers.set(targetId, r);
        });
      }
      throw new Error('Unexpected ACP method: ' + method);
    },
    notify(method, params) {
      if (method === 'session/cancel' && params?.sessionId === sid) {
        cancelled = true;
        promptResolvers.get(sid)?.({ stopReason: 'cancelled' });
      }
    },
    respond(id, result) {
      decided.push({ id, result });
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    mcp: journal.sessionMcp(profile, () => ({})),
    watchFiles: false,
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  // 1. Runtime discovery & permission modes & models
  const runtimes = await client.runtimes();
  assert.deepEqual(runtimes, [{ id: 'agy', label: 'Agy CLI', canCreate: true, canFork: true }]);
  const modes = await client.permissionModes('agy');
  assert.ok(modes.some((m) => m.id === 'default' && m.isDefault));
  assert.ok(modes.some((m) => m.id === 'accept-edits'));
  assert.ok(modes.some((m) => m.id === 'full-access' && m.requiresConfirmation));
  const createModels = await client.createModels('agy', work);
  assert.equal(createModels.models[0].id, 'gemini-4-neon');

  // 2. Create session via HTTP API
  const createReqId = randomUUID();
  const receipt = await client.create('agy', work, 'Hello Agy', createReqId, {
    settings: { model: 'gemini-4-neon', effort: 'low', permissionMode: 'default' },
  });
  const publicId = receipt.sessionId!;
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.clientMessageId, createReqId);
  assert.equal(receipt.turnId, undefined);

  // 3. Stream live assistant chunks & verify live endpoint
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'step-1',
        content: { type: 'text', text: 'Streaming hello' },
      },
    },
  });
  const live = await client.readLive(publicId);
  assert.equal(live.messages.length, 1);
  assert.equal(live.messages[0].text, 'Streaming hello');

  // 4. Permission approval via HTTP API
  emit({
    jsonrpc: '2.0',
    id: 'p-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: {
        toolCallId: 'c-1',
        name: 'run_command',
        kind: 'execute',
        title: 'ls -la',
        rawInput: { CommandLine: 'ls -la' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  const approvals = await client.approvals(publicId);
  assert.equal(approvals.length, 1);
  await client.decide(publicId, approvals[0].key, 'accept', randomUUID());
  assert.deepEqual(decided, [
    { id: 'p-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
  ]);

  // 5. Interrupt running turn via HTTP API
  const runningDetail = await client.read(publicId);
  assert.ok(runningDetail.interruptibleTurnId);
  await client.interrupt(publicId, runningDetail.interruptibleTurnId, randomUUID());
  assert.equal(cancelled, true);
  await delay(30);

  // 6. Seed 2 persisted turns on disk and verify bounded pagination & on-demand tool body via HTTP API
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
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
  db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, 'Agy Test', 'Hello Agy', 5, '2026-12-14 05:00:00+00:00', ?, 'CASCADE_RUN_STATUS_IDLE', '', 0, 0)`,
  ).run(sid, JSON.stringify(['file://' + work]));
  db.close();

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
        created_at: '2026-12-14T05:00:00Z',
        content: '<USER_REQUEST>\nTurn one\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:00:01Z',
        model: 'gemini-4-neon-low',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-14T05:00:02Z',
        content: work,
      }),
      JSON.stringify({
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T05:01:00Z',
        content: '<USER_REQUEST>\nTurn two\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:01:01Z',
        model: 'gemini-4-neon-high',
        content: 'Second reply',
      }),
    ].join('\n') + '\n',
  );

  const bounded = await client.read(publicId, { recentTurns: 1, toolBodies: 'on-demand' });
  assert.equal(bounded.turns?.length, 1);
  assert.ok(bounded.history?.before);
  assert.equal(bounded.messages.at(-1)?.text, 'Second reply');

  const older = await client.readHistory(publicId, {
    turns: 1,
    before: bounded.history.before,
    toolBodies: 'on-demand',
  });
  const toolMsg = older.messages.find((m) => m.presentation?.kind === 'tool');
  assert.ok(toolMsg && toolMsg.presentation?.kind === 'tool' && toolMsg.presentation.bodyRef);
  const body = await client.readToolBody(publicId, toolMsg.presentation.bodyRef);
  assert.equal(body.output, work);

  // 7. Native HTTP fork flow: canFork advertised, zero-turn plan fork, and prompt fork with live stream
  assert.equal(bounded.canFork, true);
  assert.equal(bounded.forkRequiresPrompt, undefined);

  const zeroFork = await client.fork(publicId, randomUUID(), {
    settings: { permissionMode: 'plan' },
  });
  assert.equal(zeroFork.nativeId, zeroForkSid);
  assert.equal(zeroFork.turnId, undefined);
  assert.ok(zeroFork.sessionId && zeroFork.sessionId !== publicId);
  assert.ok(setModes.some((m) => m.sessionId === zeroForkSid && m.modeId === 'plan'));
  const zeroForkDetail = await client.read(zeroFork.sessionId);
  assert.equal(zeroForkDetail.replySelection?.permissionMode, 'plan');
  assert.equal(zeroForkDetail.messages[0]?.text, 'Turn one');

  const promptForkReqId = randomUUID();
  const promptFork = await client.fork(publicId, promptForkReqId, {
    text: 'Read-only fork prompt',
    settings: { permissionMode: 'plan' },
  });
  assert.equal(promptFork.nativeId, promptForkSid);
  assert.equal(promptFork.clientMessageId, promptForkReqId);
  assert.equal(promptFork.turnId, undefined);
  assert.ok(promptFork.sessionId && promptFork.sessionId !== publicId);
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: promptForkSid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'step-9',
        content: { type: 'text', text: 'Forked stream reply' },
      },
    },
  });
  const forkLive = await client.readLive(promptFork.sessionId);
  assert.equal(forkLive.messages[0]?.text, 'Forked stream reply');
  promptResolvers.get(promptForkSid)?.({ stopReason: 'end_turn' });
  await delay(20);
});

test('Agy CLI HTTP daemon retires live_messages without duplicates when transcript_full.jsonl flushes mid-turn and across wakeups', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-dedup-http-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  let resolvePrompt!: (value: unknown) => void;

  const rpc: AgyRpc = {
    async request(method) {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      if (method === 'session/close') return {};
      throw new Error('Unexpected ACP method: ' + method);
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  let emitFileChange!: (change: { nativeId: string; scope: 'session' | 'messages' }) => void;
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: true,
    observeFiles: async (_profile, publishChange) => {
      emitFileChange = publishChange;
      return () => {};
    },
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  const receipt = await client.create('agy', work, '排查重复渲染', randomUUID());
  const publicId = receipt.sessionId!;

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  const writeRows = async (rows: unknown[]) => {
    await writeFile(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  // Round 1: commentary + tool call
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '第一步检查。' },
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
        toolCallId: 'call-1',
        name: 'run_command',
        kind: 'command',
        status: 'completed',
      },
    },
  });

  // Round 2: progress reply paused waiting for a background task (no tool_call, no end_turn)
  const round2Text = '全量单测已通过，正在进行第 2 轮复查。';
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: round2Text.slice(0, 8) },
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
        content: { type: 'text', text: round2Text.slice(8) },
      },
    },
  });

  const beforeFlush = await client.read(publicId);
  assert.ok(beforeFlush.messages.some((m) => m.provisional && m.text === round2Text));

  const round2Rows = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-17T22:40:00Z',
      content: '<USER_REQUEST>\n排查重复渲染\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:05Z',
      content: '第一步检查。',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-17T22:40:10Z',
      content: 'ok',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:20Z',
      content: round2Text,
    },
  ];
  await writeRows(round2Rows);
  emitFileChange({ nativeId: sid, scope: 'session' });

  // Wait for observeFiles handler to close the flushed stream, then verify zero duplicates on the very first read.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const live = await client.readLive(publicId);
    if (live.messages.length === 0 || live.messages.every((m) => Boolean(m.sourceMessageId))) {
      break;
    }
    await delay(10);
  }
  const midDetail = await client.read(publicId);
  assert.equal(
    midDetail.messages.filter((m) => m.provisional).length,
    0,
    'flushed assistant messages must retire provisional live_messages with zero duplicates',
  );
  assert.deepEqual(
    midDetail.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    ['第一步检查。', round2Text],
  );
  assert.equal((await client.readLive(publicId)).messages.length, 0);

  // Round 3: tool-less wakeup streams a new assistant message without PK collision in live_messages.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '复查已通过。' },
      },
    },
  });
  const round3Live = await client.read(publicId);
  assert.deepEqual(
    round3Live.messages.filter((m) => m.provisional).map((m) => m.text),
    ['复查已通过。'],
  );

  await writeRows([
    ...round2Rows,
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:00Z',
      content: '<SYSTEM_MESSAGE>wakeup</SYSTEM_MESSAGE>',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:05Z',
      content: '复查已通过。',
    },
  ]);
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(50);

  const finalDetail = await client.read(publicId);
  assert.equal(finalDetail.messages.filter((m) => m.provisional).length, 0);
  assert.deepEqual(
    finalDetail.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    ['第一步检查。', round2Text, '复查已通过。'],
  );
  assert.equal((await client.readLive(publicId)).messages.length, 0);
});

test('Agy CLI HTTP daemon preserves cross-turn reused explicit messageIds and keeps delayed tool_call_update from splitting replies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-stream-edge-http-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  let resolvePrompt!: (value: unknown) => void;

  const rpc: AgyRpc = {
    async request(method) {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: sid };
      }
      if (method === 'session/prompt') {
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected ACP method: ' + method);
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  const writeRows = async (rows: unknown[]) => {
    await writeFile(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  // Turn 1: streams explicit messageId 'm-1' ("Alpha"), flushes to disk, and completes.
  const turn1 = await client.create('agy', work, 'Turn 1', randomUUID());
  const publicId = turn1.sessionId!;
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: 'Alpha' },
      },
    },
  });
  const turn1Rows = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-17T23:00:00Z',
      content: '<USER_REQUEST>\nTurn 1\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T23:00:01Z',
      content: 'Alpha',
    },
  ];
  await writeRows(turn1Rows);
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(40);

  const afterTurn1 = await client.read(publicId);
  assert.deepEqual(
    afterTurn1.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    ['Alpha'],
  );
  assert.equal((await client.readLive(publicId)).messages.length, 0);

  // Turn 2: reuses the SAME explicit messageId 'm-1' ("Beta"), then calls tool 'c1' BEFORE disk flush.
  // EventStore.overlay() must NOT delete Beta by matching Turn 1's Alpha!
  await client.send(publicId, 'Turn 2', randomUUID());
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-1',
        content: { type: 'text', text: 'Beta' },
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
        toolCallId: 'c1',
        name: 'run_command',
        kind: 'command',
        status: 'in_progress',
      },
    },
  });

  const midTurn2 = await client.read(publicId);
  assert.ok(
    midTurn2.messages.some((m) => m.provisional && m.text === 'Beta'),
    'unflushed Turn 2 reply reusing explicit messageId m-1 must stay visible',
  );
  assert.equal((await client.readLive(publicId)).messages.length, 1);

  // Delayed tool_call_update for already-seen 'c1' arrives BETWEEN two chunks of 'step-3' ("hello " + "world").
  // It must NOT split the active stream or leave a trailing provisional "world".
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'step-3',
        content: { type: 'text', text: 'hello ' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        name: 'run_command',
        kind: 'command',
        status: 'completed',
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
        messageId: 'step-3',
        content: { type: 'text', text: 'world' },
      },
    },
  });

  const turn2Live = await client.readLive(publicId);
  assert.deepEqual(
    turn2Live.messages.map((m) => m.text),
    ['Beta', 'hello world'],
  );

  // Flush Turn 2 to disk and complete the turn -> zero provisional duplicates remain.
  await writeRows([
    ...turn1Rows,
    {
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-17T23:01:00Z',
      content: '<USER_REQUEST>\nTurn 2\n</USER_REQUEST>',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T23:01:01Z',
      content: 'Beta',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-17T23:01:02Z',
      content: 'ok',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T23:01:03Z',
      content: 'hello world',
    },
  ]);
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(40);

  const afterTurn2 = await client.read(publicId);
  assert.equal(afterTurn2.messages.filter((m) => m.provisional).length, 0);
  assert.deepEqual(
    afterTurn2.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    ['Alpha', 'Beta', 'hello world'],
  );
  assert.equal((await client.readLive(publicId)).messages.length, 0);
});

test('Agy CLI HTTP daemon aligns full ACP replay without transcript_full.jsonl and bounds sourceMessageId length', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-replay-align-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  let resolvePrompt!: (value: unknown) => void;
  let replayIncludesTurn2 = false;

  const rpc: AgyRpc = {
    async request(method) {
      if (method === 'session/list') {
        return {
          sessions: [
            {
              sessionId: sid,
              cwd: work,
              title: 'Replay Session',
              updatedAt: '2026-12-17T23:00:00Z',
            },
          ],
        };
      }
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: sid };
      }
      if (method === 'session/load') {
        const updates: Array<Record<string, unknown>> = [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'q1' } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a1' } },
        ];
        if (replayIncludesTurn2) {
          updates.push(
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'q2' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a2' } },
          );
        }
        for (const update of updates) {
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update },
          });
        }
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected ACP method: ' + method);
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  const listed = await client.list();
  const publicId = listed.sessions[0].id;
  const req2 = randomUUID();
  await client.send(publicId, 'q2', req2);

  // Explicit 245-char messageId must still produce a bounded sourceMessageId (<= 256 chars for remote live wire schema).
  const longMessageId = 'm'.repeat(245);
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: longMessageId,
        content: { type: 'text', text: 'a2' },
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
        toolCallId: 'tc-long',
        name: 'run_command',
        kind: 'command',
        status: 'completed',
      },
    },
  });

  const liveMid = await client.readLive(publicId);
  assert.equal(liveMid.messages.length, 1);
  assert.ok(liveMid.messages[0].sourceMessageId);
  assert.ok(
    liveMid.messages[0].sourceMessageId.length <= 256,
    `sourceMessageId must stay within 256-char wire limit, got ${liveMid.messages[0].sourceMessageId.length}`,
  );

  // Finish turn without creating transcript_full.jsonl; full ACP replay returns [q1/a1, q2/a2].
  replayIncludesTurn2 = true;
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(40);

  const afterReplay = await client.read(publicId);
  assert.equal(
    afterReplay.messages.filter((m) => m.provisional).length,
    0,
    'full ACP replay without transcript_full.jsonl must retire provisional a2 cleanly',
  );
  assert.deepEqual(
    afterReplay.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'q1'],
      ['assistant', 'a1'],
      ['user', 'q2'],
      ['assistant', 'a2'],
    ],
  );
  const q2User = afterReplay.messages.find((m) => m.role === 'user' && m.text === 'q2');
  assert.equal(q2User?.sourceMessageId, req2);
  assert.equal((await client.readLive(publicId)).messages.length, 0);
});

test('Agy CLI keeps ACP replay boundaries aligned across delayed tool_call_update/thought/plan, bounds reused 256-char messageIds, handles same-text steer, and avoids duplicate retry user input', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-replay-boundaries-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const retrySid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  let resolvePrompt!: (value: unknown) => void;
  let promptSeq = 0;
  const recordedUpdates: Array<Record<string, unknown>> = [];
  let retryPromptSeq = 0;
  let resolveRetryPrompt!: (value: unknown) => void;

  const rpc: AgyRpc = {
    async request(method, params = {}) {
      const targetId = String(params.sessionId ?? sid);
      if (method === 'session/list') {
        return {
          sessions: [
            {
              sessionId: sid,
              cwd: work,
              title: 'Replay Boundaries',
              updatedAt: '2026-12-17T23:00:00Z',
            },
            {
              sessionId: retrySid,
              cwd: work,
              title: 'Retry Session',
              updatedAt: '2026-12-17T23:00:00Z',
            },
          ],
        };
      }
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: targetId };
      }
      if (method === 'session/load') {
        for (const update of recordedUpdates) {
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: targetId, update },
          });
        }
        return { sessionId: targetId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        if (targetId === retrySid) {
          retryPromptSeq += 1;
          if (retryPromptSeq === 1) throw new Error('transient prompt failure');
          return new Promise((r) => {
            resolveRetryPrompt = r;
          });
        }
        promptSeq += 1;
        if (promptSeq === 2) {
          recordedUpdates.push({
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '继续' },
          });
          return { stopReason: 'end_turn' };
        }
        recordedUpdates.push({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '继续' },
        });
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected ACP method: ' + method);
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  const sessions = (await client.list()).sessions;
  const replayPublicId = sessions.find((s) => s.nativeId === sid)!.id;
  const retryPublicId = sessions.find((s) => s.nativeId === retrySid)!.id;

  const pushAndEmit = (update: Record<string, unknown>) => {
    recordedUpdates.push(update);
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });
  };

  // 1. Start turn with "继续", stream a 256-char explicit messageId, then tool_call + delayed tool_call_update
  //    between chunks of step-3, then thought + plan, then same-text steer "继续" + reused 256-char messageId.
  const req1 = randomUUID();
  const receipt = await client.send(replayPublicId, '继续', req1);
  const max256Id = 'x'.repeat(256);

  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    messageId: max256Id,
    content: { type: 'text', text: 'A' },
  });
  pushAndEmit({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    name: 'run_command',
    kind: 'command',
    status: 'in_progress',
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'step-3',
    content: { type: 'text', text: 'hello ' },
  });
  pushAndEmit({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'c1',
    name: 'run_command',
    kind: 'command',
    status: 'completed',
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'step-3',
    content: { type: 'text', text: 'world' },
  });
  pushAndEmit({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'thinking next' },
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'after thought' },
  });
  pushAndEmit({
    sessionUpdate: 'plan',
    entries: [{ content: 'Step 1', status: 'in_progress' }],
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'after plan' },
  });

  // Same-text steer "继续" followed by reused 256-char explicit messageId!
  const steerableTurnId = (await client.read(replayPublicId)).steerableTurnId!;
  assert.ok(steerableTurnId);
  await client.send(replayPublicId, '继续', randomUUID(), {
    delivery: { mode: 'steer', turnId: steerableTurnId },
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    messageId: max256Id,
    content: { type: 'text', text: 'B1' },
  });
  pushAndEmit({
    sessionUpdate: 'agent_message_chunk',
    messageId: max256Id,
    content: { type: 'text', text: 'B2' },
  });

  const liveBeforeEnd = await client.readLive(replayPublicId);
  for (const row of liveBeforeEnd.messages) {
    const rawMsgPart = row.id.split(':').slice(2).join(':');
    assert.ok(
      rawMsgPart.length <= 256,
      `live messageId must stay <= 256 chars, got ${rawMsgPart.length}`,
    );
    if (row.sourceMessageId) {
      assert.ok(row.sourceMessageId.length <= 256);
    }
  }
  assert.ok(liveBeforeEnd.messages.some((m) => m.text === 'B1B2'));

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(40);

  const replayedDetail = await client.read(replayPublicId);
  assert.equal(
    replayedDetail.messages.filter((m) => m.provisional).length,
    0,
    'ACP replay must reconcile every assistant segment without provisional duplicates',
  );
  assert.deepEqual(
    replayedDetail.messages
      .filter((m) => m.role === 'assistant' && m.nativeType === 'agentMessage')
      .map((m) => m.text),
    ['A', 'hello world', 'after thought', 'after plan', 'B1B2'],
  );
  const firstUser = replayedDetail.messages.find((m) => m.role === 'user');
  assert.equal(
    firstUser?.sourceMessageId,
    req1,
    'same-text steer must not steal original requestId',
  );
  assert.equal((await client.readLive(replayPublicId)).messages.length, 0);

  // 2. Failed first prompt (unanchored) followed by retry whose USER_INPUT flushes to transcript_full.jsonl
  //    must NOT duplicate the live user message.
  await assert.rejects(() => client.send(retryPublicId, '重试输入', randomUUID()));
  const retryReq = randomUUID();
  await client.send(retryPublicId, '重试输入', retryReq);

  const retryLogsDir = join(profile, 'brain', retrySid, '.system_generated', 'logs');
  await mkdir(retryLogsDir, { recursive: true });
  await writeFile(
    join(retryLogsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-17T23:10:00Z',
      content: '<USER_REQUEST>\n重试输入\n</USER_REQUEST>',
    }) + '\n',
  );

  const retryMid = await client.read(retryPublicId);
  assert.deepEqual(
    retryMid.messages.filter((m) => m.role === 'user').map((m) => [m.text, m.sourceMessageId]),
    [['重试输入', retryReq]],
  );
  resolveRetryPrompt({ stopReason: 'end_turn' });
  await delay(30);
});

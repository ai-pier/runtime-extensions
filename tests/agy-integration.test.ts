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
  assert.ok(receipt.turnId);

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
  await client.interrupt(publicId, receipt.turnId!, randomUUID());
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

  const promptFork = await client.fork(publicId, randomUUID(), {
    text: 'Read-only fork prompt',
    settings: { permissionMode: 'plan' },
  });
  assert.equal(promptFork.nativeId, promptForkSid);
  assert.ok(promptFork.turnId);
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

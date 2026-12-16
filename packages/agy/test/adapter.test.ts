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
  type NativeChange,
  type NativeStreamUpdate,
  type ReplyModels,
  type SessionMcpProvider,
} from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import extension from '../src/extension.ts';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';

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
    async request(method, params = {}) {
      calls.push({ method, params });
      return handler(method, params, emit);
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
  sessions: Array<{ id: string; cwd: string; title: string; updatedAt: string; status?: string }>,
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
     VALUES (?, ?, ?, 2, ?, ?, ?, '', 0, 0)`,
  );
  for (const s of sessions) {
    stmt.run(
      s.id,
      s.title,
      s.title,
      s.updatedAt,
      JSON.stringify(['file://' + s.cwd]),
      s.status ?? 'CASCADE_RUN_STATUS_IDLE',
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
  assert.ok(receipt.turnId);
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
  assert.equal(waitingDetail.interruptibleTurnId, receipt.turnId);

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
    sourceMessageId: 'step-1',
  });
  assert.ok(observed.some((c) => c.transition?.type === 'turn.completed'));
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

  // Unlock -> reply succeeds and interrupt targets exact active turnId
  locked = false;
  const receipt = await adapter.send(sid, 'continue');
  assert.ok(receipt.turnId);
  const runningDetail = await adapter.read(sid);
  assert.equal(runningDetail.interruptibleTurnId, receipt.turnId);

  await assert.rejects(() => adapter.interrupt!(sid, 'wrong-turn-id'), {
    code: 'turn_changed',
    status: 409,
  });

  await adapter.interrupt!(sid, receipt.turnId!);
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

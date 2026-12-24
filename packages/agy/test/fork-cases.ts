import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type NativeStreamUpdate, type SessionMcpProvider } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels, seedSummaryDb } from './cli-fixture.ts';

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
    {
      id: 'agy',
      label: 'Agy CLI',
      sourceBindingId: service.sourceAgents[0].prefix,
      canCreate: true,
      canListModels: true,
      canFork: true,
      supportsPierMcp: true,
    },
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

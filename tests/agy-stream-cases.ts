import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createAgyAdapter, type AgyRpc } from '../packages/agy/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

import { models } from './agy-http-fixture.ts';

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

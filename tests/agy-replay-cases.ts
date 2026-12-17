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

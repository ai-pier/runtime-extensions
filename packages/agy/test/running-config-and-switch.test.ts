import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import type { AgyRpc } from '../src/transport.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';

test('Agy CLI keeps canConfigureReply and replyModels available during active turn and reconnects when live config switch fails', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-running-config-'));
  const cwd = join(profile, 'workspace');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sessionId = randomUUID();
  seedSummaryDb(profile, [
    { id: sessionId, cwd, title: 'Live Agy', updatedAt: '2026-12-29T10:00:00.000Z' },
  ]);

  let releasePrompt: (() => void) | undefined;
  let resumeCount = 0;
  let failNextLiveSetOption = false;
  const setOptionCalls: Array<{ configId: string; value: string }> = [];
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();

  const rpc: AgyRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'session/resume') {
        resumeCount += 1;
        return {
          sessionId,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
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
        return { sessionId };
      }
      if (method === 'session/close') return {};
      if (method === 'session/set_config_option') {
        setOptionCalls.push({ configId: String(p.configId), value: String(p.value) });
        if (failNextLiveSetOption) {
          failNextLiveSetOption = false;
          throw new PierError(
            'agy_protocol',
            'Mid-session thought_level switch requires resume.',
            502,
          );
        }
        return {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: String(p.value),
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      if (method === 'session/prompt') {
        if (!releasePrompt) {
          for (const observer of observers) {
            observer({
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'working...' },
                },
              },
            });
          }
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
        }
        return { stopReason: 'end_turn' };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
    notify() {},
    respond() {},
    respondError() {},
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const adapter = createAgyAdapter({
    profile,
    rpc,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // 1. Start a turn and verify active turn exposes canConfigureReply: true and allows replyModels()
  const turn1Req = randomUUID();
  const turn1 = await adapter.send(sessionId, 'first turn', [], undefined, {
    requestId: turn1Req,
  });
  assert.equal(turn1.clientMessageId, turn1Req);
  const runningDetail = await adapter.read(sessionId);
  assert.equal(runningDetail.canConfigureReply, true);
  assert.ok(runningDetail.interruptibleTurnId);
  const runningCatalog = await adapter.replyModels!(sessionId);
  assert.equal(runningCatalog.models[0]?.id, 'gemini-4-neon');

  // Finish turn 1
  releasePrompt!();
  await t.waitFor(
    async () => {
      const settled = await adapter.read(sessionId);
      assert.equal(settled.interruptibleTurnId, undefined);
    },
    { interval: 10, timeout: 3000 },
  );

  // 2. On next turn, simulate live set_config_option rejection -> adapter unloads, resumes, and retries
  assert.equal(resumeCount, 1);
  failNextLiveSetOption = true;
  await adapter.send(
    sessionId,
    'second turn with low effort',
    [],
    { effort: 'low' },
    { requestId: randomUUID() },
  );
  assert.equal(
    resumeCount,
    2,
    'adapter must cleanly unload + resume when live config switch fails',
  );
  assert.deepEqual(setOptionCalls, [
    { configId: 'thought_level', value: 'low' },
    { configId: 'thought_level', value: 'low' },
  ]);
  const updated = await adapter.read(sessionId);
  assert.equal(updated.replySelection?.effort, 'low');

  // P1-04: explicit serviceTier fails closed on create, send, and fork
  for (const tier of ['priority', '']) {
    const badSettings = { serviceTier: tier } as unknown as Record<string, unknown>;
    await assert.rejects(adapter.create!(cwd, 'bad', [], badSettings), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
    await assert.rejects(adapter.send(sessionId, 'bad', [], badSettings), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
    await assert.rejects(adapter.fork!(sessionId, { text: 'bad', settings: badSettings }), {
      code: 'reply_settings_unavailable',
      status: 409,
    });
  }
});

test('Agy serializes concurrent sends during async resume/config (P1-06) and fails closed on silent config mismatch (P1-08)', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-race-mismatch-'));
  const cwd = join(profile, 'workspace');
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sessionId = randomUUID();
  seedSummaryDb(profile, [
    { id: sessionId, cwd, title: 'Race & Mismatch', updatedAt: '2026-12-29T10:00:00.000Z' },
  ]);

  let releaseResume: (() => void) | undefined;
  let holdFirstResume = true;
  let resumeCalls = 0;
  let setConfigCalls = 0;
  let mismatchFirstThenAllow = false;
  let promptCount = 0;

  const rpc: AgyRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'session/resume') {
        resumeCalls += 1;
        if (holdFirstResume) {
          holdFirstResume = false;
          await new Promise<void>((resolve) => {
            releaseResume = resolve;
          });
        }
        return {
          sessionId,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      if (method === 'session/load') return { sessionId };
      if (method === 'session/close') return {};
      if (method === 'session/set_config_option') {
        setConfigCalls += 1;
        // Simulate: 1st ACK returns stale 'high', whereas a reconnect retry WOULD succeed if allowed
        const applied = mismatchFirstThenAllow && setConfigCalls === 1 ? 'high' : String(p.value);
        return {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: applied,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      if (method === 'session/prompt') {
        promptCount += 1;
        return { stopReason: 'end_turn' };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
    notify() {},
    respond() {},
    respondError() {},
    observe() {
      return () => {};
    },
    async close() {},
  };

  const adapter = createAgyAdapter({
    profile,
    rpc,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // P1-06: concurrent send during pending session/resume rejects immediately with send_in_progress
  const firstSend = adapter.send(sessionId, 'first', [], undefined, { requestId: randomUUID() });
  await t.waitFor(() => assert.ok(releaseResume), { interval: 10, timeout: 2000 });
  await assert.rejects(
    adapter.send(sessionId, 'concurrent second', [], undefined, { requestId: randomUUID() }),
    { code: 'send_in_progress', status: 409 },
  );
  releaseResume!();
  await firstSend;
  await t.waitFor(
    async () => assert.equal((await adapter.read(sessionId)).interruptibleTurnId, undefined),
    { interval: 10, timeout: 2000 },
  );
  assert.equal(promptCount, 1);
  assert.equal(resumeCalls, 1);

  // P1-08: 1st ACK returns stale 'high' even though a reconnect would succeed -> immediate fail-closed, 0 reconnects, 0 retries, 0 prompts
  mismatchFirstThenAllow = true;
  await assert.rejects(
    adapter.send(sessionId, 'must not send', [], { effort: 'low' }, { requestId: randomUUID() }),
    { code: 'reply_settings_mismatch', status: 409 },
  );
  assert.equal(resumeCalls, 1, 'reply_settings_mismatch must never trigger reconnect');
  assert.equal(setConfigCalls, 1, 'reply_settings_mismatch must never retry set_config_option');
  assert.equal(promptCount, 1, 'mismatched config ACK must never proceed to session/prompt');
});

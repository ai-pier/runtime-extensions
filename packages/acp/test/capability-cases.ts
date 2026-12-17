import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { NativeStreamUpdate } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { selectExchanges } from '@ai-pier/core/timeline';

import { image, fixture } from './fixture.ts';

test('missing capabilities reject unsupported input and verify unlisted sessions on restart', async (t) => {
  const { dir, mount } = await fixture(t);
  const options = { preset: 'gemini', env: { MOCK_CAPS: '{"loadSession":true}' } };
  const first = await mount('limited', options);
  const { adapter } = first;
  assert.equal(adapter.supportsImageInput, false);
  assert.equal(adapter.supportsPierMcp, false);
  assert.deepEqual(await adapter.permissionModes!(), []);
  const unavailable = { code: 'image_input_unavailable', status: 409 };
  await assert.rejects(() => adapter.create!(dir, 'image', [image]), unavailable);
  assert.equal(first.frames('session/new').length, 0);
  const receipt = await adapter.create!(dir, 'hello');
  await first.finished(receipt);
  const id = receipt.nativeId;
  await assert.rejects(() => adapter.send(id, 'image', [image]), unavailable);
  const noModels = { code: 'reply_settings_unavailable', status: 409 };
  await assert.rejects(() => adapter.replyModels!(id), noModels);
  await assert.rejects(() => adapter.createModels!(dir), noModels);
  assert.deepEqual(first.frames('session/new')[0].params.mcpServers, []);
  assert.equal(first.frames('session/prompt').length, 1);
  await first.close();

  const restarted = await mount('limited', options);
  assert.deepEqual(
    (await restarted.adapter.list()).map((s) => s.nativeId),
    [id],
  );
  assert.equal(restarted.frames('session/list').length, 0);
  assert.equal(restarted.frames('session/load').length, 1);
  assert.deepEqual(restarted.frames('session/load')[0].params.mcpServers, []);
  assert.equal((await restarted.adapter.read(id)).messages.at(-1)?.text, 'reply: hello');
  await restarted.close();

  const unsupported = await mount('limited', { preset: 'gemini' });
  assert.deepEqual(await unsupported.adapter.list(), []);
  await assert.rejects(() => unsupported.adapter.read(id), { status: 409 });
  await assert.rejects(() => unsupported.adapter.send(id, 'again'), { status: 409 });
  assert.equal(unsupported.frames('session/load').length, 0);
  assert.equal(unsupported.frames('session/new').length, 0);
  await unsupported.close();

  const resumeOnly = await mount('limited', {
    preset: 'gemini',
    env: { MOCK_CAPS: '{"sessionCapabilities":{"resume":{}}}' },
  });
  assert.deepEqual(
    (await resumeOnly.adapter.list()).map((s) => s.nativeId),
    [id],
  );
  const resumeService = new PierService([resumeOnly], () => true);
  const resumePublicId = resumeService.sourceAgents[0].prefix + '.' + id;
  const resumedReceipt = await (
    await resumeService.prepareSend(resumePublicId, 'resume')
  ).deliver();
  await resumeOnly.finished(resumedReceipt);
  assert.notEqual(resumedReceipt.turnId, receipt.turnId);
  await assert.rejects(
    () => resumeService.readObserved(resumePublicId, { changedTurns: [], rewritten: false }),
    {
      code: 'session_resume_unavailable',
      status: 409,
    },
  );
  assert.deepEqual(
    resumeOnly.frames('session/resume').map((f) => f.params),
    [{ sessionId: id, cwd: dir, mcpServers: [] }],
  );
  assert.equal(resumeOnly.frames('session/new').length, 0);
  await resumeOnly.close();

  for (const [loadErr, expectedStatus] of [
    [{ code: -32602, message: 'Working directory not found' }, 400],
    [{ code: -32002, message: 'Session working directory not found' }, 409],
    [{ code: -32002, message: 'Resource not found', data: { path: dir } }, 409],
  ] as const) {
    const transient = await mount('limited', {
      preset: 'gemini',
      env: { MOCK_CAPS: '{"loadSession":true}', MOCK_LOAD_ERROR: JSON.stringify(loadErr) },
    });
    await assert.rejects(() => transient.adapter.read(id), { status: expectedStatus });
    await transient.close();
  }
  const recovered = await mount('limited', options);
  assert.equal((await recovered.adapter.read(id)).messages.at(-1)?.text, 'reply: resume');
  await recovered.close();

  const badCursor = await mount('limited', {
    preset: 'gemini',
    env: { MOCK_CAPS: '{"sessionCapabilities":{"list":{}}}', MOCK_REPEAT_CURSOR: '1' },
  });
  await assert.rejects(() => badCursor.adapter.list(), { code: 'acp_protocol', status: 502 });
  const reported = await new PierService([badCursor], () => true).list();
  assert.equal(reported.issues.length, 1);
  assert.equal(reported.issues[0].code, 'acp_protocol');
  await badCursor.close();

  await rm(join(first.data, 'native.json'));
  const deleted = await mount('limited', options);
  await assert.rejects(() => deleted.adapter.read(id), { status: 404 });
  await assert.rejects(() => deleted.adapter.send(id, 'again'), { status: 404 });
  assert.equal(deleted.frames('session/new').length, 0);
});

test('session capabilities control creation and model config options take precedence', async (t) => {
  const { dir, mount } = await fixture(t);
  const modes = [{ id: 'plan', name: 'Plan' }];
  const disabled = await mount('disabled', {
    preset: 'opencode',
    env: {
      MOCK_CAPS: JSON.stringify({
        sessionCapabilities: { new: false },
        modes,
        mcpCapabilities: { stdio: false },
      }),
    },
  });
  assert.equal(new PierService([disabled], () => true).runtimeSources()[0].canCreate, false);
  assert.equal(disabled.adapter.supportsPierMcp, false);
  assert.deepEqual(
    (await disabled.adapter.permissionModes!()).map((m) => m.id),
    ['plan'],
  );
  const runtime = await mount('models', {
    preset: 'gemini',
    env: {
      MOCK_SETTINGS: JSON.stringify({
        configOptions: [
          {
            id: 'policy',
            category: 'mode',
            currentValue: 'ask',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'plan', name: 'Plan' },
            ],
          },
          {
            id: 'engine',
            category: 'model',
            type: 'select',
            currentValue: 'a',
            options: [
              {
                group: 'provider',
                name: 'Provider',
                options: [
                  { value: 'a', name: 'A' },
                  { value: 'b', name: 'B' },
                ],
              },
            ],
          },
        ],
      }),
    },
  });
  const created = await runtime.adapter.create!(dir, 'hello');
  await runtime.finished(created);
  const catalog = await runtime.adapter.replyModels!(created.nativeId);
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ['a', 'b'],
  );
  const sent = await runtime.adapter.send(created.nativeId, 'next', [], {
    model: 'b',
    permissionMode: 'plan',
  });
  await runtime.finished(sent);
  assert.deepEqual(
    runtime.frames('session/set_config_option').map((f) => f.params),
    [
      { sessionId: created.nativeId, configId: 'policy', value: 'plan' },
      { sessionId: created.nativeId, configId: 'engine', value: 'b' },
    ],
  );
  assert.equal(runtime.frames('session/set_model').length, 0);

  // Native current_mode_update must sync configOptions mode so explicit plan re-selection applies.
  const switched = await runtime.adapter.send(created.nativeId, 'switch-mode');
  await runtime.finished(switched);
  const reselected = await runtime.adapter.send(created.nativeId, 'back-to-plan', [], {
    permissionMode: 'plan',
  });
  await runtime.finished(reselected);
  assert.deepEqual(runtime.frames('session/set_config_option').at(-1)?.params, {
    sessionId: created.nativeId,
    configId: 'policy',
    value: 'plan',
  });
});

test('null agentInfo, multi-session mode union, silent interrupt, and streaming deduplication', async (t) => {
  const { dir, mount } = await fixture(t);
  const runtime = await mount('guards', {
    preset: 'gemini',
    env: {
      MOCK_NULL_AGENT_INFO: '1',
      MOCK_CAPS: '{"loadSession":true}',
      MOCK_SETTINGS: JSON.stringify({
        modes: {
          currentModeId: 'ask',
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      }),
      MOCK_SECOND_SETTINGS: JSON.stringify({
        modes: {
          currentModeId: 'ask',
          availableModes: [{ id: 'ask', name: 'Ask' }],
        },
      }),
    },
  });
  const service = new PierService([runtime], () => true);

  // 1. Session A supports plan; opening Session B (ask-only) must not break Session A's plan send.
  const a = await (await service.prepareCreate('acp-gemini', dir, randomUUID(), 'first')).deliver();
  await runtime.finished(a);
  const aPlan = await (
    await service.prepareSend(a.sessionId, 'enter plan', [], { permissionMode: 'plan' })
  ).deliver();
  await runtime.finished(aPlan);
  const b = await (
    await service.prepareCreate('acp-gemini', dir, randomUUID(), 'second')
  ).deliver();
  await runtime.finished(b);
  assert.deepEqual((await service.permissionModes('acp-gemini')).map((m) => m.id).sort(), [
    'ask',
    'plan',
  ]);
  const aFollow = await (
    await service.prepareSend(a.sessionId, 'plan still works', [], { permissionMode: 'plan' })
  ).deliver();
  await runtime.finished(aFollow);
  await assert.rejects(
    () =>
      service
        .prepareSend(b.sessionId, 'plan rejected on B', [], { permissionMode: 'plan' })
        .then((p) => p.deliver()),
    { code: 'permission_mode_unavailable', status: 409 },
  );

  // 2. Silent turn (no output yet) returns receipt immediately and can be interrupted before first token.
  const silent = await (await service.prepareSend(a.sessionId, 'silent')).deliver();
  assert.ok(silent.turnId);
  await (await service.prepareInterrupt(a.sessionId, silent.turnId)).deliver();
  await runtime.finished(silent, 'turn.interrupted');

  // 3. Open streaming text is excluded from formal snapshot while running, then closed on interrupt for deduplication.
  const streamEvents: NativeStreamUpdate[] = [];
  const held = await (
    await service.prepareSend(a.sessionId, 'stream-hold', [], undefined, randomUUID())
  ).deliver((update) => streamEvents.push(update));
  await t.waitFor(
    () => assert.ok(streamEvents.some((u) => u.type === 'delta' && u.text === 'answer')),
    { interval: 10 },
  );
  const during = await service.read(a.sessionId);
  assert.equal(
    during.messages.some((m) => m.turnId === held.turnId && m.nativeType === 'agentMessage'),
    false,
  );
  await (await service.prepareInterrupt(a.sessionId, held.turnId!)).deliver();
  await runtime.finished(held, 'turn.interrupted');
  const completeIndex = streamEvents.findIndex((u) => u.type === 'complete');
  const interruptIndex = streamEvents.findIndex((u) => u.type === 'interrupted');
  assert.ok(completeIndex >= 0 && interruptIndex > completeIndex);
  const completed = streamEvents[completeIndex];
  assert.equal(completed.type, 'complete');
  const after = await service.read(a.sessionId);
  const turnMessages = after.messages.filter(
    (m) => m.turnId === held.turnId && m.nativeType === 'agentMessage',
  );
  assert.equal(turnMessages.length, 1);
  assert.equal(turnMessages[0].text, 'partial answer');
  assert.equal(turnMessages[0].sourceMessageId, completed.sourceMessageId);
});

test('review regressions: resume metadata preserves incomplete history, requestId aligns text+image exchange, cold restart send honors session permission modes, and metadata updates do not split streams', async (t) => {
  const { dir, mount } = await fixture(t);

  // 1. session/resume emitting available_commands_update must NOT mark historyComplete=true
  //    (so read/readObserved still rejects instead of overwriting prior turns with a partial snapshot).
  const resumeOpts = {
    preset: 'gemini',
    env: {
      MOCK_CAPS: JSON.stringify({ sessionCapabilities: { resume: {} } }),
      MOCK_RESUME_META: '1',
    },
  };
  const resumeFirst = await mount('resume-meta', resumeOpts);
  const resumeSvc1 = new PierService([resumeFirst], () => true);
  const createdResume = await (
    await resumeSvc1.prepareCreate('acp-gemini', dir, randomUUID(), 'turn one')
  ).deliver();
  await resumeFirst.finished(createdResume);
  await resumeFirst.close();

  const resumeSecond = await mount('resume-meta', resumeOpts);
  const resumeSvc2 = new PierService([resumeSecond], () => true);
  const afterResumeSend = await (
    await resumeSvc2.prepareSend(createdResume.sessionId, 'turn two')
  ).deliver();
  await resumeSecond.finished(afterResumeSend);
  await assert.rejects(() => resumeSvc2.read(createdResume.sessionId), {
    code: 'session_resume_unavailable',
    status: 409,
  });
  await assert.rejects(
    () =>
      resumeSecond.adapter.readObserved!(createdResume.nativeId, {
        changedTurns: [],
        rewritten: false,
      }),
    { code: 'session_resume_unavailable', status: 409 },
  );
  await resumeSecond.close();

  // 2. Text + image with requestId keeps ONE user exchange (matching sourceMessageId on text + image)
  //    AND metadata updates interleaved between chunks do not split the assistant message.
  const imgCaps = JSON.stringify({
    loadSession: true,
    promptCapabilities: { image: true },
  });
  const modeSettings = JSON.stringify({
    modes: {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'plan', name: 'Plan' },
      ],
    },
  });
  const modeOpts = {
    preset: 'gemini',
    env: {
      MOCK_CAPS: imgCaps,
      MOCK_SETTINGS: modeSettings,
      MOCK_SECOND_SETTINGS: JSON.stringify({
        modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] },
      }),
    },
  };
  const first = await mount('modes-and-images', modeOpts);
  const service1 = new PierService([first], () => true);
  const reqId = randomUUID();
  const createdWithImg = await (
    await service1.prepareCreate('acp-gemini', dir, reqId, 'inspect image', [image])
  ).deliver();
  await first.finished(createdWithImg);
  const detailImg = await service1.read(createdWithImg.sessionId);
  const userMsgs = detailImg.messages.filter((m) => m.role === 'user');
  assert.equal(userMsgs.length, 2);
  assert.equal(userMsgs[0]!.sourceMessageId, reqId);
  assert.equal(userMsgs[1]!.sourceMessageId, reqId);
  assert.equal(userMsgs[0]!.at, userMsgs[1]!.at);
  assert.equal(selectExchanges(detailImg.messages).length, 1);

  const metaTurn = await (
    await service1.prepareSend(createdWithImg.sessionId, 'meta-interleaved')
  ).deliver();
  await first.finished(metaTurn);
  const detailMeta = await service1.read(createdWithImg.sessionId);
  const metaReplies = detailMeta.messages.filter(
    (m) => m.turnId === metaTurn.turnId && m.nativeType === 'agentMessage',
  );
  assert.equal(metaReplies.length, 1);
  assert.equal(metaReplies[0]!.text, 'hello');

  // Create second session B with ask-only permissions, then restart cold.
  const sessionB = await (
    await service1.prepareCreate('acp-gemini', dir, randomUUID(), 'session b')
  ).deliver();
  await first.finished(sessionB);
  await first.close();

  // 3. Cold restart direct prepareSend with session-level permissionMode ('plan') WITHOUT prior read/list MUST succeed on A
  //    and still reject with 409 on B even after A is loaded!
  const reopened = await mount('modes-and-images', modeOpts);
  const service2 = new PierService([reopened], () => true);
  const directPlanSend = await (
    await service2.prepareSend(createdWithImg.sessionId, 'plan after restart', [], {
      permissionMode: 'plan',
    })
  ).deliver();
  await reopened.finished(directPlanSend);
  assert.deepEqual(
    (await service2.sessionPermissionModes(createdWithImg.sessionId)).map((m) => m.id).sort(),
    ['ask', 'plan'],
  );
  await assert.rejects(
    () =>
      service2
        .prepareSend(sessionB.sessionId, 'plan rejected on B after restart', [], {
          permissionMode: 'plan',
        })
        .then((p) => p.deliver()),
    { code: 'permission_mode_unavailable', status: 409 },
  );
});

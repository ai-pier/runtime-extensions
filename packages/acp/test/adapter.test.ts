import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { NativeStreamUpdate } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { identify } from '../src/extension.ts';
import { AcpLocatorStore } from '../src/locator.ts';

import { script, raw, mapped, image, fixture } from './fixture.ts';
import './capability-cases.ts';
import './mcp-cases.ts';
import './delivery-cases.ts';

test('both presets coexist in PierService and reopen public IDs without listing first', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    mcpCapabilities: {},
  });
  const gemini = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const opencode = { preset: 'opencode', env: { MOCK_CAPS: caps, MOCK_ID: raw } };
  const g = await mount('g', gemini);
  const o = await mount('o', opencode);
  const service = new PierService([g, o], () => true);
  assert.deepEqual(service.runtimeSources(), [
    {
      id: 'acp-gemini',
      label: 'Gemini CLI',
      sourceBindingId: service.sourceAgents[0].prefix,
      canCreate: true,
      canListModels: true,
      supportsPierMcp: true,
    },
    {
      id: 'acp-opencode',
      label: 'OpenCode',
      sourceBindingId: service.sourceAgents[1].prefix,
      canCreate: true,
      canListModels: true,
      supportsPierMcp: true,
    },
  ]);
  assert.deepEqual(g.launch.args, ['--acp']);
  assert.equal(g.launch.gemini, g.profile);
  assert.deepEqual(o.launch.args, ['acp']);
  assert.equal(o.launch.opencode, join(o.profile, 'config'));
  const ids: string[] = [];
  for (const runtime of [g, o]) {
    const agent = runtime.adapter.agent;
    const created = await (
      await service.prepareCreate(agent, dir, randomUUID(), agent, undefined, undefined, 'read')
    ).deliver();
    await runtime.finished(created);
    assert.equal(created.nativeId, runtime === o ? mapped : 'session-1');
    ids.push(created.sessionId);
    const sent = await (await service.prepareSend(created.sessionId, 'more')).deliver();
    await runtime.finished(sent);
    assert.equal(sent.nativeId, created.nativeId);
  }
  const list = await service.list();
  assert.deepEqual(list.issues, []);
  assert.deepEqual(list.sessions.map((s) => s.id).sort(), [...ids].sort());
  for (const runtime of [g, o]) {
    assert.deepEqual(
      runtime.frames('session/list').map(({ params }) => params.cursor),
      [undefined, 'page-2'],
    );
    await runtime.close();
  }

  const reopened = [await mount('g', gemini), await mount('o', opencode)];
  const restarted = new PierService(reopened, () => true);
  for (const [index, runtime] of reopened.entries()) {
    const id = ids[index];
    const detail = await restarted.read(id);
    assert.deepEqual(
      detail.messages.map((m) => m.text),
      [runtime.adapter.agent, 'reply: ' + runtime.adapter.agent, 'more', 'reply: more'],
    );
    const sessionId = index === 1 ? raw : 'session-1';
    const recent = await restarted.read(id, { recentTurns: 1 });
    assert.ok(recent.history?.before);
    const older = await restarted.readHistory(id, { before: recent.history.before, turns: 1 });
    assert.equal(older.sessionId, id);
    assert.equal(older.messages[0].text, runtime.adapter.agent);
    assert.deepEqual(
      runtime.frames('session/load').map(({ params }) => params),
      [
        {
          sessionId,
          cwd: dir,
          mcpServers: [
            {
              name: 'pier',
              command: 'pier',
              args: ['mcp'],
              env: [{ name: 'ACCESS', value: 'read' }],
            },
          ],
        },
      ],
    );
    assert.equal(runtime.frames('session/list').length, 0);
    const sent = await (await restarted.prepareSend(id, 'after restart')).deliver();
    await runtime.finished(sent);
    assert.equal(sent.nativeId, detail.session.nativeId);
    assert.equal(runtime.frames('session/prompt')[0].params.sessionId, sessionId);
    assert.equal(runtime.frames('session/new').length, 0);
    assert.equal(runtime.frames('session/load').length, 1);
  }
});

test('profiles isolate native history and MCP grants even for identical agent and session IDs', async (t) => {
  const { dir, mount } = await fixture(t);
  const options = { preset: 'gemini', env: { MOCK_CAPS: '{"mcpCapabilities":{}}' } };
  const a = await mount('one', options);
  const b = await mount('two', options);
  assert.notEqual(a.source, b.source);
  for (const runtime of [a, b]) {
    const { profile, launch, adapter } = runtime;
    assert.deepEqual(launch, {
      args: ['--acp'],
      gemini: profile,
      config: join(profile, 'config'),
      state: join(profile, 'state'),
      cache: join(profile, 'cache'),
    });
    const receipt = await adapter.create!(
      dir,
      profile,
      [],
      {},
      { pierMcp: runtime === a ? 'read' : 'read-write' },
    );
    await runtime.finished(receipt);
  }
  const service = new PierService([a, b], () => true);
  const { sessions } = await service.list();
  assert.equal(sessions.length, 2);
  for (const session of sessions) {
    const detail = await service.read(session.id);
    assert.equal(detail.messages[0].text, session.pierMcp === 'read' ? a.profile : b.profile);
  }
  assert.deepEqual(sessions.map((s) => s.pierMcp).sort(), ['read', 'read-write']);
});

test('custom command passes literal arguments and projects stream, tools, config and attachments', async (t) => {
  const { dir, mount } = await fixture(t);
  const custom = { id: 'custom', command: process.execPath };
  for (const bad of [
    { id: 'custom' },
    { command: 'custom' },
    { ...custom, command: ' ' },
    { ...custom, id: 'bad.id' },
    { ...custom, args: [1] },
    { ...custom, env: { KEY: 1 } },
    { ...custom, extra: true },
    { ...custom, label: 'x'.repeat(81) },
  ])
    assert.throws(() => identify(bad));
  const literal = 'space "$HOME" *';
  const runtime = await mount('custom', {
    ...custom,
    args: [script, literal],
    env: {
      MOCK_ID: raw,
      MOCK_CAPS: '{"promptCapabilities":{"image":true}}',
      XDG_CACHE_HOME: dir,
      MOCK_SETTINGS: JSON.stringify({
        modes: {
          currentModeId: 'ask',
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        models: {
          currentModelId: 'small',
          availableModels: [
            { modelId: 'small', name: 'Small' },
            { modelId: 'large', name: 'Large' },
          ],
        },
      }),
    },
  });
  const { adapter, launch, frames } = runtime;
  assert.equal(runtime.label, 'custom');
  assert.deepEqual(launch.args, [literal]);
  assert.equal(launch.profile, runtime.profile);
  assert.equal(launch.cache, dir);
  const stream: NativeStreamUpdate[] = [];
  const receipt = await adapter.create!(
    dir,
    'tools',
    [image],
    { model: 'large', permissionMode: 'plan' },
    {
      onStream(id, update) {
        assert.equal(id, mapped);
        stream.push(update);
      },
    },
  );
  await runtime.finished(receipt);
  assert.equal(frames('session/set_mode')[0].params.modeId, 'plan');
  assert.equal(frames('session/set_model')[0].params.modelId, 'large');
  assert.deepEqual(frames('session/prompt')[0].params.prompt, [
    { type: 'text', text: 'tools' },
    { type: 'image', data: image.data, mimeType: image.mediaType },
  ]);
  assert.deepEqual(
    (await adapter.permissionModes!()).map((mode) => mode.id),
    ['ask'],
  );
  assert.ok(runtime.changes.every((change) => change.nativeId === mapped));
  const deltas = stream.filter((update) => update.type === 'delta' || update.type === 'start');
  assert.equal(new Set(deltas.map((d) => d.messageId)).size, 1);
  assert.equal(deltas.map((d) => d.text).join(''), 'reply: tools');
  const { messages } = await adapter.read(mapped, { toolBodies: 'on-demand' });
  assert.deepEqual(
    messages.filter((m) => m.role === 'assistant').map((m) => m.text),
    ['thinking', 'reply: tools'],
  );
  const attachment = messages.find((m) => m.presentation?.kind === 'attachment')?.presentation;
  assert.ok(attachment?.kind === 'attachment' && attachment.imageKey);
  assert.equal(
    Buffer.from(await adapter.readImage!(mapped, attachment.imageKey)).toString(),
    'abc',
  );
  const [read, edit] = messages.filter((m) => m.role === 'tool').map((m) => m.presentation);
  assert.ok(read?.kind === 'tool' && read.bodyRef);
  assert.equal(read.readPath, '/a');
  assert.equal((await adapter.readToolBody!(mapped, read.bodyRef)).body.output, 'old');
  assert.ok(edit?.kind === 'tool' && edit.bodyRef);
  const { body, source } = await adapter.readToolBody!(mapped, edit.bodyRef);
  assert.equal(source.nativeId, mapped);
  assert.deepEqual(body.changes, [
    { kind: 'update', path: '/a', before: 'old', after: 'new' },
    { kind: 'create', path: '/b', after: 'created' },
  ]);
});

test('approval outcomes and cancellation settle every request while preserving late updates', async (t) => {
  const { dir, mount } = await fixture(t);
  const runtime = await mount('permissions', {
    preset: 'opencode',
    env: { MOCK_ID: raw, MOCK_CAPS: '{"loadSession":true}' },
  });
  const { adapter, frames, changes } = runtime;
  async function approvals() {
    return t.waitFor(
      async () => {
        const cards = await adapter.inspectApprovals!(mapped);
        assert.equal(cards.length, 2);
        return cards;
      },
      { interval: 10 },
    );
  }
  const receipt = await adapter.create!(dir, 'approve');
  const [first, second] = await approvals();
  assert.deepEqual(first.choices, ['always', 'decline']);
  assert.deepEqual(second.choices, ['accept', 'decline']);
  assert.ok(changes.some((change) => change.scope === 'session' && change.nativeId === mapped));
  assert.equal((await adapter.read(mapped)).session.activity?.state, 'waiting-approval');
  await adapter.decideApproval!(mapped, first.key, 'decline');
  await adapter.decideApproval!(mapped, second.key, 'accept');
  await runtime.finished(receipt);
  assert.deepEqual(
    frames().map((f) => f.result),
    [
      { outcome: { outcome: 'selected', optionId: 'deny' } },
      { outcome: { outcome: 'selected', optionId: 'second-0' } },
    ],
  );
  const active = await adapter.send(mapped, 'interrupt');
  await approvals();
  await adapter.interrupt!(mapped, active.turnId!);
  assert.deepEqual(await adapter.inspectApprovals!(mapped), []);
  await runtime.finished(active, 'turn.interrupted');
  assert.deepEqual(
    frames('session/cancel').map((f) => [f.id, f.params.sessionId]),
    [[undefined, raw]],
  );
  const cancelled = frames().slice(2);
  assert.deepEqual(cancelled.map((f) => f.id).sort(), ['also-before', 'before', 'late']);
  for (const response of cancelled)
    assert.deepEqual(response.result, { outcome: { outcome: 'cancelled' } });
  const detail = await adapter.read(mapped);
  assert.ok(detail.messages.some((m) => m.text === 'last packet'));
  assert.ok(
    detail.messages.some(
      (m) => m.presentation?.kind === 'tool' && m.presentation.output === 'done',
    ),
  );
  assert.equal(frames('session/load').length, 0);
});

test('a raw ID matching an existing public hash cannot take over the other session', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-identity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new AcpLocatorStore(dir);
  t.after(() => store.close());
  const original = store.register('a', raw, '/one');
  const collision = store.register('a', original.publicNativeId, '/two');
  assert.notEqual(collision.publicNativeId, original.publicNativeId);
  assert.equal(store.findByPublicId('a', mapped)?.rawSessionId, raw);
  assert.equal(store.register('b', mapped, '/three').publicNativeId, mapped);
  store.remove('a', mapped);
  assert.equal(store.register('a', mapped, '/four').publicNativeId, collision.publicNativeId);
  assert.equal(store.findByRawId('a', mapped)?.cwd, '/four');
});

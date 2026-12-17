import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Adapter,
  NativeChange,
  NativeStreamUpdate,
  PierMcpAccess,
  Receipt,
} from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { selectExchanges } from '@ai-pier/core/timeline';
import extension, { identify } from '../src/extension.ts';
import { AcpLocatorStore } from '../src/locator.ts';

const script = fileURLToPath(new URL('./agent.mjs', import.meta.url));
const raw = 'opencode:proj/sess.1';
const mapped = 'acp_' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
const image = { mediaType: 'image/png', data: 'YWJj' } as const;

interface Frame {
  id?: number | string;
  pid?: number;
  method?: string;
  params: Record<string, unknown>;
  result?: unknown;
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-acp-'));
  const adapters = new Set<Adapter>();
  const grants = new Map<string, PierMcpAccess>();
  t.after(async () => {
    for (const adapter of adapters) await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  for (const name of ['gemini', 'opencode']) {
    await copyFile(script, join(dir, name));
    await chmod(join(dir, name), 0o700);
  }

  async function mount(name: string, options: Record<string, unknown>) {
    const profile = join(dir, name);
    const data = join(profile, 'data');
    await mkdir(data, { recursive: true });
    await writeFile(join(data, 'trace.jsonl'), '');
    const mcpCalls: Array<{
      kind: 'servers' | 'remember';
      access: PierMcpAccess;
      key?: string;
      scope?: { nativeId?: string; requestId?: string };
    }> = [];
    const { id, label } = extension.identify(options);
    const binding = await extension.create({
      env: { PATH: dir + delimiter + dirname(process.execPath) },
      stateDir: join(dir, 'state'),
      options: { profile, ...options },
      sessionMcp: (source) => ({
        servers: (access, scope) => {
          mcpCalls.push({ kind: 'servers', access, scope });
          return {
            pier: { command: 'pier', args: ['mcp'], env: { ACCESS: access } },
          };
        },
        remember: (key, access, scope) => {
          mcpCalls.push({ kind: 'remember', key, access, scope });
          grants.set(source + '/' + key, access);
        },
        access: (key) => grants.get(source + '/' + key),
      }),
    });
    const { adapter } = binding;
    adapters.add(adapter);
    assert.equal(adapter.agent, id);
    const changes: NativeChange[] = [];
    await adapter.observe!((change) => changes.push(change));
    return {
      ...binding,
      label,
      profile,
      data,
      changes,
      mcpCalls,
      launch: JSON.parse(readFileSync(join(data, 'launch.json'), 'utf8')),
      frames(method?: string): Frame[] {
        const text = readFileSync(join(data, 'trace.jsonl'), 'utf8').trim();
        if (!text) return [];
        return text
          .split('\n')
          .map((line): Frame => JSON.parse(line))
          .filter((frame) => frame.method === method);
      },
      async finished(receipt: Receipt, type = 'turn.completed') {
        assert.ok(receipt.turnId);
        await t.waitFor(
          () =>
            assert.ok(
              changes.some(
                ({ transition }) =>
                  transition?.type === type && transition.turnId === receipt.turnId,
              ),
            ),
          { interval: 10 },
        );
      },
      async close() {
        await adapter.close!();
        adapters.delete(adapter);
      },
    };
  }
  return { dir, mount };
}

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
    { id: 'acp-gemini', label: 'Gemini CLI', canCreate: true },
    { id: 'acp-opencode', label: 'OpenCode', canCreate: true },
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
  assert.deepEqual(first.choices, ['decline']);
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

test('round-2 review regressions: OpenCode MCP tier process isolation, native continuation cache invalidation, and additionalDirectories protection', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    mcpCapabilities: {},
  });

  // 1. OpenCode isolates child processes per MCP access tier (none vs read vs read-write) on the SAME cwd.
  const openOpts = { preset: 'opencode', env: { MOCK_CAPS: caps } };
  const open1 = await mount('opencode-iso', openOpts);
  const svc1 = new PierService([open1], () => true);

  const rw = await (
    await svc1.prepareCreate(
      'acp-opencode',
      dir,
      randomUUID(),
      'rw turn',
      undefined,
      undefined,
      'read-write',
    )
  ).deliver();
  await open1.finished(rw);
  const plain = await (
    await svc1.prepareCreate('acp-opencode', dir, randomUUID(), 'plain turn')
  ).deliver();
  await open1.finished(plain);
  const ro = await (
    await svc1.prepareCreate(
      'acp-opencode',
      dir,
      randomUUID(),
      'ro turn',
      undefined,
      undefined,
      'read',
    )
  ).deliver();
  await open1.finished(ro);

  const newFrames = open1.frames('session/new');
  assert.equal(newFrames.length, 3);
  const pids = new Set(newFrames.map((f) => f.pid));
  assert.equal(
    pids.size,
    3,
    `expected 3 distinct OpenCode PIDs for read-write/none/read tiers, got ${JSON.stringify(newFrames.map((f) => f.pid))}`,
  );
  await open1.close();

  // After cold restart, read-write and none sessions STILL reopen in separate OpenCode processes with exact mcpServers!
  const open2 = await mount('opencode-iso', openOpts);
  const svc2 = new PierService([open2], () => true);
  await svc2.read(rw.sessionId);
  await svc2.read(plain.sessionId);
  const loadFrames = open2.frames('session/load');
  assert.equal(loadFrames.length, 2);
  assert.notEqual(
    loadFrames[0]!.pid,
    loadFrames[1]!.pid,
    'reopened read-write and plain OpenCode sessions must stay in separate child processes',
  );
  assert.equal((loadFrames[0]!.params.mcpServers as unknown[]).length, 1);
  assert.equal((loadFrames[1]!.params.mcpServers as unknown[]).length, 0);
  await open2.close();

  // 2. Native CLI appending a new turn + advancing updatedAt invalidates Pier's cached snapshot on next list().
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const gem = await mount('native-refresh', gemOpts);
  const gemSvc = new PierService([gem], () => true);
  const g1 = await (
    await gemSvc.prepareCreate('acp-gemini', dir, randomUUID(), 'first from pier')
  ).deliver();
  await gem.finished(g1);
  const beforeNative = await gemSvc.read(g1.sessionId);
  assert.equal(beforeNative.messages.length, 2);

  // Simulate native CLI appending turn 2 to native.json with a newer updatedAt timestamp.
  const nativeFile = join(gem.data, 'native.json');
  const nativeStore = JSON.parse(await readFile(nativeFile, 'utf8')) as {
    sessions: Record<
      string,
      { cwd: string; updatedAt?: string; updates: unknown[]; additionalDirectories?: string[] }
    >;
  };
  const nativeEntry = nativeStore.sessions['session-1']!;
  nativeEntry.updates.push(
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'second from native cli' },
    },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native cli answer' } },
  );
  nativeEntry.updatedAt = new Date(Date.now() + 60_000).toISOString();
  // Also seed an external multi-directory session to verify additionalDirectories guard!
  nativeStore.sessions['ext-multidir'] = {
    cwd: dir,
    updatedAt: new Date(Date.now() + 60_000).toISOString(),
    additionalDirectories: ['/external/authorized-elsewhere'],
    updates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'external turn' } },
    ],
  };
  await writeFile(nativeFile, JSON.stringify(nativeStore));

  // Directory refresh picks up the newer updatedAt and invalidates idle snapshot cache.
  const listed = await gemSvc.list();
  assert.ok(listed.sessions.some((s) => s.nativeId === 'ext-multidir'));

  const afterNative = await gemSvc.read(g1.sessionId);
  assert.deepEqual(
    afterNative.messages.map((m) => m.text),
    ['first from pier', 'reply: first from pier', 'second from native cli', 'native cli answer'],
  );

  // 3. External session with additionalDirectories MUST NOT trigger destructive session/load before OR after restart.
  const extPublicId = listed.sessions.find((s) => s.nativeId === 'ext-multidir')!.id;
  const loadsBeforeExt = gem.frames('session/load').length;
  await assert.rejects(() => gemSvc.read(extPublicId), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  await assert.rejects(() => gemSvc.prepareSend(extPublicId, 'try send').then((p) => p.deliver()), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  assert.equal(
    gem.frames('session/load').length,
    loadsBeforeExt,
    'must NEVER send session/load for sessions carrying unauthorized additionalDirectories',
  );
  await gem.close();

  // After cold restart (without calling list() first!), persisted additionalDirectories STILL guards against session/load!
  const gemReopened = await mount('native-refresh', gemOpts);
  const gemSvc2 = new PierService([gemReopened], () => true);
  await assert.rejects(() => gemSvc2.read(extPublicId), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  assert.equal(gemReopened.frames('session/load').length, 0);
  await gemReopened.close();

  // 4. Without session/list (e.g. Gemini CLI), a single expired/broken locator returning -32603 must NOT break listing healthy or new sessions.
  const gemNoListCaps = JSON.stringify({ loadSession: true });
  const gemNoList1 = await mount('gemini-broken-record', {
    preset: 'gemini',
    env: { MOCK_CAPS: gemNoListCaps },
  });
  const gemNoListSvc1 = new PierService([gemNoList1], () => true);
  const expiredSession = await (
    await gemNoListSvc1.prepareCreate('acp-gemini', dir, randomUUID(), 'old expired session')
  ).deliver();
  await gemNoList1.finished(expiredSession);
  const healthySession = await (
    await gemNoListSvc1.prepareCreate('acp-gemini', dir, randomUUID(), 'healthy session')
  ).deliver();
  await gemNoList1.finished(healthySession);
  await gemNoList1.close();

  // Restart with the first session failing session/load with Gemini-style -32603 Internal error.
  const gemNoList2 = await mount('gemini-broken-record', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: gemNoListCaps,
      MOCK_LOAD_ERRORS: JSON.stringify({
        [expiredSession.nativeId]: {
          code: -32603,
          message: 'Internal error',
          data: { details: `Invalid session identifier: ${expiredSession.nativeId}` },
        },
      }),
    },
  });
  const gemNoListSvc2 = new PierService([gemNoList2], () => true);
  const partialList = await gemNoListSvc2.list();
  assert.deepEqual(
    partialList.sessions.map((s) => s.id),
    [healthySession.sessionId],
    'healthy session must still appear when another locator fails with -32603',
  );
  assert.equal(partialList.issues.length, 1);
  assert.equal(partialList.issues[0]!.code, 'acp_protocol');

  // Creating a brand-new session still shows up in list alongside the healthy session!
  const brandNew = await (
    await gemNoListSvc2.prepareCreate('acp-gemini', dir, randomUUID(), 'brand new session')
  ).deliver();
  await gemNoList2.finished(brandNew);
  const listWithNew = await gemNoListSvc2.list();
  assert.deepEqual(
    listWithNew.sessions.map((s) => s.id).sort(),
    [brandNew.sessionId, healthySession.sessionId].sort(),
  );
  // Generic -32603 must NOT have auto-deleted the locator record; direct strict list() without reportIssue still throws!
  const locatorsAfter = new AcpLocatorStore(join(dir, 'state'));
  assert.ok(locatorsAfter.findByPublicId(gemNoList2.source, expiredSession.nativeId));
  locatorsAfter.close();
  await assert.rejects(() => gemNoList2.adapter.list(), { code: 'acp_protocol', status: 502 });
});

test('ACP forwards SessionMcpScope across create & restart load, and propagates early session/prompt rejections', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    mcpCapabilities: {},
  });
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const first = await mount('mcp-scope', gemOpts);
  const svc1 = new PierService([first], () => true);

  const createReqId = randomUUID();
  const created = await (
    await svc1.prepareCreate(
      'acp-gemini',
      dir,
      createReqId,
      'scoped hello',
      undefined,
      undefined,
      'read-write',
    )
  ).deliver();
  await first.finished(created);

  assert.ok(
    first.mcpCalls.some(
      (c) =>
        c.kind === 'servers' && c.access === 'read-write' && c.scope?.requestId === createReqId,
    ),
    'session/new must pass { requestId } to mcp.servers',
  );
  assert.ok(
    first.mcpCalls.some(
      (c) =>
        c.kind === 'remember' &&
        c.key === created.nativeId &&
        c.access === 'read-write' &&
        c.scope?.requestId === createReqId,
    ),
    'create must pass { requestId } to mcp.remember',
  );

  // Immediate -32602 rejection on session/prompt must reject deliver() rather than returning a fake Receipt
  await assert.rejects(
    () => svc1.prepareSend(created.sessionId, 'reject-prompt').then((p) => p.deliver()),
    { code: 'invalid_request', status: 400 },
  );
  // Session remains healthy and accepts subsequent prompts cleanly after an early rejection
  const followUp = await (await svc1.prepareSend(created.sessionId, 'after reject')).deliver();
  await first.finished(followUp);
  await first.close();

  // After cold restart without session/list, list() calls session/load and MUST forward { nativeId } to mcp.servers
  const second = await mount('mcp-scope', gemOpts);
  const svc2 = new PierService([second], () => true);
  const catalog = await svc2.list();
  assert.equal(catalog.sessions.length, 1);
  assert.ok(
    second.mcpCalls.some(
      (c) =>
        c.kind === 'servers' && c.access === 'read-write' && c.scope?.nativeId === created.nativeId,
    ),
    'cold-restart session/load must pass { nativeId } to mcp.servers to preserve restricted MCP scope',
  );
});

test('ACP live turnId, sourceMessageId, tool bodyRef, and imageKey stay identical across native CLI reload and cold restart', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    promptCapabilities: { image: true },
  });
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const first = await mount('turn-stability', gemOpts);
  const svc1 = new PierService([first], () => true);

  const img0 = {
    mediaType: 'image/png' as const,
    data: Buffer.from('png-turn-0-bytes').toString('base64'),
  };
  const img2 = {
    mediaType: 'image/png' as const,
    data: Buffer.from('png-turn-2-bytes').toString('base64'),
  };

  // 1. Live turn-0 with tools + image attachment
  const req0 = randomUUID();
  const created = await (
    await svc1.prepareCreate('acp-gemini', dir, req0, 'tools', [img0])
  ).deliver();
  await first.finished(created);
  assert.equal(created.turnId, 'turn-0');

  const live0 = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  const live0Tool = live0.messages.find(
    (m) => m.turnId === 'turn-0' && m.presentation?.kind === 'tool' && m.presentation.bodyRef,
  );
  const live0Img = live0.messages.find(
    (m) =>
      m.turnId === 'turn-0' && m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(live0Tool?.presentation?.kind === 'tool' && live0Tool.presentation.bodyRef);
  assert.ok(live0Img?.presentation?.kind === 'attachment' && live0Img.presentation.imageKey);
  const bodyRef0 = live0Tool.presentation.bodyRef;
  const imageKey0 = live0Img.presentation.imageKey;
  assert.equal(bodyRef0.turnId, 'turn-0');
  assert.equal(
    live0.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(live0Img.sourceMessageId, req0);

  // 2. Simulate native CLI appending turn-1 + newer updatedAt -> list() invalidates cache -> session/load replays!
  const nativeFile = join(first.data, 'native.json');
  const nativeStore = JSON.parse(await readFile(nativeFile, 'utf8')) as {
    sessions: Record<string, { cwd: string; updatedAt?: string; updates: unknown[] }>;
  };
  const nativeEntry = nativeStore.sessions[created.nativeId]!;
  nativeEntry.updates.push(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'native turn 1' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native reply 1' } },
  );
  nativeEntry.updatedAt = new Date(Date.now() + 60_000).toISOString();
  await writeFile(nativeFile, JSON.stringify(nativeStore));

  await svc1.list();
  const afterNative = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  assert.deepEqual(
    afterNative.turns?.map((turn) => turn.id),
    ['turn-0', 'turn-1'],
  );
  // Cached bodyRef0, imageKey0, and req0 sourceMessageId MUST remain valid after session/load!
  assert.equal(
    afterNative.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(
    afterNative.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userImage')
      ?.sourceMessageId,
    req0,
  );
  const loadedBody0 = await svc1.readToolBody(created.sessionId, bodyRef0);
  assert.ok(loadedBody0.output !== undefined || loadedBody0.changes?.length);
  assert.equal(
    Buffer.from(await svc1.readImage(created.sessionId, imageKey0)).toString(),
    'png-turn-0-bytes',
  );

  // 3. Rejected prompt must NOT shift turn index or poison turn_requests; subsequent live turn-2 gets exact 'turn-2'
  await assert.rejects(
    () => svc1.prepareSend(created.sessionId, 'reject-prompt').then((p) => p.deliver()),
    { code: 'invalid_request', status: 400 },
  );
  const req2 = randomUUID();
  const sent2 = await (
    await svc1.prepareSend(created.sessionId, 'tools', [img2], undefined, req2)
  ).deliver();
  await first.finished(sent2);
  assert.equal(sent2.turnId, 'turn-2');

  const live2 = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  const live2Tool = live2.messages.find(
    (m) => m.turnId === 'turn-2' && m.presentation?.kind === 'tool' && m.presentation.bodyRef,
  );
  const live2Img = live2.messages.find(
    (m) =>
      m.turnId === 'turn-2' && m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(live2Tool?.presentation?.kind === 'tool' && live2Tool.presentation.bodyRef);
  assert.ok(live2Img?.presentation?.kind === 'attachment' && live2Img.presentation.imageKey);
  const bodyRef2 = live2Tool.presentation.bodyRef;
  const imageKey2 = live2Img.presentation.imageKey;
  assert.equal(bodyRef2.turnId, 'turn-2');
  await first.close();

  // 4. Cold restart: session/load replays all 3 turns -> BOTH turn-0 and turn-2 preserve turnId, reqId, bodyRef, imageKey!
  const second = await mount('turn-stability', gemOpts);
  const svc2 = new PierService([second], () => true);
  const replayed = await svc2.read(created.sessionId, { toolBodies: 'on-demand' });
  assert.deepEqual(
    replayed.turns?.map((turn) => turn.id),
    ['turn-0', 'turn-1', 'turn-2'],
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-2' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req2,
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-2' && m.nativeType === 'userImage')
      ?.sourceMessageId,
    req2,
  );
  const replayedBody0 = await svc2.readToolBody(created.sessionId, bodyRef0);
  const replayedBody2 = await svc2.readToolBody(created.sessionId, bodyRef2);
  assert.ok(replayedBody0.output !== undefined || replayedBody0.changes?.length);
  assert.ok(replayedBody2.output !== undefined || replayedBody2.changes?.length);
  assert.equal(
    Buffer.from(await svc2.readImage(created.sessionId, imageKey0)).toString(),
    'png-turn-0-bytes',
  );
  assert.equal(
    Buffer.from(await svc2.readImage(created.sessionId, imageKey2)).toString(),
    'png-turn-2-bytes',
  );
});

test('consecutive early rejections emit no turn lifecycle events and turn_requests persistence errors never crash or hang delivery', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true });
  const mounted = await mount('reject-and-sqlite-err', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps },
  });
  const svc = new PierService([mounted], () => true);

  const created = await (
    await svc.prepareCreate('acp-gemini', dir, randomUUID(), 'initial turn')
  ).deliver();
  await mounted.finished(created);

  // 1. Two consecutive immediate -32602 rejections must NEVER emit turn.started or turn.failed transitions
  //    (which would collide on the same deterministic turnId in EventStore's unique lifecycle index).
  const observedTransitions: Array<{ type: string; turnId?: string }> = [];
  const stopObserve = await mounted.adapter.observe!((change) => {
    if (change.nativeId === created.nativeId && change.transition) {
      observedTransitions.push({
        type: change.transition.type,
        turnId: 'turnId' in change.transition ? change.transition.turnId : undefined,
      });
    }
  });
  t.after(() => stopObserve());

  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      () =>
        svc
          .prepareSend(created.sessionId, 'reject-prompt', [], undefined, randomUUID())
          .then((p) => p.deliver()),
      { code: 'invalid_request', status: 400 },
    );
  }
  assert.deepEqual(
    observedTransitions.filter((tr) => tr.type === 'turn.started' || tr.type === 'turn.failed'),
    [],
    'unadmitted early rejections must not emit turn.started or turn.failed lifecycle events',
  );

  // 2. If locators.sqlite fails during recordTurnRequest (e.g. disk full / trigger abort),
  //    admitTurn MUST still resolve deliver() cleanly without crashing or hanging!
  const dbPath = join(dir, 'state', 'acp', 'locators.sqlite');
  const faultDb = new DatabaseSync(dbPath);
  faultDb.exec(`
    CREATE TRIGGER block_turn_requests_update
    BEFORE UPDATE OF turn_requests ON acp_locators
    BEGIN
      SELECT RAISE(ABORT, 'simulated_sqlite_full');
    END;
  `);
  t.after(() => {
    try {
      faultDb.exec('DROP TRIGGER IF EXISTS block_turn_requests_update');
    } catch {
      /* ignore */
    }
    faultDb.close();
  });

  // Both immediate-reply turn AND silent turn (settled via 180ms timer) succeed without crash/hang!
  const afterFault = await (
    await svc.prepareSend(created.sessionId, 'still works', [], undefined, randomUUID())
  ).deliver();
  await mounted.finished(afterFault);
  assert.equal(afterFault.turnId, 'turn-1');

  const silentReqId = randomUUID();
  const silentReceipt = await (
    await svc.prepareSend(created.sessionId, 'silent', [], undefined, silentReqId)
  ).deliver();
  assert.equal(silentReceipt.turnId, 'turn-2');
  await mounted.adapter.interrupt!(created.nativeId, silentReceipt.turnId);
  await mounted.finished(silentReceipt, 'turn.interrupted');
});

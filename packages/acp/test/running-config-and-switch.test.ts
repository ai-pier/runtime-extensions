import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAcpAdapter } from '../src/adapter.ts';
import { fixture } from './fixture.ts';

test('ACP keeps canConfigureReply true during running turn without approvals and false while awaiting approval', async (t) => {
  const f = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    mcpCapabilities: {},
  });
  const settings = JSON.stringify({
    configOptions: [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'model-a',
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  });
  const mounted = await f.mount('profile-opencode', {
    preset: 'opencode',
    env: { MOCK_CAPS: caps, MOCK_SETTINGS: settings },
  });
  const { adapter } = mounted;

  const created = await adapter.create!(f.dir, 'stream-hold', [], undefined, {
    requestId: randomUUID(),
  });
  const running = await adapter.read(created.nativeId);
  assert.equal(running.session.activity?.state, 'running');
  assert.equal(running.canConfigureReply, true);
  assert.ok(running.interruptibleTurnId);
  const runningModels = await adapter.replyModels!(created.nativeId);
  assert.ok(runningModels.models.length > 0);
  await adapter.interrupt!(created.nativeId, running.interruptibleTurnId!);
  await mounted.finished(created, 'turn.interrupted');

  // While waiting for approval, canConfigureReply must stay false
  const pending = await adapter.send(created.nativeId, 'approve', [], undefined, {
    requestId: randomUUID(),
  });
  await t.waitFor(
    async () => {
      const waiting = await adapter.read(created.nativeId);
      assert.equal(waiting.canReview, true);
      assert.equal(waiting.canConfigureReply, false);
      assert.equal((await adapter.inspectApprovals!(created.nativeId)).length, 2);
    },
    { interval: 10, timeout: 3000 },
  );
  for (const approval of await adapter.inspectApprovals!(created.nativeId)) {
    await adapter.decideApproval!(created.nativeId, approval.key, approval.choices[0]!);
  }
  await mounted.finished(pending);

  // Mid-conversation effort switch applies via session/set_config_option
  const switched = await adapter.send(
    created.nativeId,
    'switch effort',
    [],
    { effort: 'high' },
    { requestId: randomUUID() },
  );
  await mounted.finished(switched);
  const afterSwitch = await adapter.read(created.nativeId);
  assert.equal(afterSwitch.replySelection?.effort, 'high');
});

test('ACP reconnects via session/load and retries when live set_config_option fails mid-session', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-acp-reconnect-cfg-'));
  const scriptPath = join(dir, 'acp-reconnect-agent.mjs');
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

let currentEffort = 'low';
let loadCount = 0;
let rejectedOnce = false;
const sessionId = 'acp-reconn-1';

function send(frame) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
}
function configOptions() {
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'model-a',
      options: [{ value: 'model-a', name: 'Model A' }],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        configOptions: configOptions(),
      },
    });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId, configOptions: configOptions() } });
  } else if (method === 'session/load') {
    loadCount += 1;
    send({ id, result: { sessionId, configOptions: configOptions() } });
  } else if (method === 'session/set_config_option') {
    if (!rejectedOnce && loadCount === 0) {
      rejectedOnce = true;
      send({ id, error: { code: -32000, message: 'Live switch requires session/load' } });
      continue;
    }
    if (params.configId === 'thought_level') currentEffort = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ok:' + currentEffort + ':loads=' + loadCount },
        },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
  }
}
`,
    { mode: 0o755 },
  );

  const adapter = createAcpAdapter({
    id: 'acp-reconn',
    label: 'ACP Reconnect',
    source: dir,
    stateDir: join(dir, 'state'),
    command: scriptPath,
    args: [],
    env: process.env,
  });
  t.after(() => adapter.close?.());

  const created = await adapter.create!(dir, 'turn 1', [], undefined, { requestId: randomUUID() });
  await t.waitFor(
    async () =>
      assert.equal((await adapter.read(created.nativeId)).session.activity?.state, 'idle'),
    { interval: 10, timeout: 3000 },
  );

  await adapter.send(
    created.nativeId,
    'turn 2',
    [],
    { effort: 'high' },
    { requestId: randomUUID() },
  );
  await t.waitFor(
    async () => {
      const detail = await adapter.read(created.nativeId);
      assert.equal(detail.session.activity?.state, 'idle');
      assert.equal(detail.replySelection?.effort, 'high');
      assert.ok(detail.messages.some((m) => m.text.includes('ok:high:loads=1')));
    },
    { interval: 10, timeout: 3000 },
  );
});

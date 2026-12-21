import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { type NativeChange, type NativeStreamUpdate } from '@ai-pier/core';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';
import { openNativeContinuation } from '../src/native.ts';

test('Claude continuation requires initialized matching replay or verified delivery and keeps post-init failures unknown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'cli.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { uuid, session_id } = JSON.parse(line);
  const emit = row => console.log(JSON.stringify({ session_id, ...row }));
  if (uuid === 'auth') { console.error('Not logged in'); break; }
  emit({ type: 'user', uuid });
  emit({ type: 'system', subtype: 'init' });
  if (uuid === 'auth-after-init') { console.error('Not logged in'); break; }
  emit({ type: 'user', uuid: 'different' });
  emit({ type: 'user', uuid, session_id: 'other' });
  if (uuid === 'other-result') emit({ type: 'result', subtype: 'success', user_message_uuid: 'other' });
  if (uuid === 'merged') emit({ type: 'result', subtype: 'success', user_message_uuid: 'other', user_message_uuids: ['merged', 'other'] });
  if (uuid === 'short' || uuid === 'short-unconfirmed') emit({ type: 'result', subtype: 'success' });
  if (uuid === 'failed') emit({ type: 'result', subtype: 'error_during_execution' });
  break;
}
process.stdin.destroy();
`,
    { mode: 0o700 },
  );
  const nativeId = randomUUID();
  async function send(requestId: string, updates: NativeStreamUpdate[] = []) {
    const writer = openNativeContinuation(
      { agent: 'claude', permissionMode: 'manual', executable, env: process.env },
      { nativeId, cwd: dir, title: '', updatedAt: new Date().toISOString() },
      undefined,
      () => {},
    );
    try {
      return await writer.send(
        'test',
        [],
        requestId,
        (u) => updates.push(u),
        async (failed) =>
          requestId === 'failed'
            ? { id: requestId, status: failed ? 'failed' : 'completed' }
            : undefined,
      );
    } finally {
      await writer.close();
    }
  }
  await assert.rejects(send('auth'), { code: 'claude_auth_required' });
  const postInitUpdates: NativeStreamUpdate[] = [];
  await assert.rejects(send('auth-after-init', postInitUpdates), { code: 'delivery_unknown' });
  assert.deepEqual(postInitUpdates, [{ type: 'interrupted' }]);
  await assert.rejects(send('early'), { code: 'delivery_unknown' });
  await assert.rejects(send('other-result'), { code: 'delivery_unknown' });
  assert.deepEqual(await send('merged'), { nativeId });
  await assert.rejects(send('short-unconfirmed'), { code: 'delivery_unknown' });
  assert.deepEqual(await send('failed'), { nativeId, turnId: 'failed', turnStatus: 'failed' });
});

test('Claude adapter.close terminates running background create and fork children and cleans up proxy settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-close-bg-'));
  const profile = join(dir, 'profile');
  const project = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  const seedId = randomUUID();
  await writeFile(
    join(project, seedId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: seedId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );
  const executable = join(dir, 'claude-bg.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'agents') { console.log('[]'); process.exit(0); }
const settings = args[args.indexOf('--settings') + 1];
const keepAlive = setInterval(() => {}, 1000);
process.on('SIGTERM', () => { clearInterval(keepAlive); process.exit(0); });
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const id = args.includes('--fork-session') ? randomUUID() : frame.session_id;
  writeFileSync(join(${JSON.stringify(dir)}, frame.uuid + '.meta'), JSON.stringify({ pid: process.pid, settings }));
  const row = { type: 'user', uuid: frame.uuid, parentUuid: null, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, message: frame.message };
  writeFileSync(join(${JSON.stringify(project)}, id + '.jsonl'), JSON.stringify(row) + '\\n');
  console.log(JSON.stringify({ session_id: id, type: 'system', subtype: 'init' }));
});
`,
    { mode: 0o700 },
  );
  let releases = 0;
  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    permissionMode: 'dontAsk',
    env: process.env,
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    providers: {
      list: () => [],
      assigned: () => 'proxy',
      remember() {},
      resolve: async () => ({
        profile: { id: 'proxy', label: 'Proxy', mode: 'proxy', hasCredentials: false },
        release: async () => {
          releases++;
        },
      }),
    },
  });
  t.after(async () => {
    await adapter.close?.();
    await rm(dir, { recursive: true, force: true });
  });
  const createReq = randomUUID();
  const forkReq = randomUUID();
  await adapter.create!(dir, 'bg create', [], { provider: 'proxy' }, { requestId: createReq });
  await adapter.fork!(seedId, { text: 'bg fork', requestId: forkReq });
  const createMeta = JSON.parse(await readFile(join(dir, createReq + '.meta'), 'utf8'));
  const forkMeta = JSON.parse(await readFile(join(dir, forkReq + '.meta'), 'utf8'));
  assert.ok(existsSync(createMeta.settings));
  assert.ok(existsSync(forkMeta.settings));
  assert.equal(releases, 0);

  await adapter.close!();
  assert.equal(releases, 2);
  assert.equal(existsSync(dirname(createMeta.settings)), false);
  assert.equal(existsSync(dirname(forkMeta.settings)), false);
  for (const pid of [createMeta.pid, forkMeta.pid]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  await assert.rejects(
    adapter.create!(dir, 'after close', [], { provider: 'proxy' }, { requestId: randomUUID() }),
    { code: 'runtime_unavailable' },
  );
  assert.equal(releases, 2);
});

test('Claude tracks create and fork by the actual session until each child finishes', (t) =>
  checkBackgroundTurns(t, ['create', 'fork']));

test('Claude continuation streams after replay and keeps proxy settings until child exit', (t) =>
  checkBackgroundTurns(t, ['send', 'fail', 'interrupt']));

test('Claude releases proxy resources and active state when spawn fails with ENOENT', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-enoent-'));
  const profile = join(dir, 'profile');
  const project = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  const existingId = randomUUID();
  await writeFile(
    join(project, existingId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: existingId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );
  let releases = 0;
  const missingExecutable = join(dir, 'missing-claude-binary');
  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: missingExecutable,
    permissionMode: 'dontAsk',
    env: process.env,
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    providers: {
      list: () => [],
      assigned: () => 'proxy',
      remember() {},
      resolve: async () => ({
        profile: { id: 'proxy', label: 'Proxy', mode: 'proxy', hasCredentials: false },
        release: async () => {
          releases++;
        },
      }),
    },
  });
  t.after(async () => {
    await adapter.close?.();
    await rm(dir, { recursive: true, force: true });
  });
  await assert.rejects(
    adapter.create!(dir, 'hi', [], { provider: 'proxy' }, { requestId: randomUUID() }),
    { code: 'cli_not_installed', status: 503 },
  );
  await assert.rejects(adapter.fork!(existingId, { text: 'fork hi', requestId: randomUUID() }), {
    code: 'delivery_unknown',
  });
  await assert.rejects(
    adapter.send(existingId, 'send hi', [], undefined, { requestId: randomUUID() }),
    { code: 'delivery_unknown' },
  );
  await t.waitFor(() => {
    assert.equal(releases, 3);
  });
  // Session must not be stuck active/read-only after failed spawn.
  assert.equal((await adapter.read(existingId)).access.mode, 'reply');
});

async function checkBackgroundTurns(
  t: TestContext,
  actions: ('create' | 'fork' | 'send' | 'fail' | 'interrupt')[],
) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-background-'));
  const profile = join(dir, 'profile');
  const project = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(join(profile, 'sessions'));
  const executable = join(dir, 'claude.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const sessions = join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
if (args[0] === 'agents') {
  console.log(JSON.stringify(readdirSync(sessions).map(f => JSON.parse(readFileSync(join(sessions, f))))));
  process.exit(0);
}
const settings = args[args.indexOf('--settings') + 1];
setTimeout(() => process.exit(2), 8000).unref();
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  const id = args.includes('--fork-session') ? randomUUID() : frame.session_id;
  const { uuid, message } = frame;
  const action = message.content[0].text;
  if (action === 'send') {
    const registration = join(sessions, process.pid + '.json');
    writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: id }));
    process.on('exit', () => unlinkSync(registration));
  }
  const emit = row => console.log(JSON.stringify({ session_id: id, ...row }));
  writeFileSync(uuid + '.settings', settings);
  process.on('exit', () => writeFileSync(uuid + '.exit', String(existsSync(settings))));
  const gate = uuid + '.finish';
  watchFile(gate, { interval: 10 }, stat => {
    if (!stat.nlink) return;
    unwatchFile(gate);
    if (action === 'interrupt') process.exit(1);
    const jsonl = join(${JSON.stringify(project)}, id + '.jsonl');
    const assistantId = randomUUID();
    if (action === 'send' || action === 'fail') {
      const prior = JSON.parse(readFileSync(jsonl, 'utf8').trim().split('\\n').at(-1));
      appendFileSync(jsonl, JSON.stringify({ type: 'user', uuid, parentUuid: prior.uuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, message }) + '\\n');
    }
    if (action === 'send') {
      const stream = event => emit({ type: 'stream_event', event });
      stream({ type: 'message_start', message: { id: 'm' } });
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply' } });
      stream({ type: 'content_block_stop', index: 0 });
      stream({ type: 'message_stop' });
      emit({ type: 'assistant', uuid: assistantId, message: { id: 'm', content: [{ type: 'text', text: 'reply' }] } });
    }
    if (action !== 'fail') {
      appendFileSync(jsonl, JSON.stringify({ type: 'assistant', uuid: assistantId, parentUuid: uuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, message: { id: 'm', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'reply' }] } }) + '\\n');
    }
    emit({ type: 'result', subtype: action === 'fail' ? 'error_during_execution' : 'success', is_error: action === 'fail' });
    if (args.includes('--session-id')) process.exit(0);
  });
  if (args.includes('--session-id')) {
    const row = { type: 'user', uuid, parentUuid: null, sessionId: id, cwd: process.cwd(),
      timestamp: new Date().toISOString(), isSidechain: false, message };
    writeFileSync(join(${JSON.stringify(project)}, id + '.jsonl'), JSON.stringify(row) + '\\n');
  }
  emit({ type: 'system', subtype: 'init' });
  if (args.includes('--replay-user-messages')) emit({ type: 'user', uuid });
});
`,
    { mode: 0o700 },
  );
  const adapter = createClaudeAdapter({
    profile,
    executable,
    providers: {
      list: () => [],
      assigned: () => 'proxy',
      remember() {},
      resolve: async () => ({
        profile: { id: 'proxy', label: 'Proxy', mode: 'proxy', hasCredentials: false },
      }),
    },
  });
  const changes: NativeChange[] = [];
  let stop: (() => void) | undefined;
  t.after(async () => {
    stop?.();
    await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  let nativeId: string = randomUUID();
  if (actions[0] === 'send') {
    const seed = {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: nativeId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'seed' },
    };
    await writeFile(join(project, nativeId + '.jsonl'), JSON.stringify(seed) + '\n');
  }
  stop = await adapter.observe!((change) => changes.push(change));
  let retainedSettings: string | undefined;
  for (const action of actions) {
    const type = action === 'fail' ? 'turn.failed' : 'turn.completed';
    const requestId = randomUUID();
    const updates: NativeStreamUpdate[] = [];
    let pendingSend: Promise<Awaited<ReturnType<typeof adapter.send>>> | undefined;
    if (action === 'create') {
      ({ nativeId } = await adapter.create!(dir, action, [], { provider: 'proxy' }, { requestId }));
    } else if (action === 'fork') {
      ({ nativeId } = await adapter.fork!(nativeId, { text: action, requestId }));
    } else {
      pendingSend = adapter.send(nativeId, action, [], undefined, {
        requestId,
        onStream: (update) => updates.push(update),
      });
      await t.waitFor(() => assert.ok(existsSync(join(dir, requestId + '.settings'))), {
        interval: 10,
      });
    }
    const settings = await readFile(join(dir, requestId + '.settings'), 'utf8');
    assert.ok(existsSync(settings));
    const detail = await adapter.read(nativeId);
    if (pendingSend) {
      assert.equal(detail.access.mode, 'reply');
      assert.equal(detail.steerableTurnId, requestId);
      assert.equal(detail.interruptibleTurnId, requestId);
    } else {
      assert.ok(detail.access.mode === 'read-only');
      assert.equal(detail.access.reasonCode, 'session_in_use');
      assert.equal(detail.interruptibleTurnId, undefined);
      assert.equal(detail.steerableTurnId, undefined);
    }
    assert.equal(detail.session.activity?.state, 'running');
    await assert.rejects(
      adapter.send(nativeId, 'overlap', [], undefined, { requestId: randomUUID() }),
      { code: 'send_in_progress' },
    );
    assert.deepEqual(updates, []);
    // The child cannot emit a result or text until after ownership checks.
    await writeFile(join(dir, requestId + '.finish'), '');
    if (pendingSend) {
      if (action === 'interrupt') {
        await assert.rejects(pendingSend, { code: 'delivery_unknown' });
      } else {
        const receipt = await pendingSend;
        assert.deepEqual(receipt, {
          nativeId,
          turnId: requestId,
          ...(action === 'fail' && { turnStatus: 'failed' }),
        });
      }
    }
    if (action !== 'interrupt') {
      await t.waitFor(
        () => {
          assert.ok(
            changes.some(
              (c) =>
                c.nativeId === nativeId &&
                c.transition?.turnId === requestId &&
                c.transition.type === type,
            ),
          );
          if (action !== 'send') assert.ok(!existsSync(dirname(settings)));
        },
        { interval: 10 },
      );
    } else {
      await t.waitFor(() => assert.ok(!existsSync(dirname(settings))), { interval: 10 });
    }
    if (action !== 'send')
      assert.equal(await readFile(join(dir, requestId + '.exit'), 'utf8'), 'true');
    const observed = await adapter.read(nativeId);
    if (action === 'send') {
      assert.ok(existsSync(settings));
      retainedSettings = settings;
      const sourceMessageId = observed.messages.findLast(
        (message) => message.role === 'assistant' && message.turnId === requestId,
      )?.sourceMessageId;
      assert.ok(sourceMessageId);
      assert.deepEqual(updates, [
        { type: 'start', messageId: 'm:0' },
        { type: 'delta', messageId: 'm:0', text: 'reply' },
        { type: 'complete', messageId: 'm:0', sourceMessageId },
      ]);
    } else if (action === 'fail') {
      assert.equal(settings, retainedSettings);
      assert.deepEqual(updates, [{ type: 'turnFailed', turnId: requestId }]);
    } else if (action === 'interrupt') {
      assert.deepEqual(updates, [{ type: 'interrupted' }]);
    }
    assert.equal(observed.access.mode, 'reply');
  }
}

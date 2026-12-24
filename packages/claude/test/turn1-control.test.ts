import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { NativeChange, NativeStreamUpdate } from '@ai-pier/core';
import { createClaudeCompatibleAdapter, type Registration } from '../src/index.ts';

// Exercises stream-json create (--session-id) and fork (--fork-session) with open stdin,
// supporting live interrupt, live set_permission_mode, dynamic fork session IDs, and idle reuse.
const turn1ControlCli = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('--allow-dangerously-skip-permissions  Allow bypass');
  console.log('--permission-mode <mode> (choices: "dontAsk", "acceptEdits", "plan", "bypassPermissions")');
  process.exit(0);
}
const isFork = args.includes('--fork-session');
const isCreate = args.includes('--session-id') && !isFork;
assert.ok(args.includes('--input-format'));
assert.ok(args.includes('--replay-user-messages'));

const sessionIdx = args.indexOf('--session-id');
const candidateId = sessionIdx >= 0 ? args[sessionIdx + 1] : args[args.indexOf('--resume') + 1];
const sessionId = isFork && process.env.DYNAMIC_FORK_ID === '1' ? randomUUID() : candidateId;
const projectDir = 'projects/' + process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
const file = projectDir + '/' + sessionId + '.jsonl';
const registration = 'sessions/' + process.pid + '.json';
const registerSession = process.env.SKIP_REGISTRATION !== '1';

function register(status) {
  if (!registerSession) return;
  writeFileSync(registration, JSON.stringify({ sessionId, pid: process.pid, startedAt: 1, status }));
}
register('idle');
process.on('exit', () => {
  try {
    unlinkSync(registration);
  } catch {}
});
appendFileSync('launches.jsonl', JSON.stringify({ pid: process.pid, sessionId, isCreate, isFork }) + '\n');

function append(type, message, uuid = randomUUID()) {
  let parentUuid = null;
  if (existsSync(file)) {
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) parentUuid = JSON.parse(lines.at(-1)).uuid;
  }
  appendFileSync(
    file,
    JSON.stringify({
      sessionId,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid,
      type,
      uuid,
      message,
    }) + '\n',
  );
}

const emit = (row) => console.log(JSON.stringify({ session_id: sessionId, ...row }));

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    if (frame.request.subtype === 'set_permission_mode') {
      appendFileSync('controls.jsonl', JSON.stringify({ pid: process.pid, sessionId, mode: frame.request.mode }) + '\n');
      console.log(JSON.stringify({
        type: 'control_response',
        response: { request_id: frame.request_id, subtype: 'success', response: { mode: frame.request.mode } },
      }));
      continue;
    }
    if (frame.request.subtype === 'interrupt') {
      appendFileSync('controls.jsonl', JSON.stringify({ pid: process.pid, sessionId, subtype: 'interrupt' }) + '\n');
      console.log(JSON.stringify({
        type: 'control_response',
        response: { request_id: frame.request_id, subtype: 'success' },
      }));
      append('user', { role: 'user', content: '[Request interrupted by user for tool use]' });
      register('idle');
      emit({ type: 'result', uuid: randomUUID(), subtype: 'error_during_execution', is_error: true });
      continue;
    }
  }
  const text = frame.message.content[0].text;
  register('busy');
  append('user', frame.message, frame.uuid);
  emit({ type: 'system', subtype: 'init' });
  emit({ ...frame, session_id: sessionId, isReplay: true });
  if (text === 'crash-turn1') {
    const gate = sessionId + '.crash';
    watchFile(gate, { interval: 10 }, (stat) => {
      if (!stat.nlink) return;
      unwatchFile(gate);
      process.exit(2);
    });
    continue;
  }
  if (text === 'quick-done') {
    append('assistant', {
      role: 'assistant',
      model: 'fixture',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'done' }],
    });
    register('idle');
    emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false });
  }
}
process.stdin.destroy();
`;

async function setup(t: TestContext, opts: { agent?: string; env?: Record<string, string> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-turn1-control-'));
  const sessions = join(dir, 'sessions');
  const project = join(dir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(sessions);
  const executable = join(dir, 'cli.mjs');
  await writeFile(executable, turn1ControlCli, { mode: 0o700 });
  const seedId = randomUUID();
  await writeFile(
    join(project, seedId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      sessionId: seedId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: null,
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );
  const registrations = (): Registration[] =>
    readdirSync(sessions).map((name) => JSON.parse(readFileSync(join(sessions, name), 'utf8')));
  const adapter = createClaudeCompatibleAdapter({
    agent: opts.agent ?? 'relay',
    profile: dir,
    executable,
    env: { ...process.env, ...opts.env },
    permissionMode: 'dontAsk',
    inventory: async () => {
      const map = new Map<string, Registration[]>();
      for (const reg of registrations()) {
        const list = map.get(reg.sessionId);
        if (list) list.push(reg);
        else map.set(reg.sessionId, [reg]);
      }
      return { reportsStatus: false, sessions: map };
    },
  });
  t.after(async () => {
    await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  const readJsonl = <T>(name: string): T[] => {
    try {
      return readFileSync(join(dir, name), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T);
    } catch {
      return [];
    }
  };
  return { adapter, dir, seedId, registrations, readJsonl };
}

for (const agent of ['claude', 'relay'] as const) {
  test(
    `${agent}: create() turn 1 registers retained writer, supports live permission switch, interrupt, and warm PID reuse`,
    { timeout: 10_000 },
    async (t) => {
      const { adapter, dir, readJsonl } = await setup(t, { agent });
      const transitions: NativeChange['transition'][] = [];
      const stopObserve = await adapter.observe!((change) => {
        if (change.transition) transitions.push(change.transition);
      });
      t.after(stopObserve);

      const turn1 = randomUUID();
      const updates: NativeStreamUpdate[] = [];
      const created = await adapter.create!(dir, 'long-turn1', [], undefined, {
        requestId: turn1,
        onStream: (_id, update) => updates.push(update),
      });
      assert.equal(created.turnId, turn1);

      const detail = await adapter.read(created.nativeId);
      assert.deepEqual(detail.access, { mode: 'reply' });
      assert.equal(detail.session.activity?.state, 'running');
      assert.equal(detail.interruptibleTurnId, turn1);
      assert.equal(detail.steerableTurnId, turn1);

      // Concurrent ordinary send is still rejected while turn 1 runs.
      await assert.rejects(
        adapter.send(created.nativeId, 'overlap', [], undefined, { requestId: randomUUID() }),
        { code: 'send_in_progress', status: 409 },
      );

      // Live permission mode switch during turn 1 succeeds over open stdin.
      const switched = await adapter.setPermissionMode!(created.nativeId, 'plan');
      assert.deepEqual(switched, { permissionMode: 'plan' });
      assert.equal((await adapter.read(created.nativeId)).replySelection?.permissionMode, 'plan');

      // Interrupt turn 1 succeeds over open stdin and settles cleanly to idle.
      await adapter.interrupt!(created.nativeId, turn1);
      assert.deepEqual(updates, [{ type: 'interrupted' }]);
      assert.deepEqual(transitions, [{ type: 'turn.interrupted', turnId: turn1 }]);
      const afterStop = await adapter.read(created.nativeId);
      assert.equal(afterStop.session.activity?.state, 'idle');
      assert.deepEqual(afterStop.access, { mode: 'reply' });
      assert.equal(afterStop.interruptibleTurnId, undefined);
      assert.equal(afterStop.replySelection?.permissionMode, 'plan');

      // Turn 2 reuses the same warm writer PID created by turn 1!
      const turn2 = randomUUID();
      await adapter.send(
        created.nativeId,
        'quick-done',
        [],
        { permissionMode: 'plan' },
        { requestId: turn2 },
      );
      await t.waitFor(
        async () =>
          assert.equal((await adapter.read(created.nativeId)).session.activity?.state, 'idle'),
        { interval: 10 },
      );
      const launches = readJsonl<{ pid: number; isCreate: boolean }>('launches.jsonl');
      assert.equal(launches.length, 1, 'turn 2 should reuse the retained create() writer PID');
      assert.equal(launches[0].isCreate, true);
    },
  );
}

test(
  'fork() with dynamic CLI-assigned session ID re-keys retained writer and supports turn 1 permission switch & interrupt',
  { timeout: 10_000 },
  async (t) => {
    const { adapter, seedId, readJsonl } = await setup(t, {
      agent: 'relay',
      env: { DYNAMIC_FORK_ID: '1' },
    });
    const turn1 = randomUUID();
    const updates: Array<{ id: string; update: NativeStreamUpdate }> = [];
    const forked = await adapter.fork!(seedId, {
      text: 'long-fork-turn1',
      requestId: turn1,
      onStream: (id, update) => updates.push({ id, update }),
    });
    assert.notEqual(forked.nativeId, seedId);
    assert.equal(forked.turnId, turn1);

    const detail = await adapter.read(forked.nativeId);
    assert.deepEqual(detail.access, { mode: 'reply' });
    assert.equal(detail.session.activity?.state, 'running');
    assert.equal(detail.interruptibleTurnId, turn1);
    assert.equal(detail.steerableTurnId, turn1);

    const switched = await adapter.setPermissionMode!(forked.nativeId, 'acceptEdits');
    assert.deepEqual(switched, { permissionMode: 'acceptEdits' });

    await adapter.interrupt!(forked.nativeId, turn1);
    assert.deepEqual(updates, [{ id: forked.nativeId, update: { type: 'interrupted' } }]);

    const settled = await adapter.read(forked.nativeId);
    assert.equal(settled.session.activity?.state, 'idle');
    assert.deepEqual(settled.access, { mode: 'reply' });
    assert.equal(settled.interruptibleTurnId, undefined);

    const controls = readJsonl<{ sessionId: string; mode?: string; subtype?: string }>(
      'controls.jsonl',
    );
    assert.ok(controls.some((c) => c.sessionId === forked.nativeId && c.mode === 'acceptEdits'));
    assert.ok(controls.some((c) => c.sessionId === forked.nativeId && c.subtype === 'interrupt'));
  },
);

test(
  'create() turn 1 abnormal exit and unregistered quick completion leave zero zombie children or stuck state',
  { timeout: 10_000 },
  async (t) => {
    // 1. Abnormal exit mid-turn 1 (after admission) cleans up retained writer and returns session to reply/idle.
    const crashEnv = await setup(t, { agent: 'relay' });
    const crashTurn = randomUUID();
    const crashed = await crashEnv.adapter.create!(crashEnv.dir, 'crash-turn1', [], undefined, {
      requestId: crashTurn,
    });
    const crashPid = crashEnv.readJsonl<{ pid: number }>('launches.jsonl')[0]?.pid;
    assert.ok(crashPid);
    assert.equal((await crashEnv.adapter.read(crashed.nativeId)).interruptibleTurnId, crashTurn);
    await writeFile(join(crashEnv.dir, crashed.nativeId + '.crash'), 'boom');
    await t.waitFor(
      async () => {
        assert.throws(() => process.kill(crashPid, 0), { code: 'ESRCH' });
        const detail = await crashEnv.adapter.read(crashed.nativeId);
        assert.equal(detail.session.activity?.state, 'idle');
        assert.deepEqual(detail.access, { mode: 'reply' });
        assert.equal(detail.interruptibleTurnId, undefined);
      },
      { interval: 20, timeout: 5_000 },
    );

    // 2. Quick completion without matching process registration closes stdin immediately so no idle child lingers.
    const unregEnv = await setup(t, { agent: 'claude', env: { SKIP_REGISTRATION: '1' } });
    const doneTurn = randomUUID();
    const completed = await unregEnv.adapter.create!(unregEnv.dir, 'quick-done', [], undefined, {
      requestId: doneTurn,
    });
    const unregPid = unregEnv.readJsonl<{ pid: number }>('launches.jsonl')[0]?.pid;
    assert.ok(unregPid);
    await t.waitFor(
      async () => {
        assert.throws(() => process.kill(unregPid, 0), { code: 'ESRCH' });
        const detail = await unregEnv.adapter.read(completed.nativeId);
        assert.equal(detail.session.activity?.state, 'idle');
        assert.deepEqual(detail.access, { mode: 'reply' });
      },
      { interval: 20, timeout: 5_000 },
    );
  },
);

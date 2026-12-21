import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createClaudeCompatibleAdapter, type Registration } from '../src/index.ts';

const fixtureCli = String.raw`#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('--allow-dangerously-skip-permissions  Allow switching into bypassPermissions');
  console.log('--permission-mode <mode> (choices: "dontAsk", "acceptEdits", "plan", "bypassPermissions")');
  process.exit(0);
}
const session_id = args[args.indexOf('--resume') + 1];
const modeIdx = args.indexOf('--permission-mode');
const initialMode = modeIdx >= 0 ? args[modeIdx + 1] : 'manual';
appendFileSync('launches.jsonl', JSON.stringify({ pid: process.pid, args, initialMode }) + '\n');

const file = 'projects/project/' + session_id + '.jsonl';
const registration = 'sessions/' + process.pid + '.json';
const register = (status) =>
  writeFileSync(registration, JSON.stringify({ sessionId: session_id, pid: process.pid, startedAt: 1, status }));
register('idle');
process.on('exit', () => { try { unlinkSync(registration); } catch {} });

function append(type, message, uuid = randomUUID()) {
  const prior = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1));
  appendFileSync(
    file,
    JSON.stringify({
      sessionId: session_id,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: prior.uuid,
      type,
      uuid,
      message,
    }) + '\n',
  );
}
const emit = (row) => console.log(JSON.stringify({ session_id, ...row }));

let behavior = 'ok';
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    if (frame.request.subtype === 'set_permission_mode') {
      appendFileSync('controls.jsonl', JSON.stringify({ pid: process.pid, mode: frame.request.mode }) + '\n');
      if (behavior === 'deny-mode') {
        console.log(JSON.stringify({
          type: 'control_response',
          response: { request_id: frame.request_id, subtype: 'error', error: 'bypass_disabled' },
        }));
        continue;
      }
      if (behavior === 'eof-mode') break;
      console.log(JSON.stringify({
        type: 'control_response',
        response: { request_id: frame.request_id, subtype: 'success', response: { mode: frame.request.mode } },
      }));
      continue;
    }
    if (frame.request.subtype === 'interrupt') {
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
  if (text === 'finish') {
    append('user', frame.message, frame.uuid);
    emit({ ...frame, isReplay: true });
    register('idle');
    emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false });
    continue;
  }
  behavior = text;
  register('busy');
  emit({ type: 'system', subtype: 'init' });
  append('user', frame.message, frame.uuid);
  emit({ ...frame, isReplay: true });
  if (text === 'once') {
    register('idle');
    emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false });
  }
}
process.stdin.destroy();
`;

async function setup(
  t: TestContext,
  opts: { allowBypassEscalationFlag?: boolean; cliScript?: string; agent?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-perm-hot-'));
  const sessions = join(dir, 'sessions');
  const project = join(dir, 'projects', 'project');
  await mkdir(project, { recursive: true });
  await mkdir(sessions);
  const executable = join(dir, 'cli.mjs');
  await writeFile(executable, opts.cliScript ?? fixtureCli, { mode: 0o700 });
  const nativeId = randomUUID();
  await writeFile(
    join(project, nativeId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      sessionId: nativeId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: null,
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );
  const external: Registration[] = [];
  const registrations = (): Registration[] =>
    readdirSync(sessions).map((name) => JSON.parse(readFileSync(join(sessions, name), 'utf8')));
  const adapter = createClaudeCompatibleAdapter({
    agent: opts.agent ?? 'claude',
    profile: dir,
    executable,
    env: process.env,
    permissionMode: 'manual',
    ...(opts.allowBypassEscalationFlag !== undefined
      ? { allowBypassEscalationFlag: opts.allowBypassEscalationFlag }
      : {}),
    inventory: async () => {
      const rows = registrations().concat(external);
      return {
        reportsStatus: false,
        sessions: rows.length ? new Map([[nativeId, rows]]) : new Map(),
      };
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
  return { adapter, dir, nativeId, external, registrations, readJsonl };
}

test('Claude setPermissionMode remembers cold mode, switches live during active and idle continuation, and reuses process', async (t) => {
  const { adapter, nativeId, readJsonl } = await setup(t, { allowBypassEscalationFlag: true });

  // 1. Cold setPermissionMode (no continuation yet) remembers mode and applies on next send.
  const cold = await adapter.setPermissionMode!(nativeId, 'acceptEdits');
  assert.deepEqual(cold, { permissionMode: 'acceptEdits' });
  assert.equal((await adapter.read(nativeId)).replySelection?.permissionMode, 'acceptEdits');

  const turn1 = randomUUID();
  await adapter.send(nativeId, 'hold', [], undefined, { requestId: turn1 });
  await t.waitFor(async () => assert.equal((await adapter.read(nativeId)).steerableTurnId, turn1), {
    interval: 10,
  });
  const launches1 = readJsonl<{ pid: number; args: string[]; initialMode: string }>(
    'launches.jsonl',
  );
  assert.equal(launches1.length, 1);
  assert.equal(launches1[0].initialMode, 'acceptEdits');
  assert.ok(launches1[0].args.includes('--allow-dangerously-skip-permissions'));

  // 2. Live setPermissionMode during active turn sends set_permission_mode control_request,
  //    keeps turn steerable, and preserves switched mode across turn completion!
  const escalated = await adapter.setPermissionMode!(nativeId, 'bypassPermissions');
  assert.deepEqual(escalated, { permissionMode: 'bypassPermissions' });
  assert.equal((await adapter.read(nativeId)).replySelection?.permissionMode, 'bypassPermissions');
  assert.equal((await adapter.read(nativeId)).steerableTurnId, turn1);

  await adapter.send(nativeId, 'finish', [], undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: turn1 },
  });
  await t.waitFor(
    async () => assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
    {
      interval: 10,
    },
  );
  assert.equal((await adapter.read(nativeId)).replySelection?.permissionMode, 'bypassPermissions');

  // 3. Idle retained continuation also accepts set_permission_mode control_request and reuses the same PID on next send!
  const idleSwitch = await adapter.setPermissionMode!(nativeId, 'plan');
  assert.deepEqual(idleSwitch, { permissionMode: 'plan' });
  assert.equal((await adapter.read(nativeId)).replySelection?.permissionMode, 'plan');

  await adapter.send(nativeId, 'once', [], { permissionMode: 'plan' }, { requestId: randomUUID() });
  await t.waitFor(
    async () => assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
    {
      interval: 10,
    },
  );
  const launchesAfter = readJsonl<{ pid: number }>('launches.jsonl');
  assert.equal(launchesAfter.length, 1, 'updated identity must reuse the warm continuation PID');
  assert.deepEqual(
    readJsonl<{ mode: string }>('controls.jsonl').map((c) => c.mode),
    ['bypassPermissions', 'plan'],
  );
});

test('Claude setPermissionMode surfaces CLI rejection, EOF, unknown modes, and external writer locks honestly', async (t) => {
  const { adapter, nativeId, external } = await setup(t);

  await assert.rejects(adapter.setPermissionMode!(nativeId, 'invalidMode'), {
    code: 'permission_mode_unavailable',
    status: 409,
  });

  // External writer lock refuses cold switch.
  external.push({ pid: process.pid, sessionId: nativeId });
  await assert.rejects(adapter.setPermissionMode!(nativeId, 'plan'), {
    code: 'read_only',
    status: 409,
  });
  external.pop();

  // CLI rejecting control_request surfaces its error without mutating remembered mode.
  const turn1 = randomUUID();
  await adapter.send(
    nativeId,
    'deny-mode',
    [],
    { permissionMode: 'acceptEdits' },
    { requestId: turn1 },
  );
  await t.waitFor(async () => assert.equal((await adapter.read(nativeId)).steerableTurnId, turn1), {
    interval: 10,
  });
  await assert.rejects(adapter.setPermissionMode!(nativeId, 'bypassPermissions'), {
    code: 'permission_mode_unavailable',
    status: 409,
    message: /bypass_disabled/,
  });
  assert.equal((await adapter.read(nativeId)).replySelection?.permissionMode, 'acceptEdits');
  await adapter.interrupt!(nativeId, turn1);

  // CLI closing stdout mid-control_request fails cleanly with 502.
  const turn2 = randomUUID();
  await adapter.send(nativeId, 'eof-mode', [], { permissionMode: 'plan' }, { requestId: turn2 });
  await t.waitFor(async () => assert.equal((await adapter.read(nativeId)).steerableTurnId, turn2), {
    interval: 10,
  });
  await assert.rejects(adapter.setPermissionMode!(nativeId, 'dontAsk'), {
    code: 'permission_mode_unavailable',
    status: 502,
  });
});

test('Compatible CLI omits --allow-dangerously-skip-permissions by default and surfaces pre-init stderr rejections as 422 native_rejected', async (t) => {
  const sandboxGuardCli = fixtureCli.replace(
    "const session_id = args[args.indexOf('--resume') + 1];",
    `if (args.includes('--allow-dangerously-skip-permissions')) {
  console.error('--dangerously-skip-permissions can only be used in Docker/sandbox containers');
  process.exit(1);
}
const session_id = args[args.indexOf('--resume') + 1];`,
  );
  const { adapter, nativeId, readJsonl } = await setup(t, {
    agent: 'compatible',
    cliScript: sandboxGuardCli,
  });
  // Warm permission reader (--help advertises --allow-dangerously-skip-permissions)
  await adapter.permissionModes!();
  // Default compatible adapter must NOT pass --allow-dangerously-skip-permissions.
  await adapter.send(nativeId, 'once', [], undefined, { requestId: randomUUID() });
  await t.waitFor(
    async () => assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
    { interval: 10 },
  );
  const launches = readJsonl<{ args: string[] }>('launches.jsonl');
  assert.equal(launches.length, 1);
  assert.ok(!launches[0].args.includes('--allow-dangerously-skip-permissions'));

  // When a CLI rejects startup flags before init and writes stderr, surface 422 native_rejected instead of 502 delivery_unknown.
  const failing = await setup(t, {
    agent: 'compatible',
    allowBypassEscalationFlag: true,
    cliScript: sandboxGuardCli,
  });
  await failing.adapter.permissionModes!();
  await assert.rejects(
    failing.adapter.send(failing.nativeId, 'once', [], undefined, { requestId: randomUUID() }),
    {
      code: 'native_rejected',
      status: 422,
      message: /--dangerously-skip-permissions can only be used in Docker\/sandbox containers/,
    },
  );
});

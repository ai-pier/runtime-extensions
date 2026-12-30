import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createClaudeCompatibleAdapter, type Registration } from '../packages/claude/src/index.ts';

const mockCli = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv;
assert.ok(args.includes('--replay-user-messages'));
const session_id = args[args.indexOf('--resume') + 1];
const file = 'projects/project/' + session_id + '.jsonl';
const registration = 'sessions/' + process.pid + '.json';

function register(status) {
  writeFileSync(
    registration,
    JSON.stringify({ sessionId: session_id, pid: process.pid, startedAt: 1, status }),
  );
}
register('idle');
process.on('exit', () => {
  try {
    unlinkSync(registration);
  } catch {}
});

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

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    assert.equal(frame.request.subtype, 'interrupt');
    console.log(
      JSON.stringify({
        type: 'control_response',
        response: { request_id: frame.request_id, subtype: 'success' },
      }),
    );
    append('user', { role: 'user', content: '[Request interrupted by user for tool use]' });
    register('idle');
    emit({ type: 'result', uuid: randomUUID(), subtype: 'error_during_execution', is_error: true });
    continue;
  }

  const text = frame.message.content[0].text;
  appendFileSync('writes', JSON.stringify({ pid: process.pid, uuid: frame.uuid, text }) + '\n');

  if (text === 'reject-before-admit') {
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 0,
      errors: ['Image exceeds pixel limit'],
    });
    process.exitCode = 1;
    break;
  }

  if (text === 'steer note') {
    append('user', frame.message, frame.uuid);
    emit({ ...frame, isReplay: true });
    continue;
  }

  register('busy');
  emit({ type: 'system', subtype: 'init' });
  append('user', frame.message, frame.uuid);
  emit({ ...frame, isReplay: true });

  if (text === 'next turn') {
    append('assistant', {
      role: 'assistant',
      model: 'fixture',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'next turn done' }],
    });
    register('idle');
    emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false });
  }
}
process.stdin.destroy();
`;

async function setupDaemon(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-daemon-lock-'));
  const stateDir = join(dir, 'daemon-state');
  const sessionsDir = join(dir, 'sessions');
  const projectDir = join(dir, 'projects', 'project');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const executable = join(dir, 'mock-cli.mjs');
  await writeFile(executable, mockCli, { mode: 0o700 });

  const nativeId = randomUUID();
  await writeFile(
    join(projectDir, nativeId + '.jsonl'),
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

  const registrations = (): Registration[] =>
    readdirSync(sessionsDir).map((name) =>
      JSON.parse(readFileSync(join(sessionsDir, name), 'utf8')),
    );

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile: dir,
    executable,
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => {
      const rows = registrations();
      return {
        reportsStatus: false,
        sessions: rows.length ? new Map([[nativeId, rows]]) : new Map(),
      };
    },
  });

  const journal = new SendJournal(stateDir);
  const service = new PierService([{ source: 'claude-daemon', adapter }], () => true);
  const server = buildServer({ journal, service });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  t.after(async () => {
    await server.close();
    await adapter.close?.();
    await rm(dir, { recursive: true, force: true });
  });

  const listed = await client.list();
  const publicId = listed.sessions[0].id;
  return { dir, nativeId, publicId, client, registrations };
}

test(
  'Claude send releases daemon journal lock on admission so steer and interrupt succeed while running',
  { timeout: 15_000 },
  async (t) => {
    const { dir, nativeId, publicId, client, registrations } = await setupDaemon(t);

    // 1. Long-running turn returns Receipt immediately on init + user replay while CLI stays running.
    const turnId = randomUUID();
    const receipt = await client.send(publicId, 'long task', turnId);
    assert.deepEqual(receipt, { nativeId, turnId, clientMessageId: turnId });
    assert.equal((await client.operation(turnId)).state, 'completed');

    const runningDetail = await client.read(publicId);
    assert.equal(runningDetail.session.activity.state, 'running');
    assert.equal(runningDetail.interruptibleTurnId, turnId);
    assert.equal(runningDetail.steerableTurnId, turnId);
    const writerPid = registrations()[0]?.pid;
    assert.ok(writerPid);

    // 2. Non-queued concurrent send without delivery is still blocked with 409 send_in_progress,
    // and the daemon releases the transient claim so the requestId is not poisoned as failed.
    const overlapId = randomUUID();
    await assert.rejects(client.send(publicId, 'overlap', overlapId, { queueIfBusy: false }), {
      status: 409,
      code: 'send_in_progress',
    });
    await assert.rejects(client.operation(overlapId), {
      status: 404,
      code: 'operation_not_found',
    });

    // 3. Steer through real HTTP Daemon + SendJournal succeeds with 200 (no 409 lock deadlock).
    const steerId = randomUUID();
    const steerReceipt = await client.send(publicId, 'steer note', steerId, {
      delivery: { mode: 'steer', turnId },
    });
    assert.deepEqual(steerReceipt, { nativeId, turnId, clientMessageId: steerId });
    assert.equal((await client.operation(steerId)).state, 'completed');

    // 4. Interrupt through real HTTP Daemon + SendJournal succeeds with 200 (no 409 lock deadlock),
    // returns session to idle, and reuses the same writer for the next turn.
    const stopId = randomUUID();
    const interruptReceipt = await client.interrupt(publicId, turnId, stopId);
    assert.deepEqual(interruptReceipt, { nativeId, turnId });
    assert.equal((await client.operation(stopId)).state, 'completed');

    const idleDetail = await client.read(publicId);
    assert.equal(idleDetail.session.activity.state, 'idle');
    assert.equal(idleDetail.interruptibleTurnId, undefined);
    assert.equal(idleDetail.steerableTurnId, undefined);

    const nextId = randomUUID();
    const nextReceipt = await client.send(publicId, 'next turn', nextId);
    assert.deepEqual(nextReceipt, { nativeId, turnId: nextId, clientMessageId: nextId });
    await t.waitFor(
      async () => {
        const afterNext = await client.read(publicId);
        assert.equal(afterNext.session.activity.state, 'idle');
        assert.ok(afterNext.messages.some((m) => m.text === 'next turn done'));
      },
      { interval: 10 },
    );

    const writes = readFileSync(join(dir, 'writes'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; uuid: string; text: string });
    assert.deepEqual(
      writes.map((entry) => [entry.uuid, entry.text]),
      [
        [turnId, 'long task'],
        [steerId, 'steer note'],
        [nextId, 'next turn'],
      ],
    );
    assert.ok(writes.every((entry) => entry.pid === writerPid));
  },
);

test(
  'Claude pre-admission rejection still fails synchronously with 422 native_rejected through daemon journal',
  { timeout: 15_000 },
  async (t) => {
    const { nativeId, publicId, client } = await setupDaemon(t);

    const rejectedId = randomUUID();
    await assert.rejects(client.send(publicId, 'reject-before-admit', rejectedId), {
      status: 422,
      code: 'native_rejected',
      message: /Image exceeds pixel limit/,
    });
    const op = await client.operation(rejectedId);
    assert.equal(op.state, 'failed');
    assert.equal(op.error?.code, 'native_rejected');

    // Session remains healthy and accepts a normal subsequent turn.
    const followId = randomUUID();
    const receipt = await client.send(publicId, 'next turn', followId);
    assert.deepEqual(receipt, { nativeId, turnId: followId, clientMessageId: followId });
    await t.waitFor(
      async () => {
        const detail = await client.read(publicId);
        assert.equal(detail.session.activity.state, 'idle');
        assert.ok(detail.messages.some((m) => m.text === 'next turn done'));
      },
      { interval: 10 },
    );
  },
);

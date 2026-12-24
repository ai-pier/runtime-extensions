import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PierError } from '@ai-pier/core';
import { createClaudeCompatibleAdapter, type Registration } from '../src/index.ts';
import { forkClaude } from '../src/native.ts';

async function assertProcessGone(t: TestContext, pid: number) {
  await t.waitFor(
    () => {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    },
    { interval: 20, timeout: 5_000 },
  );
}

async function createProfileFixture(t: TestContext, script: string) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-turn1-hardening-'));
  const sessions = join(dir, 'sessions');
  const project = join(dir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(sessions);
  const executable = join(dir, 'cli.mjs');
  await writeFile(executable, script, { mode: 0o700 });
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
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, project, sessions, executable, seedId, registrations };
}

test(
  'P0-1: uninitialized fork fast-success with open stdin closes child immediately and never deadlocks session',
  { timeout: 10_000 },
  async (t) => {
    const cli = String.raw`#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const isFork = args.includes('--fork-session');
const sessionIdx = args.indexOf('--session-id');
const candidateId = sessionIdx >= 0 ? args[sessionIdx + 1] : args[args.indexOf('--resume') + 1];
const sessionId = isFork ? randomUUID() : candidateId;
const projectDir = 'projects/' + process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
const file = projectDir + '/' + sessionId + '.jsonl';
appendFileSync('launches.jsonl', JSON.stringify({ pid: process.pid, sessionId, isFork }) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  const row = {
    sessionId,
    cwd: process.cwd(),
    timestamp: new Date().toISOString(),
    isSidechain: false,
    parentUuid: null,
    type: 'user',
    uuid: frame.uuid ?? randomUUID(),
    message: frame.message,
  };
  appendFileSync(file, JSON.stringify(row) + '\n');
  if (isFork) {
    // Emit result:success WITHOUT system/init while keeping stdin loop open.
    console.log(JSON.stringify({ session_id: sessionId, type: 'result', subtype: 'success', is_error: false }));
    continue;
  }
  console.log(JSON.stringify({ session_id: sessionId, type: 'system', subtype: 'init' }));
  console.log(JSON.stringify({ ...frame, session_id: sessionId, isReplay: true }));
  console.log(JSON.stringify({ session_id: sessionId, type: 'result', subtype: 'success', is_error: false }));
}
`;
    const { dir, executable, seedId } = await createProfileFixture(t, cli);
    const adapter = createClaudeCompatibleAdapter({
      agent: 'relay',
      profile: dir,
      executable,
      env: process.env,
      permissionMode: 'dontAsk',
      inventory: async () => ({ reportsStatus: false, sessions: new Map() }),
    });
    t.after(() => adapter.close!());

    const req1 = randomUUID();
    const forked = await adapter.fork!(seedId, { text: 'fast-fork-no-init', requestId: req1 });
    assert.notEqual(forked.nativeId, seedId);
    assert.equal(forked.clientMessageId, req1);

    const launches = readFileSync(join(dir, 'launches.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number });
    assert.equal(launches.length, 1);
    await assertProcessGone(t, launches[0].pid);

    // Session must be immediately idle & replyable (no retained ready=false deadlock).
    const detail = await adapter.read(forked.nativeId);
    assert.deepEqual(detail.access, { mode: 'reply' });
    assert.equal(detail.session.activity?.state, 'idle');

    // Follow-up turn must succeed cleanly (no 409 send_in_progress).
    const req2 = randomUUID();
    const next = await adapter.send(forked.nativeId, 'turn2', [], undefined, { requestId: req2 });
    assert.equal(next.nativeId, forked.nativeId);
    assert.equal(next.turnId, req2);
  },
);

test(
  'P0-2: fork initTimeoutMs triggers 504 claude_init_timeout and reaps child; echoing sourceNativeId fails closed immediately',
  { timeout: 10_000 },
  async (t) => {
    // 1. Hang without init -> 504 claude_init_timeout and SIGTERM reap.
    const hangCli = String.raw`#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync('hang.pid', String(process.pid));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`;
    const hangEnv = await createProfileFixture(t, hangCli);
    const startedAt = Date.now();
    await assert.rejects(
      forkClaude(
        {
          agent: 'relay',
          permissionMode: 'dontAsk',
          executable: hangEnv.executable,
          env: { ...process.env, CLAUDE_CONFIG_DIR: hangEnv.dir },
          initTimeoutMs: 60,
        },
        { nativeId: hangEnv.seedId, cwd: hangEnv.dir, title: '', updatedAt: '' },
        randomUUID(),
        'hang-fork',
        [],
        async () => undefined,
        { requestId: randomUUID() },
      ),
      { code: 'claude_init_timeout', status: 504 },
    );
    assert.ok(Date.now() - startedAt < 5_000);
    const hangPid = Number(readFileSync(join(hangEnv.dir, 'hang.pid'), 'utf8'));
    await assertProcessGone(t, hangPid);

    // 2. Echoing sourceNativeId in fork system/init aborts immediately instead of hanging.
    const echoCli = String.raw`#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const sourceId = args[args.indexOf('--resume') + 1];
writeFileSync('echo.pid', String(process.pid));
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sourceId }));
}
`;
    const echoEnv = await createProfileFixture(t, echoCli);
    const adapter = createClaudeCompatibleAdapter({
      agent: 'relay',
      profile: echoEnv.dir,
      executable: echoEnv.executable,
      env: process.env,
      permissionMode: 'dontAsk',
      inventory: async () => ({ reportsStatus: false, sessions: new Map() }),
    });
    t.after(() => adapter.close!());

    const echoStart = Date.now();
    await assert.rejects(
      adapter.fork!(echoEnv.seedId, { text: 'bad-fork', requestId: randomUUID() }),
      { code: 'delivery_unknown', status: 502 },
    );
    assert.ok(Date.now() - echoStart < 5_000);
    const echoPid = Number(readFileSync(join(echoEnv.dir, 'echo.pid'), 'utf8'));
    await assertProcessGone(t, echoPid);
    assert.deepEqual((await adapter.read(echoEnv.seedId)).access, { mode: 'reply' });
  },
);

test(
  'P0-3: adapter.close() during create()/fork() async setup prevents spawning any orphan child or leaking provider release',
  { timeout: 10_000 },
  async (t) => {
    const cli = String.raw`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync('spawned.log', String(process.pid) + '\n');
setInterval(() => {}, 1000);
`;
    for (const kind of ['create', 'fork'] as const) {
      const { dir, executable, seedId } = await createProfileFixture(t, cli);
      let releases = 0;
      let releaseGate!: () => void;
      const enteredAsyncStep = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let resumeAsyncStep!: () => void;
      const waitGate = new Promise<void>((resolve) => {
        resumeAsyncStep = resolve;
      });
      const adapter = createClaudeCompatibleAdapter({
        agent: 'claude',
        profile: dir,
        executable,
        env: process.env,
        permissionMode: 'dontAsk',
        inventory: async () => ({ reportsStatus: false, sessions: new Map() }),
        providers: {
          list: () => [],
          assigned: () => 'proxy',
          remember: async () => {
            if (kind === 'create') {
              releaseGate();
              await waitGate;
            }
          },
          resolve: async () => {
            if (kind === 'fork') {
              releaseGate();
              await waitGate;
            }
            return {
              profile: { id: 'proxy', label: 'Proxy', mode: 'proxy', hasCredentials: false },
              release: async () => {
                releases += 1;
              },
            };
          },
        },
      });
      const pending =
        kind === 'create'
          ? adapter.create!(
              dir,
              'race-create',
              [],
              { provider: 'proxy' },
              { requestId: randomUUID() },
            )
          : adapter.fork!(seedId, { text: 'race-fork', requestId: randomUUID() });

      await enteredAsyncStep;
      const closing = adapter.close!();
      resumeAsyncStep();
      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'runtime_unavailable');
        assert.equal(error.status, 503);
        return true;
      });
      await closing;
      assert.equal(
        existsSync(join(dir, 'spawned.log')),
        false,
        `${kind} must not spawn after close`,
      );
      assert.equal(releases, 1, `${kind} must release provider handle cleanly`);
    }
  },
);

test(
  'P0-4 & P2-2: fork Turn 2 reuses same PID, rejects foreign session_id on Turn 2+, and create fast-path preserves clientMessageId',
  { timeout: 10_000 },
  async (t) => {
    const cli = String.raw`#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const isFork = args.includes('--fork-session');
const sessionIdx = args.indexOf('--session-id');
const candidateId = sessionIdx >= 0 ? args[sessionIdx + 1] : args[args.indexOf('--resume') + 1];
const sessionId = isFork ? randomUUID() : candidateId;
const projectDir = 'projects/' + process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
const file = projectDir + '/' + sessionId + '.jsonl';
const registration = 'sessions/' + process.pid + '.json';
const register = (status) =>
  writeFileSync(registration, JSON.stringify({ sessionId, pid: process.pid, startedAt: 1, status }));
register('idle');
process.on('exit', () => {
  try { unlinkSync(registration); } catch {}
});
appendFileSync('launches.jsonl', JSON.stringify({ pid: process.pid, sessionId, isFork }) + '\n');

function appendUser(uuid, message) {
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
      type: 'user',
      uuid,
      message,
    }) + '\n',
  );
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  const text = frame.message.content[0].text;
  register('busy');
  appendUser(frame.uuid ?? randomUUID(), frame.message);
  if (text === 'hijack-turn2') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID() }));
    continue;
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
  console.log(JSON.stringify({ ...frame, session_id: sessionId, isReplay: true }));
  register('idle');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId }));
}
`;
    const { dir, executable, seedId, registrations } = await createProfileFixture(t, cli);
    const adapter = createClaudeCompatibleAdapter({
      agent: 'relay',
      profile: dir,
      executable,
      env: process.env,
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
    t.after(() => adapter.close!());

    // 1. Fast create() preserves clientMessageId on Receipt consistently.
    const createReq = randomUUID();
    const created = await adapter.create!(dir, 'fast-create', [], undefined, {
      requestId: createReq,
    });
    assert.equal(created.turnId, createReq);
    assert.equal(created.clientMessageId, createReq);

    // 2. Dynamic fork Turn 1 completes -> Turn 2 reuses the exact same warm PID.
    const forkReq = randomUUID();
    const forked = await adapter.fork!(seedId, { text: 'fork-turn1', requestId: forkReq });
    assert.notEqual(forked.nativeId, seedId);
    assert.equal(forked.clientMessageId, forkReq);
    await t.waitFor(
      async () =>
        assert.equal((await adapter.read(forked.nativeId)).session.activity?.state, 'idle'),
      { interval: 10 },
    );

    const turn2Req = randomUUID();
    const turn2 = await adapter.send(forked.nativeId, 'fork-turn2', [], undefined, {
      requestId: turn2Req,
    });
    assert.equal(turn2.nativeId, forked.nativeId);
    assert.equal(turn2.turnId, turn2Req);
    await t.waitFor(
      async () =>
        assert.equal((await adapter.read(forked.nativeId)).session.activity?.state, 'idle'),
      { interval: 10 },
    );

    const forkLaunches = readFileSync(join(dir, 'launches.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; sessionId: string; isFork: boolean })
      .filter((row) => row.sessionId === forked.nativeId);
    assert.equal(forkLaunches.length, 1, 'Turn 2 after fork must reuse the same warm PID');
    const forkPid = forkLaunches[0].pid;

    // 3. Turn 3 emits foreign session_id on system/init -> fail-closed & abort child (no rebind!).
    await assert.rejects(
      adapter.send(forked.nativeId, 'hijack-turn2', [], undefined, { requestId: randomUUID() }),
      { code: 'delivery_unknown', status: 502 },
    );
    await assertProcessGone(t, forkPid);
    assert.deepEqual((await adapter.read(forked.nativeId)).access, { mode: 'reply' });
  },
);

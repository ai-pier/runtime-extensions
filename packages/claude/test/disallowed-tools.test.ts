import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  createClaudeAdapter,
  createClaudeCompatibleAdapter,
  type Registration,
} from '../src/index.ts';
import { disallowedToolsArgs, normalizeClaudeDisallowedTools } from '../src/native-process.ts';

interface LaunchRecord {
  pid: number;
  args: string[];
  mode: 'create' | 'fork' | 'resume';
}

const fixtureCli = String.raw`#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'agents') {
  console.log('[]');
  process.exit(0);
}
if (args[0] === '--help') {
  console.log('--permission-mode <mode> (choices: "dontAsk", "acceptEdits", "plan", "bypassPermissions")');
  process.exit(0);
}

const isFork = args.includes('--fork-session');
const isResume = args.includes('--resume');
const isReplay = args.includes('--replay-user-messages');
const isStreamInput = args.includes('--input-format');
const mode = isFork ? 'fork' : isResume ? 'resume' : 'create';
const sessionIdx = args.indexOf('--session-id');
const resumeIdx = args.indexOf('--resume');
const targetId = isFork
  ? args[sessionIdx + 1]
  : sessionIdx >= 0
    ? args[sessionIdx + 1]
    : args[resumeIdx + 1];

appendFileSync('launches.jsonl', JSON.stringify({ pid: process.pid, args, mode }) + '\n');

const projectFile = 'projects/project/' + targetId + '.jsonl';
const registration = 'sessions/' + process.pid + '.json';
const register = (status) =>
  writeFileSync(
    registration,
    JSON.stringify({ sessionId: targetId, pid: process.pid, startedAt: 1, status }),
  );
if (isReplay) {
  register('idle');
  process.on('exit', () => {
    try {
      unlinkSync(registration);
    } catch {}
  });
}

function appendTurn(uuid, content) {
  let parentUuid = null;
  try {
    const lines = readFileSync(projectFile, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) parentUuid = JSON.parse(lines.at(-1)).uuid;
  } catch {}
  appendFileSync(
    projectFile,
    JSON.stringify({
      sessionId: targetId,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid,
      type: 'user',
      uuid,
      message: { role: 'user', content },
    }) + '\n',
  );
}

if (!isStreamInput) {
  const prompt = readFileSync(0, 'utf8').trim();
  appendTurn(randomUUID(), prompt);
  console.log(JSON.stringify({ session_id: targetId, type: 'system', subtype: 'init' }));
  console.log(
    JSON.stringify({ session_id: targetId, type: 'result', subtype: 'success', is_error: false }),
  );
  process.exit(0);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (isReplay) register('busy');
  const uuid = frame.uuid ?? randomUUID();
  const content = frame.message?.content ?? 'ok';
  appendTurn(uuid, content);
  console.log(JSON.stringify({ session_id: targetId, type: 'system', subtype: 'init' }));
  if (isReplay) {
    console.log(JSON.stringify({ ...frame, session_id: targetId, isReplay: true }));
    register('idle');
  }
  console.log(
    JSON.stringify({
      session_id: targetId,
      type: 'result',
      subtype: 'success',
      is_error: false,
      user_message_uuid: uuid,
    }),
  );
  if (!isReplay) break;
}
process.stdin.destroy();
`;

function extractDisallowedFlag(args: readonly string[]): string[] {
  const index = args.indexOf('--disallowedTools');
  return index >= 0 ? args.slice(index, index + 2) : [];
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-disallowed-'));
  const sessions = join(dir, 'sessions');
  const project = join(dir, 'projects', 'project');
  await mkdir(project, { recursive: true });
  await mkdir(sessions, { recursive: true });
  const executable = join(dir, 'claude-stub.mjs');
  await writeFile(executable, fixtureCli, { mode: 0o700 });
  const existingId = randomUUID();
  await writeFile(
    join(project, existingId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      sessionId: existingId,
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
    agent: 'claude',
    profile: dir,
    executable,
    env: process.env,
    permissionMode: 'manual',
    extraArgs: ['--permission-prompts', 'none'],
    inventory: async () => {
      const rows = registrations();
      const map = new Map<string, Registration[]>();
      for (const row of rows) {
        const list = map.get(row.sessionId) ?? [];
        list.push(row);
        map.set(row.sessionId, list);
      }
      return { reportsStatus: false, sessions: map };
    },
  });
  t.after(async () => {
    await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  const readLaunches = (): LaunchRecord[] => {
    try {
      return readFileSync(join(dir, 'launches.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LaunchRecord);
    } catch {
      return [];
    }
  };
  const waitIdle = async (nativeId: string) => {
    await t.waitFor(
      async () => assert.equal((await adapter.read(nativeId)).session.activity?.state, 'idle'),
      { interval: 10, timeout: 5_000 },
    );
  };
  return { adapter, dir, existingId, readLaunches, waitIdle };
}

test('disallowedToolsArgs validates, deduplicates, omits empty, and blocks flag injection', () => {
  assert.deepEqual(disallowedToolsArgs(undefined), []);
  assert.deepEqual(disallowedToolsArgs([]), []);
  assert.deepEqual(disallowedToolsArgs(['Bash', 'Edit']), ['--disallowedTools', 'Bash,Edit']);
  assert.deepEqual(
    disallowedToolsArgs(['Bash', 'Edit', 'Bash', 'mcp__pier__session_send', 'tool:v1.2-beta']),
    ['--disallowedTools', 'Bash,Edit,mcp__pier__session_send,tool:v1.2-beta'],
  );
  assert.deepEqual(normalizeClaudeDisallowedTools(['a'.repeat(64)]), ['a'.repeat(64)]);

  for (const invalid of [
    ['-Bash'],
    ['--dangerously-skip-permissions'],
    ['-'],
    [''],
    ['Bash Edit'],
    ['Bash,Edit'],
    ['Bash;rm'],
    ['Bash\nEdit'],
    ['a'.repeat(65)],
    Array.from({ length: 33 }, (_, idx) => `Tool${idx}`),
  ]) {
    assert.throws(
      () => disallowedToolsArgs(invalid),
      { code: 'invalid_request', status: 400 },
      `expected rejection for ${JSON.stringify(invalid)}`,
    );
  }
  assert.throws(() => disallowedToolsArgs('Bash' as unknown as string[]), {
    code: 'invalid_request',
    status: 400,
  });
});

test('Claude adapter advertises supportsDisallowedTools and passes --disallowedTools across create, fork, and one-shot send', async (t) => {
  const { adapter, dir, existingId, readLaunches } = await setup(t);
  assert.equal(adapter.supportsDisallowedTools, true);
  const defaultAdapter = createClaudeAdapter({
    profile: dir,
    executable: join(dir, 'claude-stub.mjs'),
  });
  assert.equal(defaultAdapter.supportsDisallowedTools, true);
  t.after(() => defaultAdapter.close!());

  // 1. create with disallowedTools -> passes --disallowedTools Bash,Edit
  const createdRestricted = await adapter.create!(dir, 'create restricted', [], {
    disallowedTools: ['Bash', 'Edit'],
  });
  assert.ok(createdRestricted.nativeId);
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), [
    '--disallowedTools',
    'Bash,Edit',
  ]);

  // 2. create without disallowedTools, with empty array, and in plan mode -> never emits --disallowedTools
  await adapter.create!(dir, 'create default', [], undefined);
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);
  await adapter.create!(dir, 'create empty', [], { disallowedTools: [] });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);
  await adapter.create!(dir, 'create plan', [], { permissionMode: 'plan' });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);

  // 3. fork with disallowedTools vs omitted/empty
  await adapter.fork!(existingId, {
    text: 'fork restricted',
    settings: { disallowedTools: ['Bash', 'Edit'] },
  });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), [
    '--disallowedTools',
    'Bash,Edit',
  ]);
  await adapter.fork!(existingId, { text: 'fork default' });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);
  await adapter.fork!(existingId, { text: 'fork empty', settings: { disallowedTools: [] } });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);

  // 4. one-shot send (no requestId) with disallowedTools vs omitted/empty
  await adapter.send(existingId, 'send restricted', [], { disallowedTools: ['Bash', 'Edit'] });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), [
    '--disallowedTools',
    'Bash,Edit',
  ]);
  await adapter.send(existingId, 'send default', [], undefined);
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);
  await adapter.send(existingId, 'send empty', [], { disallowedTools: [] });
  assert.deepEqual(extractDisallowedFlag(readLaunches().at(-1)!.args), []);

  // 5. Invalid / leading-dash tools fail fast across create, fork, and send without spawning CLI
  const launchCountBefore = readLaunches().length;
  await assert.rejects(
    adapter.create!(dir, 'bad create', [], { disallowedTools: ['--dangerously-skip-permissions'] }),
    { code: 'invalid_request', status: 400 },
  );
  await assert.rejects(
    adapter.fork!(existingId, { text: 'bad fork', settings: { disallowedTools: ['-Bash'] } }),
    { code: 'invalid_request', status: 400 },
  );
  await assert.rejects(adapter.send(existingId, 'bad send', [], { disallowedTools: ['Bash;id'] }), {
    code: 'invalid_request',
    status: 400,
  });
  assert.equal(readLaunches().length, launchCountBefore);
});

test('retained continuation process restarts when disallowedTools changes and reuses only matching tool policy', async (t) => {
  const { adapter, existingId, readLaunches, waitIdle } = await setup(t);

  // Turn 1: unrestricted -> launches PID 1 without --disallowedTools
  await adapter.send(existingId, 'turn 1', [], undefined, { requestId: randomUUID() });
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 1);
  assert.deepEqual(extractDisallowedFlag(readLaunches()[0].args), []);

  // Turn 2: empty array normalizes to unrestricted -> reuses PID 1
  await adapter.send(
    existingId,
    'turn 2',
    [],
    { disallowedTools: [] },
    { requestId: randomUUID() },
  );
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 1);

  // Turn 3: restrict ['Bash', 'Edit'] -> MUST restart continuation with --disallowedTools Bash,Edit
  await adapter.send(
    existingId,
    'turn 3',
    [],
    { disallowedTools: ['Bash', 'Edit'] },
    { requestId: randomUUID() },
  );
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 2);
  assert.notEqual(readLaunches()[1].pid, readLaunches()[0].pid);
  assert.deepEqual(extractDisallowedFlag(readLaunches()[1].args), [
    '--disallowedTools',
    'Bash,Edit',
  ]);

  // Turn 4: equivalent deduplicated list ['Bash', 'Edit', 'Bash'] -> reuses PID 2
  await adapter.send(
    existingId,
    'turn 4',
    [],
    { disallowedTools: ['Bash', 'Edit', 'Bash'] },
    { requestId: randomUUID() },
  );
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 2);

  // Turn 5: different tool list ['Bash'] -> MUST restart continuation with --disallowedTools Bash
  await adapter.send(
    existingId,
    'turn 5',
    [],
    { disallowedTools: ['Bash'] },
    { requestId: randomUUID() },
  );
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 3);
  assert.deepEqual(extractDisallowedFlag(readLaunches()[2].args), ['--disallowedTools', 'Bash']);

  // Turn 6: omit disallowedTools -> MUST restart unrestricted continuation without leaking previous restriction
  await adapter.send(existingId, 'turn 6', [], undefined, { requestId: randomUUID() });
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 4);
  assert.deepEqual(extractDisallowedFlag(readLaunches()[3].args), []);

  // Turn 7: invalid disallowedTools fails fast without restarting or killing the healthy warm writer
  await assert.rejects(
    adapter.send(
      existingId,
      'turn 7 bad',
      [],
      { disallowedTools: ['-x'] },
      { requestId: randomUUID() },
    ),
    { code: 'invalid_request', status: 400 },
  );
  assert.equal(readLaunches().length, 4);

  // Warm unrestricted writer is still reusable after rejected call
  await adapter.send(existingId, 'turn 8', [], undefined, { requestId: randomUUID() });
  await waitIdle(existingId);
  assert.equal(readLaunches().length, 4);
});

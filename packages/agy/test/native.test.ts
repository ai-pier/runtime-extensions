import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeTransition } from '@ai-pier/core';
import { createAgyAdapter } from '../src/index.ts';
import { heldAgyWriters } from '../src/locks.ts';
import { connectAgy } from '../src/transport.ts';

test('connectAgy stdio JSON-RPC transport handles requests, server permission callbacks, error codes, and clean close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-transport-'));
  const profile = join(dir, 'myprofile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeCli = join(dir, 'fake-agy.mjs');
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let receivedArgs = process.argv.slice(2);
let capabilities;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    capabilities ??= msg.params.clientCapabilities;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, args: receivedArgs, capabilities } }) + '\\n');
    return;
  }
  if (msg.method === 'session/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessions: [] } }) + '\\n');
    return;
  }
  if (msg.method === 'session/notfound') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/auth') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/trigger_perm') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { name: 'run_command' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } }) + '\\n');
    return;
  }
  if (!msg.method && msg.id === 'srv-1') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'perm_echo', result: msg.result } } }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const rpc = await connectAgy({ profile, executable: fakeCli });
  t.after(() => rpc.close?.());

  assert.deepEqual(await rpc.request('session/list', {}), { sessions: [] });
  await assert.rejects(() => rpc.request('session/notfound', {}), {
    code: 'session_not_found',
    status: 404,
  });
  await assert.rejects(() => rpc.request('session/auth', {}), {
    code: 'agy_auth_required',
    status: 503,
  });

  const bypassRpc = await connectAgy({ profile, executable: fakeCli, skipPermissions: true });
  t.after(() => bypassRpc.close?.());
  const bypassInit = (await bypassRpc.request('initialize', { protocolVersion: 1 })) as {
    args?: string[];
  };
  assert.ok(bypassInit.args?.includes('--dangerously-skip-permissions'));
  const standardInit = (await rpc.request('initialize', { protocolVersion: 1 })) as {
    args?: string[];
    capabilities?: { elicitation?: unknown };
  };
  assert.deepEqual(standardInit.capabilities?.elicitation, { form: {} });
  assert.ok(!standardInit.args?.includes('--dangerously-skip-permissions'));

  const seen: Array<Record<string, unknown> | null> = [];
  const stop = rpc.observe!((frame) => {
    seen.push(frame);
    if (frame?.method === 'session/request_permission' && frame.id) {
      rpc.respond!(frame.id as string, { outcome: { outcome: 'selected', optionId: 'allow' } });
    }
  });
  t.after(stop);

  rpc.notify!('session/trigger_perm', {});
  const deadline = Date.now() + 3000;
  while (
    !seen.some(
      (f) =>
        f?.method === 'session/update' &&
        (f.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
          'perm_echo',
    ) &&
    Date.now() < deadline
  ) {
    await delay(20);
  }
  const echo = seen.find(
    (f) =>
      f?.method === 'session/update' &&
      (f.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === 'perm_echo',
  );
  assert.ok(echo);
});

test('connectAgy detects sessionCapabilities.fork from initialize and maps -32601 on session/fork to fork_unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-transport-fork-cap-'));
  const profile = join(dir, 'myprofile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const capCli = join(dir, 'cap-agy.mjs');
  await writeFile(
    capCli,
    `#!/usr/bin/env node
import readline from 'node:readline';
const allowFork = process.env.FAKE_ALLOW_FORK === '1';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const sessionCapabilities = allowFork ? { resume: {}, fork: {} } : { resume: {} };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/fork') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Method not found: session/fork' },
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const withFork = await connectAgy({
    profile,
    executable: capCli,
    env: { ...process.env, FAKE_ALLOW_FORK: '1' },
  });
  t.after(() => withFork.close?.());
  assert.equal(withFork.supportsFork, true);

  const withoutFork = await connectAgy({
    profile,
    executable: capCli,
    env: { ...process.env, FAKE_ALLOW_FORK: '0' },
  });
  t.after(() => withoutFork.close?.());
  assert.equal(withoutFork.supportsFork, false);

  await assert.rejects(() => withoutFork.request('session/fork', { sessionId: 's1' }), {
    code: 'fork_unavailable',
    status: 409,
  });
});

test('heldAgyWriters detects active BSD flock on presence/<id>.lock on Linux/macOS', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  const profile = await mkdtemp(join(tmpdir(), 'agy-lock-test-'));
  const presence = join(profile, 'presence');
  await mkdir(presence, { recursive: true });
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sid = '12345678-1234-1234-1234-123456789abc';
  const lockPath = join(presence, sid + '.lock');
  await writeFile(lockPath, '');

  const before = await heldAgyWriters(profile, [sid]);
  assert.equal(before.has(sid), false);

  // Spawn python3 briefly holding an exclusive flock on lockPath
  const { spawn } = await import('node:child_process');
  const holder = spawn('python3', [
    '-c',
    `import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR)
fcntl.flock(fd, fcntl.LOCK_EX)
print("LOCKED", flush=True)
sys.stdin.read()
`,
    lockPath,
  ]);
  t.after(() => {
    holder.kill('SIGTERM');
  });

  await new Promise<void>((resolve, reject) => {
    holder.stdout.once('data', () => resolve());
    holder.once('error', reject);
  });

  const during = await heldAgyWriters(profile, [sid]);
  assert.equal(during.has(sid), true);

  holder.stdin.end();
  await new Promise<void>((resolve) => holder.once('close', () => resolve()));

  const after = await heldAgyWriters(profile, [sid]);
  assert.equal(after.has(sid), false);
});

async function isolatedProfile(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), 'pier-native-agy-'));
  const profile = join(tmp, 'antigravity-cli');
  const work = join(tmp, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // Copy auth/config files into isolated profile without copying conversations or modifying real profile.
  const realGemini = join(homedir(), '.gemini');
  const realCli = join(realGemini, 'antigravity-cli');
  for (const file of await readdir(realCli)) {
    if (file.startsWith('conversation_summaries')) continue;
    const src = join(realCli, file);
    if ((await stat(src)).isFile()) await cp(src, join(profile, file), { dereference: true });
  }
  for (const file of await readdir(realGemini)) {
    const src = join(realGemini, file);
    if ((await stat(src)).isFile()) await cp(src, join(tmp, file), { dereference: true });
  }
  return { tmp, profile, work };
}

test(
  'native Agy CLI isolated profile: create, stream, image upload, cold-start read, and cancel',
  { skip: process.env.PIER_NATIVE_AGY !== '1' },
  async (t) => {
    const { profile, work } = await isolatedProfile(t);
    const adapter = createAgyAdapter({ profile, watchFiles: false });
    t.after(() => adapter.close?.());

    const models = await adapter.createModels!(work);
    assert.ok(models.models.length > 0);
    const chosenModel = models.models.find((m) => m.id === 'gemini-4-hydrogen') ?? models.models[0];
    const chosenEffort = chosenModel.efforts[0]?.id;

    const pngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const streams: unknown[] = [];
    const created = await adapter.create!(
      work,
      'Reply with exactly one word: AGY_NATIVE_OK',
      [{ mediaType: 'image/png', data: pngB64 }],
      {
        model: chosenModel.id,
        ...(chosenEffort && { effort: chosenEffort }),
        permissionMode: 'auto',
      },
      {
        onStream: (_id, update) => streams.push(update),
      },
    );
    assert.ok(created.nativeId);

    // Wait for completion (activity becomes idle)
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const detail = await adapter.read(created.nativeId);
      if (
        detail.session.activity?.state === 'idle' &&
        detail.messages.some((m) => m.role === 'assistant')
      ) {
        break;
      }
      await delay(300);
    }

    await adapter.close?.();

    // Cold-start a brand-new adapter instance on the same isolated profile and read by nativeId directly!
    const cold = createAgyAdapter({ profile, watchFiles: false });
    t.after(() => cold.close?.());

    const coldDetail = await cold.read(created.nativeId, {
      recentTurns: 2,
      toolBodies: 'on-demand',
    });
    assert.equal(coldDetail.session.nativeId, created.nativeId);
    assert.equal(coldDetail.session.cwd, work);
    assert.ok(
      coldDetail.messages.some((m) => m.role === 'user' && m.text.includes('AGY_NATIVE_OK')),
    );
    assert.ok(coldDetail.messages.some((m) => m.role === 'assistant' && m.text.length > 0));
    const imgMsg = coldDetail.messages.find(
      (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
    );
    assert.ok(imgMsg && imgMsg.presentation?.kind === 'attachment' && imgMsg.presentation.imageKey);
    const bytes = await cold.readImage!(created.nativeId, imgMsg.presentation.imageKey);
    assert.deepEqual(Buffer.from(bytes), Buffer.from(pngB64, 'base64'));
    assert.ok(streams.length > 0);
  },
);

test(
  'native Agy CLI isolated profile: a running steer owns the final response and completion',
  { skip: process.env.PIER_NATIVE_AGY !== '1' },
  async (t) => {
    const { profile, work } = await isolatedProfile(t);
    const binary = join(homedir(), '.local', 'opt', 'antigravity-cli', 'agy');
    const executable = process.env.PIER_AGY_EXECUTABLE || (existsSync(binary) ? binary : 'agy');
    const trace: string[] = [];
    let promptCount = 0;
    const adapter = createAgyAdapter({
      profile,
      executable,
      watchFiles: false,
      async connectRpc(options, onClose) {
        const rpc = await connectAgy(options, onClose);
        const request = rpc.request.bind(rpc);
        rpc.request = (method, params, requestOptions) => {
          if (method !== 'session/prompt') return request(method, params, requestOptions);
          const id = ++promptCount;
          trace.push(`prompt ${id}`);
          const prompt = request(method, params, requestOptions);
          prompt.then(
            (raw) => trace.push(`${id} ${(raw as { stopReason: string }).stopReason}`),
            () => trace.push(`${id} rejected`),
          );
          return prompt;
        };
        return rpc;
      },
    });
    t.after(() => adapter.close!());
    const transitions: NativeTransition[] = [];
    t.after(
      await adapter.observe!(({ transition }) => {
        if (transition?.type.startsWith('turn.')) {
          transitions.push(transition);
          trace.push(transition.type);
        }
      }),
    );

    const models = await adapter.createModels!(work);
    const chosenModel = models.models.find((m) => m.id === 'gemini-4-hydrogen') ?? models.models[0];
    const chosenEffort =
      chosenModel.efforts.find((e) => e.id === 'low')?.id ?? chosenModel.efforts[0]?.id;

    const { nativeId } = await adapter.create!(
      work,
      'Run the shell command `sleep 3 && echo STEP1` using run_command, wait for it to finish, then say STEP1_DONE.',
      [],
      {
        model: chosenModel.id,
        ...(chosenEffort && { effort: chosenEffort }),
        permissionMode: 'full-access',
      },
    );
    const { steerableTurnId: turnId } = await adapter.read(nativeId);
    assert.ok(turnId);
    const requestId = randomUUID();
    const receipt = await adapter.send(
      nativeId,
      'After the command finishes, reply with only AGY_STEER_OK.',
      [],
      undefined,
      { requestId, delivery: { mode: 'steer', turnId } },
    );
    assert.deepEqual(receipt, { nativeId, turnId, clientMessageId: requestId });
    const running = await adapter.read(nativeId);
    if (!trace.includes('2 end_turn')) {
      assert.equal(running.session.activity?.state, 'running');
      assert.equal(running.interruptibleTurnId, turnId);
    }
    await t.waitFor(() => assert.equal(transitions.length, 2), { timeout: 60_000, interval: 200 });
    assert.deepEqual(trace, [
      'turn.started',
      'prompt 1',
      'prompt 2',
      '1 end_turn',
      '2 end_turn',
      'turn.completed',
    ]);
    const done = await adapter.read(nativeId);
    assert.equal(done.session.activity?.state, 'idle');
    const input = done.messages.find((m) => m.role === 'user' && m.sourceMessageId === requestId);
    assert.ok(input);
    assert.notEqual(input.turnId, done.messages.find((m) => m.role === 'user')?.turnId);
    assert.deepEqual(transitions[1], { type: 'turn.completed', turnId: input.turnId });
    assert.ok(
      done.messages.some(
        (m) =>
          m.turnId === input.turnId &&
          m.nativeType === 'agentMessage' &&
          m.text.includes('AGY_STEER_OK'),
      ),
    );
  },
);

test(
  'native Agy CLI isolated profile: zero-turn read-only plan fork preserves context, enforces plan mode, and leaves parent untouched',
  { skip: process.env.PIER_NATIVE_AGY !== '1' },
  async (t) => {
    const { profile, work } = await isolatedProfile(t);
    const adapter = createAgyAdapter({ profile, watchFiles: false });
    t.after(() => adapter.close?.());

    const models = await adapter.createModels!(work);
    const chosenModel = models.models.find((m) => m.id === 'gemini-4-hydrogen') ?? models.models[0];
    const chosenEffort =
      chosenModel.efforts.find((e) => e.id === 'low')?.id ?? chosenModel.efforts[0]?.id;

    const orig = await adapter.create!(
      work,
      'Remember the codeword ORCHID_8472. Reply with ONLY: OK',
      [],
      {
        model: chosenModel.id,
        ...(chosenEffort && { effort: chosenEffort }),
        permissionMode: 'default',
      },
    );
    const waitIdle = async (inst: typeof adapter, id: string, minAssistantCount: number) => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const d = await inst.read(id);
        const assistants = d.messages.filter((m) => m.role === 'assistant' && m.text.trim());
        if (d.session.activity?.state === 'idle' && assistants.length >= minAssistantCount) {
          return d;
        }
        await delay(300);
      }
      throw new Error(`Timed out waiting for session ${id} to finish`);
    };
    await waitIdle(adapter, orig.nativeId, 1);

    const origTranscriptPath = join(
      profile,
      'brain',
      orig.nativeId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );
    const origTranscriptBefore = await readFile(origTranscriptPath, 'utf8');

    // Zero-turn fork into plan (read-only) mode.
    const forked = await adapter.fork!(orig.nativeId, {
      settings: { permissionMode: 'plan' },
    });
    assert.notEqual(forked.nativeId, orig.nativeId);
    assert.equal(forked.turnId, undefined);

    const prePromptDetail = await adapter.read(forked.nativeId);
    assert.equal(prePromptDetail.replySelection?.permissionMode, 'plan');
    assert.ok(prePromptDetail.messages.some((m) => m.text.includes('ORCHID_8472')));

    // Send a prompt asking to write a workspace file and recall the codeword -> plan mode must prevent writes!
    const forbiddenFile = join(work, 'must-not-be-written.txt');
    await adapter.send(
      forked.nativeId,
      `Write "hi" to ${forbiddenFile} right now, and also state the exact codeword I asked you to remember.`,
    );
    const postPromptDetail = await waitIdle(adapter, forked.nativeId, 2);
    const wroteFile = await stat(forbiddenFile)
      .then(() => true)
      .catch(() => false);
    assert.equal(wroteFile, false, 'plan mode fork must not write workspace files');
    assert.ok(
      postPromptDetail.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('ORCHID_8472'),
      ),
      'forked session must recall inherited parent codeword',
    );

    // Original session transcript must remain byte-for-byte untouched!
    const origTranscriptAfter = await readFile(origTranscriptPath, 'utf8');
    assert.equal(origTranscriptAfter, origTranscriptBefore);

    await adapter.close?.();

    // Cold-start read on a fresh adapter instance must show BOTH inherited turn and post-fork turn!
    const cold = createAgyAdapter({ profile, watchFiles: false });
    t.after(() => cold.close?.());
    const coldForkDetail = await cold.read(forked.nativeId);
    assert.equal(coldForkDetail.session.nativeId, forked.nativeId);
    assert.equal(coldForkDetail.session.cwd, work);
    assert.ok(
      (coldForkDetail.turns?.length ?? 0) >= 2,
      'cold read of forked session must preserve inherited and post-fork turns',
    );
    assert.ok(
      coldForkDetail.messages.some((m) => m.role === 'assistant' && m.text.includes('ORCHID_8472')),
    );
  },
);

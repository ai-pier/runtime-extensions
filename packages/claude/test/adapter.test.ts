import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
  rm,
  utimes,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { NativeChange, NativeStreamUpdate } from '@ai-pier/core';
import { visibleAnswer } from '@ai-pier/core/timeline';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';
import { openNativeContinuation } from '../src/native.ts';
import { encodeProjectDirName } from '../src/project-watch.ts';

test(
  'Claude receipts and file notifications identify the same persisted turn once',
  { timeout: 15_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'pier-claude-receipt-'));
    const project = join(profile, 'projects', 'project');
    await mkdir(project, { recursive: true });
    const nativeId = randomUUID();
    const file = join(project, nativeId + '.jsonl');
    const seed = {
      cwd: profile,
      sessionId: nativeId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      message: { role: 'user', content: 'seed' },
    };
    await writeFile(file, JSON.stringify(seed) + '\n');
    const executable = join(profile, 'fixture.mjs');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
const file = ${JSON.stringify(file)};
const session_id = ${JSON.stringify(nativeId)};
const emit = (row) => console.log(JSON.stringify({ session_id, ...row }));
emit({ type: 'system', subtype: 'init' });
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  const prior = JSON.parse(readFileSync(file, 'utf8').trim().split('\\n').at(-1));
  const prompt = input.message.content[0].text;
  const failed = prompt === 'fail';
  const row = (type, uuid, parentUuid, message) => JSON.stringify({
    cwd: process.cwd(), sessionId: session_id, timestamp: new Date().toISOString(),
    isSidechain: false, type, uuid, parentUuid, message,
    isApiErrorMessage: type === 'assistant' && failed,
  }) + '\\n';
  emit(input);
  appendFileSync(file, row('user', input.uuid, prior.uuid, input.message));
  if (prompt === 'limit') {
    emit({ type: 'result', subtype: 'error_max_turns', is_error: true });
    continue;
  }
  appendFileSync(file, row('assistant', randomUUID(), input.uuid, {
      role: 'assistant', model: failed ? '<synthetic>' : 'fixture', stop_reason: 'end_turn',
      content: [{ type: 'text', text: failed ? 'Request timed out' : 'final answer' }],
    }));
  emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: failed });
}
`,
      { mode: 0o700 },
    );
    const adapter = createClaudeCompatibleAdapter({
      agent: 'claude',
      profile,
      executable,
      env: process.env,
      permissionMode: 'manual',
      inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    });
    const events: NativeChange[] = [];
    const stream: NativeStreamUpdate[] = [];
    const external = randomUUID();
    let resolveFlush!: () => void;
    const flush = new Promise<void>((resolve) => {
      resolveFlush = resolve;
    });
    const close = await adapter.observe!((change) => {
      if (change.transition) events.push(change);
      if (change.transition?.turnId === external) resolveFlush();
    });
    t.after(async () => {
      close();
      await adapter.close!();
      await rm(profile, { recursive: true, force: true });
    });
    const ids = [randomUUID(), randomUUID()];
    for (const [index, requestId] of ids.entries()) {
      const failed = index === 1;
      const receipt = await adapter.send(nativeId, failed ? 'fail' : 'ok', [], undefined, {
        requestId,
        onStream: (update) => stream.push(update),
      });
      assert.deepEqual(receipt, {
        nativeId,
        turnId: requestId,
        ...(failed && { turnStatus: 'failed' }),
      });
      assert.deepEqual(events[index].transition, {
        type: failed ? 'turn.failed' : 'turn.completed',
        turnId: requestId,
      });
      const { detail } = await adapter.readObserved!(nativeId, {
        changedTurns: [requestId],
        rewritten: false,
      });
      const turn = detail.turns?.find((item) => item.id === requestId);
      assert.equal(turn?.status, failed ? 'failed' : 'completed');
      assert.ok(turn?.startedAt && turn.completedAt);
      const answer = visibleAnswer(
        detail.messages.filter((message) => message.turnId === requestId),
      );
      assert.equal(answer[0].text, failed ? '本轮回复超时' : 'final answer');
    }
    const limited = randomUUID();
    assert.deepEqual(await adapter.send(nativeId, 'limit', [], undefined, { requestId: limited }), {
      nativeId,
      turnId: limited,
      turnStatus: 'failed',
    });
    assert.equal((await adapter.read(nativeId)).turns?.at(-1)?.status, 'failed');
    await appendFile(
      file,
      JSON.stringify({ ...seed, uuid: external, parentUuid: limited }) +
        '\n' +
        JSON.stringify({
          ...seed,
          type: 'assistant',
          uuid: randomUUID(),
          parentUuid: external,
          message: { role: 'assistant', content: 'external', stop_reason: 'end_turn' },
        }) +
        '\n',
    );
    await flush;
    assert.deepEqual(
      events.map((event) => event.changedTurn),
      [...ids, limited, external],
    );
    assert.deepEqual(stream, [{ type: 'turnFailed', turnId: ids[1] }]);
  },
);

test('fresh adapter reads the native SDK branch and guards the exact session before posting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const oldProfile = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(() => {
    if (oldProfile === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldProfile;
  });
  const projects = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(projects, { recursive: true });
  const nativeId = randomUUID();
  const user = randomUUID();
  const assistant = randomUUID();
  const ts = '2026-01-01T00:00:00Z';
  const original = [
    { type: 'user', uuid: user, parentUuid: null, message: { role: 'user', content: '原生问题' } },
    {
      type: 'assistant',
      uuid: assistant,
      parentUuid: user,
      message: {
        id: 'msg_sample',
        role: 'assistant',
        model: 'fixture/previous-model',
        content: [
          { type: 'thinking', thinking: '可显示的思考摘要', signature: 'hidden fixture signature' },
          { type: 'redacted_thinking', data: 'hidden fixture trace' },
          { type: 'text', text: '原生回答' },
          { type: 'tool_use', id: 'call', name: 'Read', input: { file_path: 'abc' } },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: assistant,
      message: { role: 'assistant', model: '<synthetic>', content: [] },
    },
  ].map((row) =>
    JSON.stringify({ cwd: dir, sessionId: nativeId, timestamp: ts, isSidechain: false, ...row }),
  );
  await writeFile(join(projects, nativeId + '.jsonl'), original.join('\n') + '\n');
  const executable = join(dir, 'owned-fixture.mjs');
  const inventoryFile = join(dir, 'inventory');
  const writes = join(dir, 'calls');
  await writeFile(
    executable,
    [
      '#!/usr/bin/env node',
      "import { readFileSync, appendFileSync } from 'node:fs';",
      'if(process.argv[2]==="agents"){console.log(readFileSync(' +
        JSON.stringify(inventoryFile) +
        ',"utf8"));}',
      'else{const args=process.argv.slice(2);appendFileSync(' +
        JSON.stringify(writes) +
        ', JSON.stringify(args)+"\\n");',
      'console.log(JSON.stringify({type:"result",subtype:"success",session_id:args[args.indexOf("--resume")+1],uuid:"event-uuid",permission_denials:[{}]}));}',
    ].join('\n'),
    { mode: 0o700 },
  );
  await writeFile(inventoryFile, '[]');
  const adapter = () => createClaudeAdapter({ executable });
  const detail = await adapter().read(nativeId);
  assert.equal(detail.session.cwd, dir);
  assert.equal(detail.lastReplyModel, 'fixture/previous-model');
  assert.equal(detail.replySelection, undefined);
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['原生问题', '可显示的思考摘要', '', '原生回答', 'Read'],
  );
  assert.equal(detail.messages[2].presentation?.kind, 'reasoning');
  assert.equal(detail.messages[4].role, 'tool');
  assert.equal(detail.messages[4].at, ts);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.canFork, true);
  assert.deepEqual(
    (await adapter().list()).map((s) => s.nativeId),
    [nativeId],
  );
  assert.deepEqual(await adapter().lookup(nativeId), detail.session);
  assert.deepEqual(await adapter().send(nativeId, '续聊'), { nativeId });
  assert.ok(!JSON.stringify(detail).includes('hidden fixture'));
  const registration = { sessionId: nativeId, pid: 3, startedAt: 1_000 };
  await writeFile(inventoryFile, JSON.stringify([registration]));
  const open = await adapter().read(nativeId);
  assert.equal(open.access.mode, 'read-only');
  assert.equal(open.access.mode === 'read-only' && open.access.reasonCode, 'session_in_use');
  assert.equal(open.canFork, true);
  assert.equal(open.lastReplyModel, detail.lastReplyModel);
  assert.equal(open.session.activity?.state, 'unknown');
  const states = join(profile, 'sessions');
  await mkdir(states);
  const record = join(states, '3.json');
  await writeFile(
    record,
    JSON.stringify({ ...registration, status: 'busy', statusUpdatedAt: 2_000 }),
  );
  const live = { state: 'running', since: new Date(2_000).toISOString() };
  assert.deepEqual((await adapter().list())[0].activity, live);
  assert.deepEqual((await adapter().lookup(nativeId)).activity, live);
  assert.deepEqual((await adapter().read(nativeId)).session.activity, live);
  for (const [status, state] of [
    ['idle', 'idle'],
    ['shell', 'idle'],
    ['waiting', 'waiting-input'],
    ['new_native_state', 'unknown'],
  ]) {
    await writeFile(record, JSON.stringify({ ...registration, status }));
    assert.equal((await adapter().lookup(nativeId)).activity?.state, state);
  }
  await writeFile(record, JSON.stringify({ ...registration, startedAt: 2_000, status: 'busy' }));
  assert.equal((await adapter().lookup(nativeId)).activity?.state, 'unknown');
  await assert.rejects(adapter().send(nativeId, '不能发送'), { code: 'read_only' });
  await writeFile(inventoryFile, '{}');
  assert.equal((await adapter().lookup(nativeId)).activity?.state, 'unknown');
  const unverifiable = await adapter().read(nativeId);
  assert.equal(unverifiable.access.mode, 'read-only');
  assert.equal(unverifiable.canFork, false);
  await assert.rejects(adapter().read(randomUUID()), { code: 'session_not_found' });
  assert.equal((await readFile(writes, 'utf8')).trim().split('\n').length, 1);
});

test('Claude canFork gates on reachable cwd and recorded history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-fork-capability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const projects = join(profile, 'projects', 'fixture');
  await mkdir(projects, { recursive: true });
  const inventoryFile = join(dir, 'inventory.json');
  await writeFile(inventoryFile, '[]');
  const executable = join(dir, 'agents-fixture.mjs');
  await writeFile(
    executable,
    [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs';",
      'if (process.argv[2] === "agents") process.stdout.write(readFileSync(' +
        JSON.stringify(inventoryFile) +
        ', "utf8"));',
    ].join('\n'),
    { mode: 0o700 },
  );
  const writeTranscript = async (nativeId: string, cwd: string) => {
    const row = {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: nativeId,
      cwd,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'hi' },
    };
    await writeFile(join(projects, nativeId + '.jsonl'), JSON.stringify(row) + '\n');
  };
  const adapter = () => createClaudeAdapter({ profile, executable });

  const healthy = randomUUID();
  await writeTranscript(healthy, dir);
  const healthyDetail = await adapter().read(healthy);
  assert.equal(healthyDetail.access.mode, 'reply');
  assert.equal(healthyDetail.canFork, true);

  const missingCwd = randomUUID();
  await writeTranscript(missingCwd, join(dir, 'missing-project'));
  const missingDetail = await adapter().read(missingCwd);
  assert.equal(missingDetail.access.mode, 'read-only');
  assert.equal(missingDetail.canFork, false);
});

test('duplicate UUID copies are reported without mixing their SDK metadata, history or write route', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-copy-'));
  const profile = join(dir, 'profile');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const duplicate = randomUUID(),
    unique = randomUUID();
  const newerCwd = join(dir, 'newer'),
    earlierCwd = join(dir, 'earlier');
  async function transcript(
    cwd: string,
    id: string,
    prompt: string,
    bucket: string,
    mtime: number,
  ) {
    await mkdir(cwd, { recursive: true });
    const folder = join(profile, 'projects', bucket);
    await mkdir(folder, { recursive: true });
    const path = join(folder, id + '.jsonl');
    await writeFile(
      path,
      JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        cwd,
        sessionId: id,
        timestamp: new Date(mtime * 1000).toISOString(),
        isSidechain: false,
        message: { role: 'user', content: prompt },
      }) + '\n',
    );
    await utimes(path, mtime, mtime);
  }
  await transcript(earlierCwd, duplicate, 'First physical copy', 'a-old', 1700000000);
  await transcript(newerCwd, duplicate, 'Second physical copy', 'z-new', 1700000010);
  // The physical project key predates the current logical cwd, which is valid for native history reads.
  await transcript(newerCwd, unique, 'Only original transcript', 'old-project-key', 1700000020);

  await writeFile(join(profile, 'projects', 'a-old', unique + '.jsonl'), '');

  const calls = join(dir, 'writes');
  const fixture = join(dir, 'claude.mjs');
  await writeFile(
    fixture,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      'const args=process.argv.slice(2);',
      'if(args[0]==="agents")console.log("[]");',
      'else{const id=args[args.indexOf("--resume")+1];appendFileSync(' +
        JSON.stringify(calls) +
        ',id+"\\n");',
      'console.log(JSON.stringify({type:"result",subtype:"success",session_id:id}));}',
    ].join('\n'),
    { mode: 0o700 },
  );
  const fresh = () => createClaudeAdapter({ executable: fixture });
  const ambiguous = { code: 'source_identity_conflict' };
  await assert.rejects(fresh().list(), ambiguous);
  const issues: Error[] = [];
  const listed = await fresh().list((issue) => issues.push(issue));
  assert.deepEqual(
    listed.map((s) => s.nativeId),
    [unique],
  );
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /归属/);
  assert.ok(!issues[0].message.includes(duplicate) && !issues[0].message.includes(dir));
  await assert.rejects(fresh().lookup(duplicate), ambiguous);
  await assert.rejects(fresh().read(duplicate), ambiguous);
  await assert.rejects(fresh().readImage!(duplicate, 'unknown'), ambiguous);
  await assert.rejects(fresh().send(duplicate, 'must not be delivered'), ambiguous);
  await assert.rejects(readFile(calls), { code: 'ENOENT' });

  assert.equal((await fresh().lookup(unique)).cwd, newerCwd);
  const { session, messages, lastReplyModel } = await fresh().read(unique);
  assert.equal(lastReplyModel, undefined);
  assert.equal(session.cwd, newerCwd);
  assert.deepEqual(
    messages.map((message) => message.text),
    ['Only original transcript'],
  );
  assert.deepEqual(await fresh().send(unique, 'continue original'), { nativeId: unique });
  assert.equal(await readFile(calls, 'utf8'), unique + '\n');
});

test('Claude adapter remembers and reports replySelection.permissionMode on create, send, fork and non-manual default', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-perm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const projects = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(projects, { recursive: true });

  const existingId = randomUUID();
  const ts = '2026-01-01T00:00:00Z';
  await writeFile(
    join(projects, existingId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      cwd: dir,
      sessionId: existingId,
      timestamp: ts,
      isSidechain: false,
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );

  const executable = join(dir, 'claude-perm-fixture.mjs');
  await writeFile(
    executable,
    [
      '#!/usr/bin/env node',
      "import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { randomUUID } from 'node:crypto';",
      'const args = process.argv.slice(2);',
      'if (args[0] === "agents") { console.log("[]"); process.exit(0); }',
      'if (args[0] === "--help") {',
      '  console.log("--permission-mode <mode> (choices: \\"dontAsk\\", \\"acceptEdits\\", \\"plan\\", \\"bypassPermissions\\")");',
      '  process.exit(0);',
      '}',
      'const projectsDir = ' + JSON.stringify(projects) + ';',
      'const cwd = ' + JSON.stringify(dir) + ';',
      'const sessionIdx = args.indexOf("--session-id");',
      'const resumeIdx = args.indexOf("--resume");',
      'const isFork = args.includes("--fork-session");',
      'const targetId = isFork ? randomUUID() : sessionIdx >= 0 ? args[sessionIdx + 1] : args[resumeIdx + 1];',
      'const stdinRaw = readFileSync(0, "utf8").trim();',
      'let prompt = stdinRaw;',
      'if (stdinRaw.startsWith("{")) {',
      '  try {',
      '    const frame = JSON.parse(stdinRaw.split("\\n")[0]);',
      '    const content = frame?.message?.content;',
      '    if (typeof content === "string") prompt = content;',
      '    else if (Array.isArray(content)) prompt = content.map((c) => c.text || "").join("");',
      '  } catch {}',
      '}',
      'const row = JSON.stringify({ type: "user", uuid: randomUUID(), parentUuid: null, cwd, sessionId: targetId, timestamp: new Date().toISOString(), isSidechain: false, message: { role: "user", content: prompt } }) + "\\n";',
      'if (sessionIdx >= 0 || isFork) writeFileSync(join(projectsDir, targetId + ".jsonl"), row);',
      'else appendFileSync(join(projectsDir, targetId + ".jsonl"), row);',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: targetId }));',
      'console.log(JSON.stringify({ type: "result", subtype: "success", session_id: targetId }));',
    ].join('\n'),
    { mode: 0o700 },
  );

  // 1. Standard adapter (default manual): initially undefined, then remembers create/send/fork permissionMode
  const adapter = createClaudeAdapter({ profile, executable });
  assert.equal((await adapter.read(existingId)).replySelection, undefined);

  await adapter.send(existingId, 'turn with full access', [], {
    permissionMode: 'bypassPermissions',
  });
  assert.deepEqual((await adapter.read(existingId)).replySelection, {
    permissionMode: 'bypassPermissions',
  });

  const created = await adapter.create!(dir, 'created with acceptEdits', [], {
    permissionMode: 'acceptEdits',
  });
  assert.deepEqual((await adapter.read(created.nativeId)).replySelection, {
    permissionMode: 'acceptEdits',
  });

  const forked = await adapter.fork!(existingId, {
    text: 'forked in plan mode',
    settings: { permissionMode: 'plan' },
  });
  assert.deepEqual((await adapter.read(forked.nativeId)).replySelection, {
    permissionMode: 'plan',
  });

  // 2. Compatible adapter with non-manual default permissionMode reports it on read()
  const nonManual = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'acceptEdits',
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
  });
  assert.deepEqual((await nonManual.read(existingId)).replySelection, {
    permissionMode: 'acceptEdits',
  });
});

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
    if (action === 'send' || action === 'fail') {
      const prior = JSON.parse(readFileSync(jsonl, 'utf8').trim().split('\\n').at(-1));
      appendFileSync(jsonl, JSON.stringify({ type: 'user', uuid, parentUuid: prior.uuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, message }) + '\\n');
    }
    if (action === 'send') {
      const stream = event => emit({ type: 'stream_event', event });
      stream({ type: 'message_start', message: { id: 'm' } });
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply' } });
      emit({ type: 'assistant', uuid: 'a', message: { id: 'm', content: [{ type: 'text', text: 'reply' }] } });
    }
    if (action !== 'fail') {
      appendFileSync(jsonl, JSON.stringify({ type: 'assistant', uuid: randomUUID(), parentUuid: uuid, sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, message: { id: 'm', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'reply' }] } }) + '\\n');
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
    assert.ok(detail.access.mode === 'read-only');
    assert.equal(detail.access.reasonCode, 'session_in_use');
    assert.equal(detail.session.activity?.state, 'running');
    await assert.rejects(
      adapter.send(nativeId, 'overlap', [], undefined, { requestId: randomUUID() }),
      { code: 'send_in_progress' },
    );
    assert.deepEqual(updates, []);
    // The child cannot emit a result or any text until after ownership checks.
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
    if (action === 'send') {
      assert.ok(existsSync(settings));
      retainedSettings = settings;
      assert.deepEqual(updates, [
        { type: 'start', messageId: 'm:0' },
        { type: 'delta', messageId: 'm:0', text: 'reply' },
        { type: 'complete', messageId: 'm:0', sourceMessageId: 'a' },
      ]);
    } else if (action === 'fail') {
      assert.equal(settings, retainedSettings);
      assert.deepEqual(updates, [{ type: 'turnFailed', turnId: requestId }]);
    } else if (action === 'interrupt') {
      assert.deepEqual(updates, [{ type: 'interrupted' }]);
    }
    assert.equal((await adapter.read(nativeId)).access.mode, 'reply');
  }
}

test('Claude cold-start JSONL read preserves toolUseResult for TodoWrite newTodos and TaskCreate/TaskUpdate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-plan-jsonl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const projects = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(projects, { recursive: true });

  const sessionId = randomUUID();
  const u1 = randomUUID();
  const a1 = randomUUID();
  const r1 = randomUUID();
  const a2 = randomUUID();
  const r2 = randomUUID();
  const a3 = randomUUID();
  const r3 = randomUUID();
  const ts = (s: number) => `2026-12-16T05:00:0${s}Z`;

  const lines = [
    {
      type: 'user',
      uuid: u1,
      parentUuid: null,
      cwd: dir,
      sessionId,
      timestamp: ts(0),
      isSidechain: false,
      message: { role: 'user', content: 'Plan and track' },
    },
    {
      type: 'assistant',
      uuid: a1,
      parentUuid: u1,
      cwd: dir,
      sessionId,
      timestamp: ts(1),
      isSidechain: false,
      message: {
        id: 'msg_1',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'call_todo',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Draft', status: 'in_progress', activeForm: 'Drafting' }] },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: r1,
      parentUuid: a1,
      cwd: dir,
      sessionId,
      timestamp: ts(2),
      isSidechain: false,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_todo', content: 'Todos updated' }],
      },
      toolUseResult: {
        oldTodos: [],
        newTodos: [{ content: 'Draft (persisted)', status: 'completed', activeForm: 'Drafting' }],
      },
    },
    {
      type: 'assistant',
      uuid: a2,
      parentUuid: r1,
      cwd: dir,
      sessionId,
      timestamp: ts(3),
      isSidechain: false,
      message: {
        id: 'msg_2',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'call_create',
            name: 'TaskCreate',
            input: { subject: 'Verify build', description: 'Run verify' },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: r2,
      parentUuid: a2,
      cwd: dir,
      sessionId,
      timestamp: ts(4),
      isSidechain: false,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_create', content: 'Created' }],
      },
      toolUseResult: { task: { id: 'custom-7', subject: 'Verify build' } },
    },
    {
      type: 'assistant',
      uuid: a3,
      parentUuid: r2,
      cwd: dir,
      sessionId,
      timestamp: ts(5),
      isSidechain: false,
      message: {
        id: 'msg_3',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'call_update',
            name: 'TaskUpdate',
            input: { taskId: 'custom-7', status: 'completed' },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: r3,
      parentUuid: a3,
      cwd: dir,
      sessionId,
      timestamp: ts(6),
      isSidechain: false,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_update', content: 'Updated' }],
      },
      toolUseResult: { success: true, taskId: 'custom-7', updatedFields: ['status'] },
    },
  ];
  await writeFile(
    join(projects, sessionId + '.jsonl'),
    lines.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );

  const adapter = createClaudeAdapter({ profile });
  const detail = await adapter.read(sessionId);
  const plans = detail.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(plans.length, 3);
  assert.deepEqual(
    plans.map((p) => [p.text, p.presentation]),
    [
      ['', { kind: 'plan', steps: [{ text: 'Draft (persisted)', status: 'completed' }] }],
      ['', { kind: 'plan', steps: [{ text: 'Verify build', status: 'pending' }] }],
      ['', { kind: 'plan', steps: [{ text: 'Verify build', status: 'completed' }] }],
    ],
  );
});

test(
  'Claude create and fork hold intermediate end_turn until CLI error_during_execution settles',
  { timeout: 15_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'pier-claude-create-fork-fail-'));
    const project = join(profile, 'projects', encodeProjectDirName(await realpath(profile)));
    await mkdir(project, { recursive: true });
    const sourceId = randomUUID();
    const sourceFile = join(project, sourceId + '.jsonl');
    const sourceUserUuid = randomUUID();
    await writeFile(
      sourceFile,
      [
        {
          cwd: profile,
          sessionId: sourceId,
          timestamp: new Date().toISOString(),
          isSidechain: false,
          type: 'user',
          uuid: sourceUserUuid,
          parentUuid: null,
          message: { role: 'user', content: 'seed prompt' },
        },
        {
          cwd: profile,
          sessionId: sourceId,
          timestamp: new Date().toISOString(),
          isSidechain: false,
          type: 'assistant',
          uuid: randomUUID(),
          parentUuid: sourceUserUuid,
          message: {
            role: 'assistant',
            model: 'fixture',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'seed reply' }],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );

    const executable = join(profile, 'fixture.mjs');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
const project = ${JSON.stringify(project)};
appendFileSync(join(project, 'fixture-pids'), process.pid + '\\n');
const args = process.argv.slice(2);
const sidIdx = args.indexOf('--session-id');
const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : randomUUID();
const isFork = args.includes('--fork-session');
const emit = (row) => console.log(JSON.stringify({ session_id: sessionId, ...row }));
emit({ type: 'system', subtype: 'init' });
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  const prompt = input.message.content[0].text;
  const file = join(project, sessionId + '.jsonl');
  const userUuid = input.uuid || randomUUID();
  const rows = [];
  let parentUuid = null;
  if (prompt === 'with-prefix') {
    const prefixUuid = randomUUID();
    parentUuid = prefixUuid;
    rows.push({
      cwd: process.cwd(),
      sessionId,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      type: 'user',
      uuid: prefixUuid,
      parentUuid: null,
      message: {
        role: 'user',
        content: '<local-command-stdout>cleared</local-command-stdout>',
      },
    });
  }
  rows.push({
    cwd: process.cwd(),
    sessionId,
    timestamp: new Date().toISOString(),
    isSidechain: false,
    type: 'user',
    uuid: userUuid,
    parentUuid,
    message: input.message,
  });
  rows.push({
    cwd: process.cwd(),
    sessionId,
    timestamp: new Date().toISOString(),
    isSidechain: false,
    type: 'assistant',
    uuid: randomUUID(),
    parentUuid: userUuid,
    message: {
      role: 'assistant',
      model: 'fixture',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: isFork ? 'fork partial' : 'create partial' }],
    },
  });
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\\n') + '\\n');
  if (prompt === 'with-prefix') {
    emit({ type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false });
    break;
  }
  // Wait until the test verifies in-flight state and writes the release gate file.
  const gate = join(project, sessionId + '.release');
  const timer = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(timer);
    emit({
      type: 'result',
      uuid: randomUUID(),
      subtype: 'error_during_execution',
      is_error: true,
    });
    process.exit(1);
  }, 20);
  break;
}
`,
      { mode: 0o700 },
    );

    const adapter = createClaudeCompatibleAdapter({
      agent: 'claude',
      profile,
      executable,
      env: process.env,
      permissionMode: 'manual',
      inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    });
    const transitions: Array<{ nativeId: string; type: string; turnId?: string }> = [];
    const settled = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    const waitSettled = (id: string) => {
      let entry = settled.get(id);
      if (!entry) {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        entry = { promise, resolve };
        settled.set(id, entry);
      }
      return entry.promise;
    };
    const close = await adapter.observe!((change) => {
      if (change.transition) {
        transitions.push({
          nativeId: change.nativeId,
          type: change.transition.type,
          turnId: change.transition.turnId,
        });
        settled.get(change.nativeId)?.resolve();
      }
    });
    t.after(async () => {
      close();
      await adapter.close!();
      // Own only the isolated fake CLI children, including failures before a release gate is written.
      let pids: string;
      try {
        pids = await readFile(join(project, 'fixture-pids'), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        pids = '';
      }
      for (const value of pids.trim().split('\n').filter(Boolean)) {
        assert.match(value, /^[1-9][0-9]*$/);
        const pid = Number(value);
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await rm(profile, { recursive: true, force: true });
    });

    // 1. create() writes an intermediate end_turn before CLI exits with error_during_execution.
    const createReqId = randomUUID();
    const created = await adapter.create!(profile, 'create-fail', [], undefined, {
      requestId: createReqId,
    });
    assert.equal(created.turnId, createReqId);
    // Before CLI settles, read() must still project the in-flight turn as running (not completed).
    await new Promise((r) => setTimeout(r, 80));
    const midCreateDetail = await adapter.read(created.nativeId);
    assert.equal(midCreateDetail.session.activity?.state, 'running');
    assert.equal(midCreateDetail.turns?.find((turn) => turn.id === createReqId)?.status, 'running');
    assert.deepEqual(
      transitions.filter((ev) => ev.nativeId === created.nativeId),
      [],
    );
    await writeFile(join(project, created.nativeId + '.release'), 'go');
    await waitSettled(created.nativeId);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(
      transitions.filter((ev) => ev.nativeId === created.nativeId),
      [{ nativeId: created.nativeId, type: 'turn.failed', turnId: createReqId }],
    );
    const createdDetail = await adapter.read(created.nativeId);
    assert.equal(createdDetail.turns?.find((turn) => turn.id === createReqId)?.status, 'failed');

    // 2. fork() writes an intermediate end_turn before CLI exits with error_during_execution.
    const forkReqId = randomUUID();
    const forked = await adapter.fork!(sourceId, {
      text: 'fork-fail',
      requestId: forkReqId,
    });
    assert.equal(forked.turnId, forkReqId);
    await new Promise((r) => setTimeout(r, 80));
    const midForkDetail = await adapter.read(forked.nativeId);
    assert.equal(midForkDetail.session.activity?.state, 'running');
    assert.equal(midForkDetail.turns?.find((turn) => turn.id === forkReqId)?.status, 'running');
    assert.deepEqual(
      transitions.filter((ev) => ev.nativeId === forked.nativeId),
      [],
    );
    await writeFile(join(project, forked.nativeId + '.release'), 'go');
    await waitSettled(forked.nativeId);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(
      transitions.filter((ev) => ev.nativeId === forked.nativeId),
      [{ nativeId: forked.nativeId, type: 'turn.failed', turnId: forkReqId }],
    );
    const forkedDetail = await adapter.read(forked.nativeId);
    assert.equal(forkedDetail.turns?.find((turn) => turn.id === forkReqId)?.status, 'failed');

    // 3. create() without requestId ignores pre-prompt prefix:* ranges during input confirmation.
    const noReq = await adapter.create!(profile, 'with-prefix');
    assert.ok(noReq.turnId);
    assert.ok(!noReq.turnId.startsWith('prefix:'));
    const prefixDetail = await adapter.read(noReq.nativeId);
    assert.ok(prefixDetail.turns?.some((turn) => turn.id.startsWith('prefix:')));
  },
);

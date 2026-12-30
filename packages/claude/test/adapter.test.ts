import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, writeFile, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { type NativeChange, type NativeStreamUpdate } from '@ai-pier/core';
import { visibleAnswer } from '@ai-pier/core/timeline';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';
import { sessionForkable } from '../src/activity.ts';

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
        clientMessageId: requestId,
      });
      await t.waitFor(
        () =>
          assert.deepEqual(events[index]?.transition, {
            type: failed ? 'turn.failed' : 'turn.completed',
            turnId: requestId,
          }),
        { interval: 10 },
      );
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
      clientMessageId: limited,
    });
    await t.waitFor(
      () =>
        assert.deepEqual(events[2]?.transition, {
          type: 'turn.failed',
          turnId: limited,
        }),
      { interval: 10 },
    );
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
  assert.deepEqual(detail.replySelection, { model: 'fixture/previous-model' });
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
    if (status === 'waiting') {
      const waitingDetail = await adapter().read(nativeId);
      assert.equal(waitingDetail.access.mode, 'read-only');
      assert.equal(waitingDetail.canFork, true);
    }
  }
  await writeFile(record, JSON.stringify({ ...registration, startedAt: 2_000, status: 'busy' }));
  assert.equal((await adapter().lookup(nativeId)).activity?.state, 'unknown');
  await assert.rejects(adapter().send(nativeId, '不能发送'), { code: 'read_only' });
  await writeFile(inventoryFile, '{}');
  assert.equal((await adapter().lookup(nativeId)).activity?.state, 'unknown');
  const unverifiable = await adapter().read(nativeId);
  assert.equal(unverifiable.access.mode, 'read-only');
  assert.equal(unverifiable.canFork, true);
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

  // Non-session_in_use read-only state (e.g. checkWritable gate) and transient inventory failure still allow Fork
  const readOnlyGated = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => ({ reason: 'transient inventory failure' }),
    checkWritable: async () => '暂时不可直接续聊',
  });
  t.after(() => readOnlyGated.close?.());
  const gatedDetail = await readOnlyGated.read(healthy);
  assert.equal(gatedDetail.access.mode, 'read-only');
  assert.equal(gatedDetail.canFork, true);

  const checkWritableOnly = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    checkWritable: async () => '外部鉴权暂不可写',
  });
  t.after(() => checkWritableOnly.close?.());
  const checkWritableDetail = await checkWritableOnly.read(healthy);
  assert.equal(checkWritableDetail.access.mode, 'read-only');
  assert.equal(checkWritableDetail.canFork, true);

  // Empty history and missing transcript stay fail-closed
  assert.equal(
    await sessionForkable(
      { nativeId: randomUUID(), cwd: dir, title: '', updatedAt: new Date().toISOString() },
      false,
    ),
    false,
  );
  const emptyId = randomUUID();
  await writeFile(
    join(projects, emptyId + '.jsonl'),
    JSON.stringify({
      type: 'system',
      uuid: randomUUID(),
      sessionId: emptyId,
      cwd: dir,
      timestamp: new Date().toISOString(),
    }) + '\n',
  );
  await assert.rejects(adapter().read(emptyId), { code: 'session_not_found' });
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
      "import { createInterface } from 'node:readline';",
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
      'const isStreamInput = args.includes("--input-format");',
      'const targetId = isFork ? randomUUID() : sessionIdx >= 0 ? args[sessionIdx + 1] : args[resumeIdx + 1];',
      'let stdinRaw = "";',
      'if (isStreamInput) {',
      '  for await (const line of createInterface({ input: process.stdin })) {',
      '    if (line.trim()) { stdinRaw = line.trim(); break; }',
      '  }',
      '} else {',
      '  stdinRaw = readFileSync(0, "utf8").trim();',
      '}',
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
      'process.exit(0);',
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

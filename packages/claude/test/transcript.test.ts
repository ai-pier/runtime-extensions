import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';
import { encodeProjectDirName } from '../src/project-watch.ts';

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

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createAgyAdapter, createAgyAppAdapter, type AgyRpc } from '../packages/agy/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

import { models } from './agy-http-fixture.ts';
import './agy-stream-cases.ts';
import './agy-replay-cases.ts';

test('Agy CLI full HTTP daemon flow: runtime discovery, create, stream, approval, interrupt, pagination, and tool body', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-http-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  const state = join(dir, 'state');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const zeroForkSid = randomUUID();
  const promptForkSid = randomUUID();
  const observers = new Set<(frame: Record<string, unknown> | null) => void>();
  const emit = (frame: Record<string, unknown> | null) => {
    for (const fn of [...observers]) fn(frame);
  };
  const promptResolvers = new Map<string, (value: unknown) => void>();
  let forkCount = 0;
  let cancelled = false;
  const setModes: Array<{ sessionId: string; modeId: string }> = [];
  const decided: Array<{ id: string | number; result: unknown }> = [];

  const rpc: AgyRpc = {
    supportsFork: true,
    async request(method, params = {}) {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/fork') {
        forkCount += 1;
        const nextId = forkCount === 1 ? zeroForkSid : promptForkSid;
        return { sessionId: nextId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/set_mode') {
        setModes.push({
          sessionId: String(params.sessionId),
          modeId: String(params.modeId),
        });
        return {};
      }
      if (method === 'session/set_config_option') return {};
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: String(params.sessionId ?? sid) };
      }
      if (method === 'session/load') {
        const targetId = String(params.sessionId ?? sid);
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: targetId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Turn one' },
            },
          },
        });
        return { sessionId: targetId, modes: { currentModeId: 'plan', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        const targetId = String(params.sessionId ?? sid);
        return new Promise((r) => {
          promptResolvers.set(targetId, r);
        });
      }
      throw new Error('Unexpected ACP method: ' + method);
    },
    notify(method, params) {
      if (method === 'session/cancel' && params?.sessionId === sid) {
        cancelled = true;
        promptResolvers.get(sid)?.({ stopReason: 'cancelled' });
      }
    },
    respond(id, result) {
      decided.push({ id, result });
    },
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    mcp: journal.sessionMcp(profile, () => ({})),
    watchFiles: false,
    listModels: async () => models,
    checkWriters: async () => new Set(),
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  // 1. Runtime discovery & permission modes & models
  const runtimes = await client.runtimes();
  assert.deepEqual(runtimes, [
    {
      id: 'agy',
      label: 'Agy CLI',
      sourceBindingId: service.sourceAgents[0].prefix,
      canCreate: true,
      canListModels: true,
      supportsPierMcp: true,
      canFork: true,
    },
  ]);
  const modes = await client.permissionModes('agy');
  assert.ok(modes.some((m) => m.id === 'default' && m.isDefault));
  assert.ok(modes.some((m) => m.id === 'accept-edits'));
  assert.ok(modes.some((m) => m.id === 'full-access' && m.requiresConfirmation));
  const createModels = await client.createModels('agy', work);
  assert.equal(createModels.models[0].id, 'gemini-4-neon');

  // 2. Create session via HTTP API
  const createReqId = randomUUID();
  const receipt = await client.create('agy', work, 'Hello Agy', createReqId, {
    settings: { model: 'gemini-4-neon', effort: 'low', permissionMode: 'default' },
  });
  const publicId = receipt.sessionId!;
  assert.equal(receipt.nativeId, sid);
  assert.equal(receipt.clientMessageId, createReqId);
  assert.equal(receipt.turnId, undefined);

  // 3. Stream live assistant chunks & verify live endpoint
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'step-1',
        content: { type: 'text', text: 'Streaming hello' },
      },
    },
  });
  const live = await client.readLive(publicId);
  assert.equal(live.messages.length, 1);
  assert.equal(live.messages[0].text, 'Streaming hello');

  const steps = [{ title: 'Verify results', status: 'in_progress' }];
  for (const [name, rawInput] of [
    ['update_steps', { steps }],
    ['update_focus', { focus: 'Verifying build…' }],
  ] as const) {
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: name,
          name,
          status: 'in_progress',
          rawInput,
        },
      },
    });
  }
  const progress = await client.read(publicId, { recentTurns: 1 });
  assert.equal(progress.session.activity.focus?.text, 'Verifying build…');
  assert.equal(progress.latestPlan?.steps[0].text, 'Verify results');
  assert.equal(
    progress.messages.some((m) => m.role === 'tool'),
    false,
  );

  // 4. Permission approval via HTTP API
  emit({
    jsonrpc: '2.0',
    id: 'p-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: {
        toolCallId: 'c-1',
        name: 'run_command',
        kind: 'execute',
        title: 'ls -la',
        rawInput: { CommandLine: 'ls -la' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  const approvals = await client.approvals(publicId);
  assert.equal(approvals.length, 1);
  const waiting = await client.read(publicId);
  assert.equal(waiting.session.activity.state, 'waiting-approval');
  assert.equal(waiting.canFork, true);
  assert.ok(waiting.interruptibleTurnId);
  assert.equal(waiting.session.activity.focus, undefined);
  await client.decide(publicId, approvals[0].key, 'accept', randomUUID());
  assert.deepEqual(decided, [
    { id: 'p-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
  ]);

  // 5. Interrupt running turn via HTTP API
  const runningDetail = await client.read(publicId);
  assert.ok(runningDetail.interruptibleTurnId);
  await client.interrupt(publicId, runningDetail.interruptibleTurnId, randomUUID());
  assert.equal(cancelled, true);
  await delay(30);

  // 6. Seed 2 persisted turns on disk and verify bounded pagination & on-demand tool body via HTTP API
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, 'Agy Test', 'Hello Agy', 5, '2026-12-14 05:00:00+00:00', ?, 'CASCADE_RUN_STATUS_IDLE', '', 0, 0)`,
  ).run(sid, JSON.stringify(['file://' + work]));
  db.close();

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T05:00:00Z',
        content: '<USER_REQUEST>\nTurn one\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:00:01Z',
        model: 'gemini-4-neon-low',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'pwd' } },
          { name: 'update_steps', args: { steps } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-14T05:00:02Z',
        content: work,
      }),
      JSON.stringify({
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T05:01:00Z',
        content: '<USER_REQUEST>\nTurn two\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:01:01Z',
        model: 'gemini-4-neon-high',
        content: 'Second reply',
      }),
    ].join('\n') + '\n',
  );

  const bounded = await client.read(publicId, { recentTurns: 1, toolBodies: 'on-demand' });
  assert.equal(bounded.turns?.length, 1);
  assert.ok(bounded.history?.before);
  assert.equal(bounded.messages.at(-1)?.text, 'Second reply');

  const older = await client.readHistory(publicId, {
    turns: 1,
    before: bounded.history.before,
    toolBodies: 'on-demand',
  });
  assert.equal(bounded.session.activity.focus, undefined);
  assert.ok(!bounded.messages.some((m) => m.presentation?.kind === 'plan'));
  assert.deepEqual(bounded.latestPlan?.steps, progress.latestPlan?.steps);
  assert.deepEqual(older.latestPlan, bounded.latestPlan);
  assert.equal(
    older.messages.find((m) => m.presentation?.kind === 'plan')?.id,
    bounded.latestPlan?.messageId,
  );
  const view = await client.readConversation(publicId, { turns: 1 });
  assert.ok(view.changed && view.conversation.hasEarlier);
  assert.deepEqual(view.conversation.latestPlan, bounded.latestPlan);
  const toolMsg = older.messages.find((m) => m.presentation?.kind === 'tool');
  assert.ok(toolMsg && toolMsg.presentation?.kind === 'tool' && toolMsg.presentation.bodyRef);
  const body = await client.readToolBody(publicId, toolMsg.presentation.bodyRef);
  assert.equal(body.output, work);

  // 7. Native HTTP fork flow: canFork advertised, zero-turn plan fork, and prompt fork with live stream
  assert.equal(bounded.canFork, true);
  assert.equal(bounded.forkRequiresPrompt, undefined);

  const zeroFork = await client.fork(publicId, randomUUID(), {
    settings: { permissionMode: 'plan' },
  });
  assert.equal(zeroFork.nativeId, zeroForkSid);
  assert.equal(zeroFork.turnId, undefined);
  assert.ok(zeroFork.sessionId && zeroFork.sessionId !== publicId);
  assert.ok(setModes.some((m) => m.sessionId === zeroForkSid && m.modeId === 'plan'));
  const zeroForkDetail = await client.read(zeroFork.sessionId);
  assert.equal(zeroForkDetail.replySelection?.permissionMode, 'plan');
  assert.equal(zeroForkDetail.messages[0]?.text, 'Turn one');

  const promptForkReqId = randomUUID();
  const promptFork = await client.fork(publicId, promptForkReqId, {
    text: 'Read-only fork prompt',
    settings: { permissionMode: 'plan' },
  });
  assert.equal(promptFork.nativeId, promptForkSid);
  assert.equal(promptFork.clientMessageId, promptForkReqId);
  assert.equal(promptFork.turnId, undefined);
  assert.ok(promptFork.sessionId && promptFork.sessionId !== publicId);
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: promptForkSid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'step-9',
        content: { type: 'text', text: 'Forked stream reply' },
      },
    },
  });
  const forkLive = await client.readLive(promptFork.sessionId);
  assert.equal(forkLive.messages[0]?.text, 'Forked stream reply');
  promptResolvers.get(promptForkSid)?.({ stopReason: 'end_turn' });
  await delay(20);
});

test(
  'App transcript events update the Web dock and focus without a reload or a sidecar send',
  { timeout: 45000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-app-progress-'));
    const profile = join(root, 'antigravity');
    const sid = randomUUID();
    const logs = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));
    const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
    t.after(() => db.close());
    db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT,
    not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT)`);
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, 'Build', '', 7, ?, ?, 'CASCADE_RUN_STATUS_RUNNING', '', 0, 0, 'antigravity')`,
    ).run(sid, new Date().toISOString(), JSON.stringify(['file://' + root]));
    let step = 0;
    const input = () =>
      JSON.stringify({
        step_index: step++,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: '<USER_REQUEST>Continue</USER_REQUEST>',
      }) + '\n';
    const planner = (name: string, args: Record<string, unknown>) =>
      JSON.stringify({
        step_index: step++,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        tool_calls: [{ name, args }],
      }) + '\n';
    const file = join(logs, 'transcript_full.jsonl');
    const plan = (status: string) =>
      planner('update_steps', {
        steps: [
          { title: 'Prepare', status: 'done' },
          { title: 'Verify', status },
        ],
      });
    await writeFile(
      file,
      input() +
        plan('pending') +
        Array.from({ length: 6 }, input).join('') +
        planner('update_focus', { focus: 'Checking files' }),
    );
    const adapter = createAgyAppAdapter({
      profile,
      checkWriters: async () => new Set([sid]),
      watchFiles: true,
    });
    const service = new PierService([{ source: profile, adapter }], () => true);
    const journal = new SendJournal(join(root, 'state'));
    const server = buildServer({ journal, service, webRoot: resolve('apps/web/dist') });
    t.after(() => server.close());
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const publicId = service.sourceAgents[0].prefix + '.' + sid;
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    await page.goto(
      origin +
        '/#token=' +
        encodeURIComponent(journal.token) +
        '&session=' +
        encodeURIComponent(publicId),
    );
    const bar = page.locator('[data-running-bar]');
    const dock = page.getByTestId('plan-dock');
    await bar.getByText('Checking files').waitFor();
    await dock.getByText('Verify', { exact: true }).first().waitFor();
    await bar.locator('.flow-running-clock').waitFor();
    await appendFile(file, planner('update_focus', { focus: 'Verifying build' }));
    await bar.getByText('Verifying build').waitFor();
    // A DONE planner row finishes a tool call while the native run is still active.
    await appendFile(file, plan('done'));
    await dock.getByText('2/2', { exact: true }).waitFor();
    assert.ok(await bar.isVisible());
    await appendFile(file, plan('in_progress'));
    await dock.locator('.flow-plan-dock-lead .flow-plan-spinner').waitFor();
    await dock.getByRole('button').click();
    await dock.getByTestId('plan-dock-panel').getByText('Verify').waitFor();
    db.prepare(
      "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
    ).run(sid);
    await bar.waitFor({ state: 'detached' });
    assert.ok(await dock.isVisible());
    assert.equal(await dock.locator('.flow-plan-spinner').count(), 0);
    await appendFile(file, plan('done'));
    await dock.waitFor({ state: 'detached' });
  },
);

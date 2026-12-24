import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeChange, SessionMcpProvider } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import appExtension from '../src/app-extension.ts';
import { extractConversationId } from '../src/app-sidecar.ts';
import { createAgyAppAdapter, resolveAppModelSlug } from '../src/app.ts';
import { parseModelsFromCli } from '../src/protocol.ts';

import { seedAppDb } from './app-fixture.ts';
import './sidecar-cases.ts';

test('Agy App RuntimeExtension exports protocol v1 metadata and validates options', () => {
  assert.equal(appExtension.protocolVersion, 1);
  assert.equal(appExtension.id, 'agy-app');
  assert.equal(appExtension.label, 'Agy App');
  const mcp: SessionMcpProvider = {
    servers: () => ({}),
    remember: () => {},
    access: () => undefined,
  };
  const valid = appExtension.create({
    env: {},
    options: { sidecarId: 'custom-sidecar', executable: 'agy' },
    sessionMcp: () => mcp,
  });
  assert.equal(valid.adapter.agent, 'agy-app');
  assert.throws(
    () =>
      appExtension.create({
        env: {},
        options: { unknownFlag: '1' },
        sessionMcp: () => mcp,
      }),
    /Invalid runtime option/,
  );
});

test('extractConversationId parses official agentapi JSON, flat JSON, and plain UUID stdout', () => {
  const id = randomUUID();
  assert.equal(
    extractConversationId(
      JSON.stringify({ response: { newConversation: { prompt: 'hi', conversationId: id } } }),
    ),
    id,
  );
  assert.equal(extractConversationId(JSON.stringify({ conversation_id: id })), id);
  assert.equal(extractConversationId(`Created conversation ${id}\n`), id);
  assert.equal(extractConversationId('no id here'), undefined);
});

test('resolveAppModelSlug maps concrete models, efforts, aliases, and agentapi tiers', () => {
  const cli = parseModelsFromCli(
    [
      'gemini-4-neon-low    Gemini 4 Neon (Low)',
      'gemini-4-neon-high   Gemini 4 Neon (High)',
      'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)',
    ].join('\n'),
    'gemini-4-neon-high',
  );
  cli.models.push({
    id: 'pro',
    name: 'Pro (Tier)',
    efforts: [],
    acceptsImages: false,
  });
  assert.equal(
    resolveAppModelSlug(cli, { model: 'gemini-4-neon', effort: 'xhigh' }),
    'gemini-4-neon-xhigh',
  );
  assert.equal(resolveAppModelSlug(cli, { model: 'gemini-4-neon' }), 'gemini-4-neon-high');
  assert.equal(resolveAppModelSlug(cli, { effort: 'low' }), 'gemini-4-neon-low');
  assert.equal(resolveAppModelSlug(cli, { model: 'gemini-4-neon-xhigh' }), 'gemini-4-neon-xhigh');
  assert.equal(resolveAppModelSlug(cli, { model: 'pro' }), 'pro');
  assert.throws(() => resolveAppModelSlug(cli, { model: 'pro', effort: 'high' }), {
    code: 'reply_settings_invalid',
    status: 409,
  });
  assert.throws(() => resolveAppModelSlug(cli, { permissionMode: 'auto' }), {
    code: 'permission_mode_unavailable',
    status: 409,
  });
});

test('Agy App adapter filters by app_data_dir, reads bounded history/tools/images, enforces read-only when sidecar offline, and watches files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-test-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const activeId = randomUUID();
  const staleRunningId = randomUUID();
  const cliId = randomUUID();
  seedAppDb(profile, [
    {
      id: activeId,
      cwd: work,
      title: 'Live App Chat',
      updatedAt: '2026-12-14 06:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: 'antigravity',
    },
    {
      id: staleRunningId,
      cwd: work,
      title: 'Idle Unlocked Chat',
      updatedAt: '2026-12-14 05:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: 'antigravity',
    },
    {
      id: cliId,
      cwd: work,
      title: 'CLI Chat Must Be Excluded',
      updatedAt: '2026-12-14 07:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      appDataDir: 'antigravity-cli',
    },
  ]);

  const logsDir = join(profile, 'brain', activeId, '.system_generated', 'logs');
  const uploadDir = join(profile, 'brain', activeId, '.user_uploaded');
  await mkdir(logsDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const imgPath = join(uploadDir, 'app.png');
  await writeFile(imgPath, pngBytes);
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T06:00:00Z',
        content: `<USER_REQUEST>\nFirst turn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${imgPath}\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T06:00:01Z',
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo app' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-14T06:00:02Z',
        content: 'app',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T06:01:00Z',
        content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T06:01:02Z',
        model: 'gemini-4-neon-xhigh',
        content: 'App reply',
      }),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: true,
    // Only activeId holds an actual flock.
    checkWriters: async () => new Set([activeId]),
  });
  t.after(() => adapter.close?.());

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  assert.deepEqual(service.runtimeSources(), [
    {
      id: 'agy-app',
      label: 'Agy App',
      sourceBindingId: service.sourceAgents[0].prefix,
      canCreate: true,
      canListModels: true,
    },
  ]);
  await assert.rejects(() => service.createModels('agy-app', work), {
    code: 'create_unavailable',
    status: 409,
  });
  const offlineCreate = await service.prepareCreate('agy-app', work, randomUUID(), 'too early');
  await assert.rejects(() => offlineCreate.deliver(), {
    code: 'create_unavailable',
    status: 409,
  });

  const listed = await adapter.list();
  assert.equal(listed.length, 2);
  assert.equal(listed.find((s) => s.nativeId === activeId)?.activity?.state, 'running');
  assert.equal(listed.find((s) => s.nativeId === staleRunningId)?.activity?.state, 'idle');
  assert.equal(
    listed.find((s) => s.nativeId === cliId),
    undefined,
  );

  const publicId = service.sourceAgents[0].prefix + '.' + activeId;
  const bounded = await service.read(publicId, { recentTurns: 1, toolBodies: 'on-demand' });
  assert.equal(bounded.session.agent, 'agy-app');
  assert.equal(bounded.session.agentLabel, 'Agy App');
  assert.equal(bounded.access.mode, 'read-only');
  assert.equal(bounded.canConfigureReply, undefined);
  assert.equal(bounded.acceptsImages, false);
  assert.equal(bounded.turns?.length, 1);
  assert.ok(bounded.history?.before);

  const older = await service.readHistory(publicId, {
    turns: 1,
    before: bounded.history.before,
    toolBodies: 'on-demand',
  });
  const toolMsg = older.messages.find((m) => m.presentation?.kind === 'tool');
  assert.ok(toolMsg && toolMsg.presentation?.kind === 'tool' && toolMsg.presentation.bodyRef);
  const toolBody = await service.readToolBody(publicId, toolMsg.presentation.bodyRef);
  assert.equal(toolBody.output, 'app');

  const imgMsg = older.messages.find(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(imgMsg && imgMsg.presentation?.kind === 'attachment' && imgMsg.presentation.imageKey);
  const bytes = await service.readImage(publicId, imgMsg.presentation.imageKey);
  assert.deepEqual(Buffer.from(bytes), pngBytes);

  await assert.rejects(() => adapter.send(activeId, 'nope'), {
    code: 'session_read_only',
    status: 409,
  });
  await assert.rejects(() => service.replyModels(publicId), {
    code: 'session_read_only',
    status: 409,
  });

  // Live file watch observation
  const hints: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => hints.push(hint));
  t.after(stop);
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-14T06:02:00Z',
      content: 'Appended',
    }) + '\n',
    { flag: 'a' },
  );
  const deadline = Date.now() + 5000;
  while (!hints.some((h) => h.nativeId === activeId) && Date.now() < deadline) {
    await delay(50);
  }
  assert.ok(hints.some((h) => h.nativeId === activeId));
});

test('agy-app recognizes running sessions via live daemon PID without presence flock and emits summary DB watch transitions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-app-live-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const daemonDir = join(profile, 'daemon');
  await mkdir(daemonDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const runningId = randomUUID();
  const bgWaitId = randomUUID();
  const bgChildId = randomUUID();
  const idleId = randomUUID();
  seedAppDb(profile, [
    {
      id: runningId,
      cwd: work,
      title: 'Active Turn',
      updatedAt: '2026-12-15 13:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
    },
    {
      id: bgWaitId,
      cwd: work,
      title: 'Background Task',
      updatedAt: '2026-12-15 12:59:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 1,
    },
    {
      id: bgChildId,
      cwd: work,
      title: 'Background Researcher',
      updatedAt: '2026-12-15 12:59:30+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      parentId: bgWaitId,
      agentName: 'research',
    },
    {
      id: idleId,
      cwd: work,
      title: 'Done Chat',
      updatedAt: '2026-12-15 12:58:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  // Without any live daemon descriptor or presence lock, stale RUNNING rows stay idle (crash safety).
  await writeFile(join(daemonDir, 'ls_dead.json'), JSON.stringify({ pid: 999999999 }));
  const adapter = createAgyAppAdapter({ profile, watchFiles: true });
  t.after(() => adapter.close?.());

  const whenDead = await adapter.list();
  assert.equal(whenDead.find((s) => s.nativeId === runningId)?.activity?.state, 'idle');
  assert.equal(whenDead.find((s) => s.nativeId === bgWaitId)?.activity?.state, 'idle');

  // Once a live Antigravity App language_server PID exists (no presence/*.lock held!),
  // the main RUNNING row stays running, while an IDLE row with outstanding children
  // stays idle with a waiting line so the composer is not locked.
  await writeFile(join(daemonDir, 'ls_live.json'), JSON.stringify({ pid: process.pid }));
  const whenAlive = await adapter.list();
  assert.equal(whenAlive.find((s) => s.nativeId === runningId)?.activity?.state, 'running');
  const bgWait = whenAlive.find((s) => s.nativeId === bgWaitId);
  assert.equal(bgWait?.activity?.state, 'idle');
  assert.deepEqual(
    bgWait?.activity?.waiting?.map((item) => item.id),
    [bgChildId],
  );
  assert.equal(whenAlive.find((s) => s.nativeId === idleId)?.activity?.state, 'idle');

  // Observing summary DB status transitions emits targeted session events for only the changed ID.
  const changes: Array<{ nativeId: string; scope: string }> = [];
  const stop = await adapter.observe!((change) => {
    changes.push({ nativeId: change.nativeId, scope: change.scope });
  });
  t.after(() => stop());

  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.prepare(
    "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle = 1 WHERE conversation_id = ?",
  ).run(idleId);
  db.close();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !changes.some((c) => c.nativeId === idleId)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(
    changes.some((c) => c.nativeId === idleId && c.scope === 'session'),
    `Expected session change for ${idleId}, got: ${JSON.stringify(changes)}`,
  );
  assert.equal(
    changes.some((c) => c.nativeId === runningId),
    false,
  );
  const afterFlip = await adapter.list();
  assert.equal(afterFlip.find((s) => s.nativeId === idleId)?.activity?.state, 'running');
});

test('Agy App cold-start read normalizes update_steps from transcript_full.jsonl to plan and preserves failed calls as tool', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-plan-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sid = randomUUID();
  seedAppDb(profile, [
    {
      id: sid,
      cwd: work,
      title: 'App Steps Chat',
      updatedAt: '2026-12-16 06:00:00+00:00',
      appDataDir: 'antigravity',
    },
  ]);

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
        created_at: '2026-12-16T06:00:00Z',
        content: '<USER_REQUEST>\nTrack app steps\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T06:00:01Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Inspect app', status: 'done' },
                { title: 'Verify UI', status: 'in_progress' },
                { title: 'Skip cleanup', status: 'skipped' },
              ],
            },
          },
          {
            name: 'update_steps',
            args: { steps: [{ title: 'Rejected', status: 'pending' }] },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T06:00:02Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-16T06:00:03Z',
        content: 'Encountered error: denied',
      }),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read(sid, { toolBodies: 'on-demand' });
  const plan = detail.messages.find((m) => m.presentation?.kind === 'plan');
  assert.ok(plan);
  assert.equal(plan.role, 'assistant');
  assert.equal(plan.nativeType, 'plan');
  assert.equal(plan.text, '');
  assert.deepEqual(plan.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect app', status: 'completed' },
      { text: 'Verify UI', status: 'in_progress' },
      { text: 'Skip cleanup', status: 'skipped' },
    ],
  });
  const failed = detail.messages.find((m) => m.presentation?.kind === 'tool');
  assert.ok(failed && failed.presentation?.kind === 'tool');
  assert.equal(failed.presentation.status, 'failed');
});

test('App publishes planner changes before tool output and recovers the latest checklist outside the window on a cold read', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'app-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sid = randomUUID();
  const profile = join(root, 'antigravity');
  const logs = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const file = join(logs, 'transcript_full.jsonl');
  const row = (step_index: number, type: string, fields: Record<string, unknown>) =>
    JSON.stringify({
      step_index,
      type,
      source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
      status: 'DONE',
      created_at: `2026-12-16T06:00:${String(step_index).padStart(2, '0')}Z`,
      ...fields,
    }) + '\n';
  const user = (index: number) =>
    row(index, 'USER_INPUT', { content: '<USER_REQUEST>Continue</USER_REQUEST>' });
  seedAppDb(profile, [
    {
      id: sid,
      title: 'Build',
      cwd: root,
      updatedAt: '2026-12-16 06:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
    },
  ]);
  await writeFile(
    file,
    user(0) +
      row(1, 'PLANNER_RESPONSE', {
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Read', status: 'done' },
                { title: 'Build', status: 'in_progress' },
              ],
            },
          },
          { name: 'update_focus', args: { focus: 'Old phase' } },
        ],
      }) +
      row(2, 'GENERIC', { content: 'OK' }) +
      row(3, 'GENERIC', { content: 'OK' }) +
      user(4) +
      user(5) +
      user(6),
  );
  const options = { profile, checkWriters: async () => new Set([sid]) };
  const adapter = createAgyAppAdapter(options);
  t.after(() => adapter.close?.());
  const initial = await adapter.read(sid, { recentTurns: 1 });
  assert.ok(initial.history?.before);
  assert.equal(initial.latestPlan?.steps[1].text, 'Build');
  assert.equal(initial.session.activity?.focus, undefined);
  const hints: NativeChange[] = [];
  const stop = await adapter.observe!((change) => hints.push(change));
  t.after(stop);
  await writeFile(
    file,
    row(7, 'PLANNER_RESPONSE', {
      status: 'RUNNING',
      tool_calls: [
        { name: 'update_focus', args: { focus: 'Verifying local build…' } },
        { name: 'update_steps', args: { steps: [{ title: 'Verify', status: 'in_progress' }] } },
      ],
    }),
    { flag: 'a' },
  );
  const deadline = Date.now() + 3000;
  while (!hints.some((h) => h.nativeId === sid && h.scope === 'messages') && Date.now() < deadline)
    await delay(20);
  assert.ok(hints.some((h) => h.nativeId === sid && h.scope === 'messages'));
  const observed = await adapter.readObserved!(sid, { changedTurns: [], rewritten: false });
  assert.deepEqual(observed.detail.session.activity?.focus, {
    text: 'Verifying local build…',
    since: '2026-12-16T06:00:07.000Z',
  });
  assert.equal(observed.detail.latestPlan?.steps[0].text, 'Verify');
  assert.equal(
    observed.detail.messages.some((m) => m.role === 'tool'),
    false,
  );
  await writeFile(
    file,
    row(8, 'GENERIC', { content: 'OK' }) +
      row(9, 'GENERIC', { content: 'OK' }) +
      user(10) +
      user(11) +
      user(12),
    { flag: 'a' },
  );
  const cold = createAgyAppAdapter({
    ...options,
    watchFiles: false,
    checkWriters: async () => new Set<string>(),
  });
  t.after(() => cold.close?.());
  const detail = await cold.read(sid, { recentTurns: 2, toolBodies: 'on-demand' });
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.session.activity?.focus, undefined);
  assert.deepEqual(detail.latestPlan, observed.detail.latestPlan);
  assert.equal(
    detail.messages.some((m) => m.presentation?.kind === 'plan'),
    false,
  );
  assert.ok(detail.history?.before);
  const older = await cold.readHistory!(sid, { before: detail.history.before, turns: 1 });
  assert.deepEqual(older.latestPlan, detail.latestPlan);
});

test('agy-app reports no session permission tier from local state or Sidecar alone', async (t) => {
  // The Antigravity App conversation DB and transcript persist the last-used
  // model but never a per-session execution permission tier, and the official
  // Sidecar bridge create/send payload only carries text/model/title.
  // A global permissionPreset, if present in app config, is not session-scoped
  // and may be stale, so it must NOT be reported as replySelection.permissionMode
  // (cross-runtime inheritance could otherwise escalate). The tier is reported
  // only from a live runtime current_mode_update / deterministic bypass flag, which
  // the app Sidecar path does not observe; hence a cold app session stays undefined.
  const root = await mkdtemp(join(tmpdir(), 'agy-app-perm-evidence-'));
  const home = join(root, 'home');
  const profile = join(home, '.gemini', 'antigravity');
  const configDir = join(home, '.gemini', 'config');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // The only concrete permission key in the App profile is a GLOBAL preset
  // (config.json userSettings.permissionPreset), not a per-session tier. It is
  // session-scoped nowhere and its mapping is unstable, so it must never be
  // promoted to replySelection for a cold session.
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({ userSettings: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' } }),
  );

  const sid = randomUUID();
  seedAppDb(profile, [
    { id: sid, cwd: work, title: 'Cold App Chat', updatedAt: '2026-12-18 06:00:00+00:00' },
  ]);
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-18T06:00:00Z',
      model: 'gemini-4-neon-high',
    }) + '\n',
  );

  const adapter = createAgyAppAdapter({
    profile,
    env: { ...process.env, HOME: home },
    watchFiles: false,
    checkWriters: async () => new Set([sid]),
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read(sid);
  assert.equal(detail.replySelection?.permissionMode, undefined);
  // The App bridge exposes no per-session mode protocol: the adapter must not
  // invent a switcher, and the service boundary must report an empty list and
  // refuse writes honestly instead of faking a mode change.
  assert.equal(adapter.permissionModes, undefined);
  assert.equal(adapter.setPermissionMode, undefined);
  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  const publicId = service.sourceAgents[0].prefix + '.' + sid;
  assert.deepEqual(await service.sessionPermissionModes(publicId), []);
  await assert.rejects(service.setSessionPermissionMode(publicId, 'accept-edits'), {
    code: 'permission_mode_unavailable',
  });
});

test('agy-app lookup never revives DB-idle children or source/cross-session task text as waits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-ghost-waits-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const sid = randomUUID();
  const activeChild = randomUUID();
  const idleChild = randomUUID();
  const foreign = randomUUID();
  seedAppDb(profile, [
    {
      id: sid,
      cwd: work,
      title: 'Long Session',
      updatedAt: '2026-12-18 09:59:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 1,
    },
    {
      id: activeChild,
      cwd: work,
      title: 'Active Researcher',
      updatedAt: '2026-12-18 09:59:30+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      parentId: sid,
    },
    {
      id: idleChild,
      cwd: work,
      title: 'Two Day Old Ghost',
      updatedAt: '2026-12-16 09:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      parentId: sid,
    },
  ]);

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T09:59:10Z',
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: 'Code Reviewer' } },
          { name: 'invoke_subagent', args: { Role: 'Old Ghost Role' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-18T09:59:12Z',
        content: `Created the following subagent: {"conversationId":"${activeChild}"}`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T09:00:05Z',
        content: `Created the following subagent: {"conversationId":"${idleChild}"}`,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-18T09:59:20Z',
        content: `Tool is running as a background task with task id: ${sid}/task-1\nTask Description: verify build`,
      }),
      JSON.stringify({
        step_index: 5,
        type: 'VIEW_FILE',
        status: 'DONE',
        created_at: '2026-12-18T09:59:40Z',
        content: [
          '// Tool is running as a background task with task id: <brain>/task-<n>',
          `// log from another session: Tool is running as a background task with task id: ${foreign}/task-7`,
        ].join('\n'),
      }),
    ].join('\n') + '\n',
  );

  const adapter = createAgyAppAdapter({ profile, watchFiles: false });
  t.after(() => adapter.close?.());

  const lookup = await adapter.lookup(sid);
  const waiting = lookup.activity?.waiting ?? [];
  const ids = waiting.map((item) => item.id);
  assert.ok(ids.includes(activeChild));
  assert.ok(ids.includes(`${sid}/task-1`));
  assert.ok(!ids.includes(idleChild), 'DB-idle subagent must not be resurrected');
  assert.ok(!ids.includes(`${foreign}/task-7`), 'cross-session task must not leak');
  assert.ok(!ids.some((id) => id?.includes('<brain>')), 'source-comment id must not leak');
  assert.equal(waiting.find((item) => item.id === activeChild)?.label, 'Code Reviewer');
});

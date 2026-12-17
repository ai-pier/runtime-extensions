import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { NativeChange, SessionMcpProvider } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { selectExchanges } from '@ai-pier/core/timeline';
import { createAgyAppBridgeClient, defaultBridgeSocketPath } from '../src/app-bridge.ts';
import appExtension from '../src/app-extension.ts';
import { extractConversationId, startAgyAppSidecar } from '../src/app-sidecar.ts';
import { createAgyAppAdapter, resolveAppModelSlug } from '../src/app.ts';
import { parseModelsFromCli } from '../src/protocol.ts';
import {
  pierAttachmentHeader,
  extractUserInput,
  formatPromptWithImagePaths,
} from '../src/store.ts';

function seedAppDb(
  profile: string,
  rows: Array<{
    id: string;
    cwd: string;
    title: string;
    updatedAt: string;
    status?: string;
    notFullyIdle?: number;
    appDataDir?: string;
  }>,
) {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
  `);
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir)
     VALUES (?, ?, ?, 2, ?, ?, ?, '', ?, 0, ?)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.title,
      r.title,
      r.updatedAt,
      JSON.stringify(['file://' + r.cwd]),
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.notFullyIdle ?? 0,
      r.appDataDir ?? 'antigravity',
    );
  }
  db.close();
}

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
    { id: 'agy-app', label: 'Agy App', canCreate: false },
  ]);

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

test('Agy App Sidecar UDS bridge unlocks reply, model selection, metadata, and project-scoped create', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-sidecar-'));
  const profile = join(root, 'antigravity');
  const configDir = join(root, 'config');
  const realWork = join(root, 'real-work');
  const linkWork = join(root, 'link-work');
  const otherWork = join(root, 'other-work');
  await mkdir(profile, { recursive: true });
  await mkdir(join(configDir, 'projects'), { recursive: true });
  await mkdir(realWork, { recursive: true });
  await mkdir(otherWork, { recursive: true });
  await symlink(realWork, linkWork);
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectId = randomUUID();
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({
      sidecars: {
        'ai-pier': { enabled: true, projectId },
      },
    }),
  );
  await writeFile(
    join(configDir, 'projects', `${projectId}.json`),
    JSON.stringify({
      id: projectId,
      projectResources: { resources: [{ folderUri: `file://${linkWork}` }] },
    }),
  );

  const existingId = randomUUID();
  const createdId = randomUUID();
  seedAppDb(profile, [
    {
      id: existingId,
      cwd: realWork,
      title: 'App Chat With Sidecar',
      updatedAt: '2026-12-14 06:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      appDataDir: 'antigravity',
    },
  ]);

  const logsDir = join(profile, 'brain', existingId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T06:00:00Z',
        content: '<USER_REQUEST>\nHello app\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T06:00:02Z',
        model: 'gemini-4-neon-high',
        content: 'Hi back',
      }),
    ].join('\n') + '\n',
  );

  const calls: Array<readonly string[]> = [];
  const socketPath = defaultBridgeSocketPath(profile);
  const sidecar = await startAgyAppSidecar({
    socketPath,
    configDir,
    env: {},
    runner: {
      async run(args) {
        calls.push(args);
        if (args[0] === 'send-message') {
          return { stdout: JSON.stringify({ response: { sendMessage: {} } }), stderr: '' };
        }
        if (args[0] === 'new-conversation') {
          return {
            stdout: JSON.stringify({
              response: { newConversation: { prompt: args.at(-1), conversationId: createdId } },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'get-conversation-metadata') {
          return {
            stdout: JSON.stringify({ response: { conversationMetadata: { id: args[1] } } }),
            stderr: '',
          };
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
      },
    },
  });
  t.after(() => sidecar.close());

  // Verify 0600 permissions on the UDS socket.
  const sockStat = await stat(socketPath);
  assert.equal(sockStat.mode & 0o777, 0o600);

  // Verify metadata helper does NOT pass `--` (agentapi get-conversation-metadata reads argv directly).
  const directBridge = createAgyAppBridgeClient(socketPath);
  const meta = await directBridge.metadata!(existingId);
  assert.match(meta.stdout, new RegExp(existingId));
  assert.deepEqual(calls.at(-1), ['get-conversation-metadata', existingId]);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([existingId]),
    listModels: async () =>
      parseModelsFromCli(
        [
          'gemini-4-neon-low    Gemini 4 Neon (Low)',
          'gemini-4-neon-high   Gemini 4 Neon (High)',
          'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)',
        ].join('\n'),
      ),
  });
  t.after(() => adapter.close?.());

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  assert.deepEqual(service.runtimeSources(), [
    { id: 'agy-app', label: 'Agy App', canCreate: true },
  ]);

  // Existing session shows access: reply and acceptsImages: true even while Antigravity App holds presence lock.
  const publicId = service.sourceAgents[0].prefix + '.' + existingId;
  const detail = await service.read(publicId);
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.canConfigureReply, true);
  assert.equal(detail.acceptsImages, true);

  // Reply models include both concrete catalog models (acceptsImages=true) and official tiers.
  const models = await service.replyModels(publicId);
  assert.deepEqual(models.current, { model: 'gemini-4-neon', effort: 'high' });
  assert.ok(models.models.some((m) => m.id === 'gemini-4-neon' && m.acceptsImages === true));
  assert.ok(models.models.some((m) => m.id === 'pro' && m.acceptsImages === true));

  // Send a continuation message starting with `-` to prove `--` protects prompt text.
  const reqId = randomUUID();
  const preparedSend = await service.prepareSend(
    publicId,
    '-continue with xhigh',
    undefined,
    { model: 'gemini-4-neon', effort: 'xhigh' },
    reqId,
  );
  const sendReceipt = await preparedSend.deliver();
  assert.equal(sendReceipt.nativeId, existingId);
  assert.equal(sendReceipt.clientMessageId, reqId);
  assert.deepEqual(calls.at(-1), [
    'send-message',
    '--as-user',
    '--model=gemini-4-neon-xhigh',
    '--',
    existingId,
    '-continue with xhigh',
  ]);

  // Immediate read before disk flush projects the pending user turn with exact requestId.
  const afterSend = await service.read(publicId);
  assert.equal(afterSend.session.activity.state, 'running');
  assert.equal(afterSend.messages.at(-1)?.role, 'user');
  assert.equal(afterSend.messages.at(-1)?.sourceMessageId, reqId);

  // Once transcript flushes, pending overlay clears and sourceMessageId stays reconciled.
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T06:01:00Z',
        content: '<USER_REQUEST>\n-continue with xhigh\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T06:01:05Z',
        model: 'gemini-4-neon-xhigh',
        content: 'Done',
      }),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  const afterFlush = await service.read(publicId);
  assert.equal(afterFlush.turns?.length, 2);
  const flushedUser = afterFlush.messages.filter((m) => m.role === 'user').at(-1);
  assert.equal(flushedUser?.sourceMessageId, reqId);
  assert.equal(afterFlush.messages.at(-1)?.text, 'Done');

  // Create rejects mismatched workspace directory.
  const badCreate = await service.prepareCreate('agy-app', otherWork, randomUUID(), 'wrong dir');
  await assert.rejects(() => badCreate.deliver(), {
    code: 'invalid_directory',
    status: 409,
  });

  // Create accepts symlink-equivalent project workspace and makes new session immediately readable.
  const createReqId = randomUUID();
  const goodCreate = await service.prepareCreate(
    'agy-app',
    realWork,
    createReqId,
    '-start new chat',
    undefined,
    { model: 'pro' },
  );
  const createReceipt = await goodCreate.deliver();
  assert.equal(createReceipt.nativeId, createdId);
  assert.equal(createReceipt.clientMessageId, createReqId);
  assert.deepEqual(calls.at(-1), ['new-conversation', '--model=pro', '--', '-start new chat']);

  const newDetail = await service.read(createReceipt.sessionId);
  assert.equal(newDetail.session.nativeId, createdId);
  assert.equal(newDetail.messages.length, 1);
  assert.equal(newDetail.messages[0].sourceMessageId, createReqId);
  assert.equal(newDetail.messages[0].text, '-start new chat');

  // Stop sidecar -> adapter seamlessly degrades back to read-only.
  await sidecar.close();
  await delay(10);
  await assert.rejects(() => adapter.send(existingId, 'after stop'), {
    code: 'session_read_only',
    status: 409,
  });
  const degraded = await service.read(publicId);
  assert.equal(degraded.access.mode, 'read-only');
  assert.equal(degraded.canConfigureReply, undefined);
});

test('Agy App Sidecar sanitizes agentapi error output without leaking prompt arguments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-err-'));
  const socketPath = join(root, 'bridge.sock');
  t.after(() => rm(root, { recursive: true, force: true }));

  const sidecar = await startAgyAppSidecar({
    socketPath,
    runner: {
      async run() {
        const err = Object.assign(
          new Error('Command failed: agentapi send-message -- SECRET_PROMPT_TEXT'),
          {
            stdout: JSON.stringify({ response: {}, error: 'rpc error: trajectory not found' }),
            stderr: '',
          },
        );
        throw err;
      },
    },
  });
  t.after(() => sidecar.close());

  const bridge = createAgyAppBridgeClient(socketPath);
  await assert.rejects(
    () => bridge.send({ conversationId: randomUUID(), text: 'SECRET_PROMPT_TEXT' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /trajectory not found/);
      assert.doesNotMatch(error.message, /SECRET_PROMPT_TEXT/);
      return true;
    },
  );
});

test('Agy App Sidecar CLI starts cleanly when invoked via a symlinked directory path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-symlink-'));
  const socketPath = join(root, 'bridge.sock');
  const linkDir = join(root, 'linked-src');
  const srcDir = fileURLToPath(new URL('../src', import.meta.url));
  await symlink(srcDir, linkDir);
  t.after(() => rm(root, { recursive: true, force: true }));

  const child = spawn(process.execPath, [join(linkDir, 'app-sidecar.ts')], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      PIER_AGY_APP_BRIDGE_SOCKET: socketPath,
    },
    stdio: 'ignore',
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });

  const bridge = createAgyAppBridgeClient(socketPath);
  const deadline = Date.now() + 5_000;
  let health;
  while (Date.now() < deadline) {
    health = await bridge.health(true);
    if (health) break;
    await delay(50);
  }
  assert.ok(health?.ok);
  assert.equal(health?.canSend, true);

  child.kill('SIGTERM');
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
});

test('Agy App persists uploaded images for reply and create, strips attachment block in history, and cleans up on failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-app-images-'));
  const profile = join(root, 'antigravity');
  const configDir = join(root, 'config');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(join(configDir, 'projects'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectId = randomUUID();
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({ sidecars: { 'ai-pier': { enabled: true, projectId } } }),
  );
  await writeFile(
    join(configDir, 'projects', `${projectId}.json`),
    JSON.stringify({
      id: projectId,
      projectResources: { resources: [{ folderUri: `file://${work}` }] },
    }),
  );

  const existingId = randomUUID();
  const createdId = randomUUID();
  seedAppDb(profile, [
    {
      id: existingId,
      cwd: work,
      title: 'Image Chat',
      updatedAt: '2026-12-14 07:00:00+00:00',
      appDataDir: 'antigravity',
    },
  ]);

  const logsDir = join(profile, 'brain', existingId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(join(logsDir, 'transcript_full.jsonl'), '');

  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const pngBytes = Buffer.from(pngBase64, 'base64');

  let failNextSend = false;
  const calls: Array<readonly string[]> = [];
  const socketPath = defaultBridgeSocketPath(profile);
  const sidecar = await startAgyAppSidecar({
    socketPath,
    configDir,
    env: {},
    runner: {
      async run(args) {
        calls.push(args);
        if (args[0] === 'send-message') {
          if (failNextSend) {
            throw Object.assign(new Error('send failed'), {
              stdout: JSON.stringify({ response: {}, error: 'simulated failure' }),
              stderr: '',
            });
          }
          return { stdout: JSON.stringify({ response: { sendMessage: {} } }), stderr: '' };
        }
        if (args[0] === 'new-conversation') {
          return {
            stdout: JSON.stringify({
              response: { newConversation: { prompt: args.at(-1), conversationId: createdId } },
            }),
            stderr: '',
          };
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
      },
    },
  });
  t.after(() => sidecar.close());

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    listModels: async () => ({ controls: { model: true, effort: false }, models: [] }),
  });
  t.after(() => adapter.close?.());

  const service = new PierService([{ source: profile, adapter, label: 'Agy App' }], () => true);
  const publicId = service.sourceAgents[0].prefix + '.' + existingId;

  // 1. Reply with text + image -> saves into brain/<id>/.user_uploaded/ and renders cleanly before & after flush.
  const sendReqId = randomUUID();
  const prepSend = await service.prepareSend(
    publicId,
    'Please inspect this screenshot',
    [{ mediaType: 'image/png', data: pngBase64 }],
    undefined,
    sendReqId,
  );
  await prepSend.deliver();
  const sentPrompt = calls.at(-1)!.at(-1)!;
  assert.ok(sentPrompt.includes('Please inspect this screenshot'));
  assert.ok(sentPrompt.includes(pierAttachmentHeader));

  const parsedSent = extractUserInput(sentPrompt);
  assert.equal(parsedSent.text, 'Please inspect this screenshot');
  assert.equal(parsedSent.uploadedImages.length, 1);
  const savedReplyPath = parsedSent.uploadedImages[0];
  assert.ok(savedReplyPath.startsWith(join(profile, 'brain', existingId, '.user_uploaded')));
  assert.equal((await stat(savedReplyPath)).mode & 0o777, 0o600);

  // Readable immediately in pending overlay before disk flush, with text + image sharing sendReqId in one exchange.
  const pendingDetail = await service.read(publicId);
  assert.deepEqual(
    pendingDetail.messages.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', sendReqId],
      ['userImage', sendReqId],
    ],
  );
  assert.equal(selectExchanges(pendingDetail.messages).length, 1);
  assert.equal(selectExchanges(pendingDetail.messages)[0].prompt.length, 2);
  const pendingImg = pendingDetail.messages.find(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(
    pendingImg &&
      pendingImg.presentation?.kind === 'attachment' &&
      pendingImg.presentation.imageKey,
  );
  assert.deepEqual(
    Buffer.from(await service.readImage(publicId, pendingImg.presentation.imageKey)),
    pngBytes,
  );

  // Flush transcript_full.jsonl with the exact prompt agentapi received -> clean text + attachment card sharing sendReqId.
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-14T07:01:00Z',
      content: `<USER_REQUEST>\n${sentPrompt}\n</USER_REQUEST>`,
    }) + '\n',
  );
  const flushedDetail = await service.read(publicId);
  assert.equal(flushedDetail.messages[0].text, 'Please inspect this screenshot');
  assert.equal(flushedDetail.messages[0].sourceMessageId, sendReqId);
  const flushedImg = flushedDetail.messages[1];
  assert.equal(flushedImg?.sourceMessageId, sendReqId);
  assert.equal(selectExchanges(flushedDetail.messages).length, 1);
  assert.equal(selectExchanges(flushedDetail.messages)[0].prompt.length, 2);
  assert.ok(flushedImg?.presentation?.kind === 'attachment' && flushedImg.presentation.imageKey);
  assert.deepEqual(
    Buffer.from(await service.readImage(publicId, flushedImg.presentation.imageKey)),
    pngBytes,
  );

  // 2. Image-only reply (empty text, 2 images) sends non-empty prompt and renders all images under one exchange & reqId.
  const imgOnlyReqId = randomUUID();
  const prepImgOnly = await service.prepareSend(
    publicId,
    '',
    [
      { mediaType: 'image/png', data: pngBase64 },
      { mediaType: 'image/png', data: pngBase64 },
    ],
    undefined,
    imgOnlyReqId,
  );
  await prepImgOnly.deliver();
  const imgOnlyPrompt = calls.at(-1)!.at(-1)!;
  assert.ok(imgOnlyPrompt.startsWith(pierAttachmentHeader));
  assert.equal(extractUserInput(imgOnlyPrompt).text, '');
  const pendingImgOnly = await service.read(publicId);
  const lastTwoPending = pendingImgOnly.messages.slice(-2);
  assert.deepEqual(
    lastTwoPending.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userImage', imgOnlyReqId],
      ['userImage', imgOnlyReqId],
    ],
  );
  assert.equal(selectExchanges(pendingImgOnly.messages).length, 2);
  assert.equal(selectExchanges(pendingImgOnly.messages)[1].prompt.length, 2);

  // 3. Create with image saves into sidecar_data/.../data/uploads and serves image immediately in one exchange.
  const createReqId = randomUUID();
  const prepCreate = await service.prepareCreate(
    'agy-app',
    work,
    createReqId,
    'Check new chat image',
    [{ mediaType: 'image/png', data: pngBase64 }],
  );
  const createdReceipt = await prepCreate.deliver();
  const createPrompt = calls.at(-1)!.at(-1)!;
  const parsedCreate = extractUserInput(createPrompt);
  assert.equal(parsedCreate.text, 'Check new chat image');
  assert.equal(parsedCreate.uploadedImages.length, 1);
  assert.ok(parsedCreate.uploadedImages[0].includes('/sidecar_data/ai-pier/data/uploads/'));

  const createdDetail = await service.read(createdReceipt.sessionId);
  assert.deepEqual(
    createdDetail.messages.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', createReqId],
      ['userImage', createReqId],
    ],
  );
  assert.equal(selectExchanges(createdDetail.messages).length, 1);
  const createdImg = createdDetail.messages.find(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(
    createdImg &&
      createdImg.presentation?.kind === 'attachment' &&
      createdImg.presentation.imageKey,
  );
  assert.deepEqual(
    Buffer.from(
      await service.readImage(createdReceipt.sessionId, createdImg.presentation.imageKey),
    ),
    pngBytes,
  );

  // 4. Failed send cleans up newly uploaded image so no orphan files accumulate.
  const uploadDir = join(profile, 'brain', existingId, '.user_uploaded');
  const beforeCount = (await readdir(uploadDir)).length;
  failNextSend = true;
  const prepFail = await service.prepareSend(publicId, 'will fail', [
    { mediaType: 'image/png', data: pngBase64 },
  ]);
  await assert.rejects(() => prepFail.deliver(), { code: 'agy_app_send_failed', status: 502 });
  assert.equal((await readdir(uploadDir)).length, beforeCount);

  // 5. Helper round-trip check
  assert.equal(formatPromptWithImagePaths('hi', []), 'hi');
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
  // both RUNNING and not_fully_idle sessions immediately surface as running while IDLE stays idle.
  await writeFile(join(daemonDir, 'ls_live.json'), JSON.stringify({ pid: process.pid }));
  const whenAlive = await adapter.list();
  assert.equal(whenAlive.find((s) => s.nativeId === runningId)?.activity?.state, 'running');
  assert.equal(whenAlive.find((s) => s.nativeId === bgWaitId)?.activity?.state, 'running');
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

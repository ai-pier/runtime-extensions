import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PierService } from '@ai-pier/core/service';
import { selectExchanges } from '@ai-pier/core/timeline';
import {
  bridgeProtocolVersion,
  createAgyAppBridgeClient,
  createBridgeHealthTracker,
  defaultBridgeSocketPath,
} from '../src/app-bridge.ts';
import { canonicalPath, isWithinDirectory } from '../src/app-input.ts';
import { startAgyAppSidecar } from '../src/app-sidecar.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { parseModelsFromCli } from '../src/protocol.ts';
import {
  pierAttachmentHeader,
  extractUserInput,
  formatPromptWithImagePaths,
} from '../src/store.ts';

import { seedAppDb } from './app-fixture.ts';

test('Agy App Sidecar UDS bridge unlocks reply, model selection, metadata, and project-scoped create', async (t) => {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await realpath(await mkdtemp(join(base, 'a')));
  // Keep the native Unix socket fixture below the platform pathname limit.
  const profile = root;
  const configDir = join(root, 'config');
  const realWork = join(root, 'real-work');
  const subWork = join(realWork, 'subproject');
  const linkWork = join(root, 'link-work');
  const otherWork = join(root, 'other-work');
  const escapeLink = join(realWork, 'escape-link');
  await mkdir(profile, { recursive: true });
  await mkdir(join(configDir, 'projects'), { recursive: true });
  await mkdir(subWork, { recursive: true });
  await mkdir(otherWork, { recursive: true });
  await symlink(realWork, linkWork);
  await symlink(otherWork, escapeLink);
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
  const subCreatedId = randomUUID();
  let createCount = 0;
  seedAppDb(profile, [
    {
      id: existingId,
      cwd: realWork,
      title: 'App Chat With Sidecar',
      updatedAt: '2026-12-14 06:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      appDataDir: basename(profile),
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
  assert.equal(
    defaultBridgeSocketPath(profile),
    join(profile, 'sidecar_data', 'ai-pier', 'data', 'bridge.sock'),
  );
  // Keep this real UDS fixture within the platform path limit in deeply nested worktrees.
  const socketPath = join(root, 'b.sock');
  assert.ok(Buffer.byteLength(socketPath) < 108);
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
          const nextId = createCount++ === 0 ? createdId : subCreatedId;
          return {
            stdout: JSON.stringify({
              response: { newConversation: { prompt: args.at(-1), conversationId: nextId } },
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
    bridgeSocket: socketPath,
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
    {
      id: 'agy-app',
      label: 'Agy App',
      sourceBindingId: service.sourceAgents[0].prefix,
      canCreate: true,
      canListModels: true,
    },
  ]);

  // Existing session shows access: reply and acceptsImages: true even while Antigravity App holds presence lock.
  const publicId = service.sourceAgents[0].prefix + '.' + existingId;
  const detail = await service.read(publicId);
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.canConfigureReply, true);
  assert.equal(detail.acceptsImages, true);
  assert.equal(adapter.boundCwd, realWork);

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

  // Create rejects mismatched workspace directory and exposes structured { boundCwd } details.
  const badCreate = await service.prepareCreate('agy-app', otherWork, randomUUID(), 'wrong dir');
  await assert.rejects(
    () => badCreate.deliver(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const err = error as { code?: string; status?: number; details?: unknown };
      assert.equal(err.code, 'invalid_directory');
      assert.equal(err.status, 409);
      assert.deepEqual(err.details, { boundCwd: realWork });
      return true;
    },
  );

  // Create rejects symlinks escaping outside the bound project directory.
  const escapeCreate = await service.prepareCreate(
    'agy-app',
    escapeLink,
    randomUUID(),
    'symlink escape',
  );
  await assert.rejects(
    () => escapeCreate.deliver(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const err = error as { code?: string; status?: number; details?: unknown };
      assert.equal(err.code, 'invalid_directory');
      assert.equal(err.status, 409);
      assert.deepEqual(err.details, { boundCwd: realWork });
      return true;
    },
  );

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

  // Create accepts a valid subdirectory within the bound project workspace.
  const subReqId = randomUUID();
  const subCreate = await service.prepareCreate(
    'agy-app',
    subWork,
    subReqId,
    'start in subdirectory',
  );
  const subReceipt = await subCreate.deliver();
  assert.equal(subReceipt.nativeId, subCreatedId);
  assert.equal(subReceipt.clientMessageId, subReqId);
  const subDetail = await service.read(subReceipt.sessionId);
  assert.equal(subDetail.session.nativeId, subCreatedId);
  assert.equal(subDetail.session.cwd, subWork);
  assert.equal(subDetail.messages[0].text, 'start in subdirectory');

  // Stop sidecar -> adapter seamlessly degrades back to read-only and clears boundCwd.
  await sidecar.close();
  await delay(10);
  await assert.rejects(() => adapter.send(existingId, 'after stop'), {
    code: 'session_read_only',
    status: 409,
  });
  const degraded = await service.read(publicId);
  assert.equal(degraded.access.mode, 'read-only');
  assert.equal(degraded.canConfigureReply, undefined);
  assert.equal(adapter.boundCwd, undefined);
});

test('Agy App Sidecar sanitizes agentapi error output without leaking prompt arguments', async (t) => {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'ae-'));
  const socketPath = join(root, 'b.sock');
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
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(base, 'as-'));
  const socketPath = join(root, 'b.sock');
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
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await realpath(await mkdtemp(join(base, 'i')));
  // Keep the native Unix socket fixture below the platform pathname limit.
  const profile = root;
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
      appDataDir: basename(profile),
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
  assert.equal(
    defaultBridgeSocketPath(profile),
    join(profile, 'sidecar_data', 'ai-pier', 'data', 'bridge.sock'),
  );
  // Keep this real UDS fixture within the platform path limit in deeply nested worktrees.
  const socketPath = join(root, 'b.sock');
  assert.ok(Buffer.byteLength(socketPath) < 108);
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
    bridgeSocket: socketPath,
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

  // 3. Create with image saves beside the configured bridge and serves it in one exchange.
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
  assert.equal(dirname(parsedCreate.uploadedImages[0]), join(dirname(socketPath), 'uploads'));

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

test('Agy App exposes boundCwd via list/health, clears it when canCreate is false, and enforces subdir boundaries', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'b')));
  const profile = root;
  const realWork = join(root, 'real-work');
  const nestedSub = join(realWork, 'apps', 'demo');
  const siblingPrefixWork = join(root, 'real-work-sibling');
  const otherWork = join(root, 'other-work');
  const escapeLink = join(realWork, 'escape-link');
  const danglingAbsLink = join(realWork, 'dangling-abs');
  const danglingRelLink = join(realWork, 'dangling-rel');
  const loopLinkA = join(realWork, 'loop-a');
  const loopLinkB = join(realWork, 'loop-b');
  await mkdir(nestedSub, { recursive: true });
  await mkdir(siblingPrefixWork, { recursive: true });
  await mkdir(otherWork, { recursive: true });
  await symlink(otherWork, escapeLink);
  await symlink(join(root, 'outside-not-yet'), danglingAbsLink);
  await symlink('../other-work/not-yet', danglingRelLink);
  await symlink(loopLinkB, loopLinkA);
  await symlink(loopLinkA, loopLinkB);
  t.after(() => rm(root, { recursive: true, force: true }));

  let canCreate = true;
  const nextId = randomUUID();
  const bridge = {
    async health() {
      return {
        ok: true as const,
        protocolVersion: 1,
        canSend: true,
        canCreate,
        ...(canCreate && { projectId: randomUUID(), projectCwd: realWork }),
      };
    },
    async send(input: { conversationId: string }) {
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: nextId };
    },
  };

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // list() refreshes boundCwd without requiring a prior read() or create().
  await adapter.list();
  assert.equal(adapter.boundCwd, realWork);

  // Deeply nested subdirectory under realWork succeeds and stores canonical cwd.
  const created = await adapter.create!(join(realWork, 'apps', '.', 'demo'), 'hello nested');
  assert.equal(created.nativeId, nextId);
  const located = await adapter.locate!(nextId);
  assert.equal(located.cwd, nestedSub);

  // canonicalPath fails closed on symlink loops instead of swallowing ELOOP.
  await assert.rejects(() => canonicalPath(loopLinkA), { code: 'ELOOP' });

  // Sibling prefix, parent dir, symlink/.. traversal, dangling symlinks, and loops are all rejected.
  for (const invalidDir of [
    siblingPrefixWork,
    root,
    escapeLink,
    `${escapeLink}/..`,
    `${escapeLink}/../leaf`,
    join(escapeLink, 'not-created-yet'),
    danglingAbsLink,
    join(danglingAbsLink, 'child'),
    danglingRelLink,
    join(danglingRelLink, 'child'),
    loopLinkA,
  ]) {
    await assert.rejects(
      () => adapter.create!(invalidDir, 'should reject'),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const err = error as { code?: string; status?: number; details?: unknown };
        assert.equal(err.code, 'invalid_directory');
        assert.equal(err.status, 409);
        assert.deepEqual(err.details, { boundCwd: realWork });
        return true;
      },
    );
  }

  // When canCreate becomes false, boundCwd clears to undefined.
  canCreate = false;
  await adapter.list();
  assert.equal(adapter.boundCwd, undefined);

  // When allowCreate is explicitly false, boundCwd always stays undefined even if bridge has projectCwd.
  canCreate = true;
  const readOnlyAdapter = createAgyAppAdapter({
    profile,
    bridge,
    allowCreate: false,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => readOnlyAdapter.close?.());
  await readOnlyAdapter.list();
  assert.equal(readOnlyAdapter.boundCwd, undefined);
});

test('isWithinDirectory handles trailing slashes, Windows case-insensitivity, and cross-drive paths', () => {
  assert.equal(isWithinDirectory('/a/proj', '/a/proj/'), true);
  assert.equal(isWithinDirectory('/a/proj/', '/a/proj'), true);
  assert.equal(isWithinDirectory('/a/proj', '/a/proj/sub'), true);
  assert.equal(isWithinDirectory('/a/proj', '/a/proj-other'), false);
  assert.equal(isWithinDirectory('/a/proj', '/a'), false);

  assert.equal(isWithinDirectory('C:\\proj', 'c:\\proj', win32), true);
  assert.equal(isWithinDirectory('C:\\proj', 'c:\\proj\\', win32), true);
  assert.equal(isWithinDirectory('C:\\proj', 'c:\\proj\\sub', win32), true);
  assert.equal(isWithinDirectory('C:\\proj', 'D:\\proj', win32), false);
  assert.equal(isWithinDirectory('C:\\proj', 'C:\\proj-other', win32), false);
});

test('Agy App health probe prevents forced/cached race, ignores malformed projectCwd, clears on close, and suppresses startup rejections', async (t) => {
  const base = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
  const root = await realpath(await mkdtemp(join(base, 'c')));
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Real UDS client + tracker: concurrent cached probe(false) must not clobber forced probe(true).
  const socketPath = join(root, 'h.sock');
  let activeCwd: unknown = dirA;
  let delayMs = 0;
  const server = createServer((socket) => {
    socket.once('data', async () => {
      if (delayMs > 0) await delay(delayMs);
      const reply = {
        ok: true,
        protocolVersion: bridgeProtocolVersion,
        canSend: true,
        canCreate: true,
        projectId: 'p1',
        projectCwd: activeCwd,
      };
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
  t.after(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  );

  const client = createAgyAppBridgeClient(socketPath);
  const tracker = createBridgeHealthTracker(client, true, canonicalPath);
  await tracker.probe(false);
  assert.equal(tracker.boundCwd, dirA);

  // Within the 2.5s TTL, switch server to dirB with latency, then race probe(true) against probe(false).
  activeCwd = dirB;
  delayMs = 30;
  const [forced, cached] = await Promise.all([tracker.probe(true), tracker.probe(false)]);
  assert.equal(forced?.projectCwd, dirB);
  assert.equal(cached?.projectCwd, dirB);
  assert.equal(tracker.boundCwd, dirB);

  // Blank or non-string projectCwd normalizes to undefined rather than resolving process.cwd().
  delayMs = 0;
  activeCwd = '   ';
  const blankHealth = await tracker.probe(true);
  assert.equal(blankHealth?.projectCwd, undefined);
  assert.equal(tracker.boundCwd, undefined);

  activeCwd = 12345;
  const nonStringHealth = await tracker.probe(true);
  assert.equal(nonStringHealth?.projectCwd, undefined);
  assert.equal(tracker.boundCwd, undefined);

  // 2. adapter.close() immediately clears boundCwd and blocks in-flight slow probes from writing back.
  let releaseSlowProbe!: () => void;
  let probeCalls = 0;
  const slowBridge = {
    async health() {
      probeCalls++;
      if (probeCalls === 1) {
        return {
          ok: true as const,
          protocolVersion: 1,
          canSend: true,
          canCreate: true,
          projectId: 'p1',
          projectCwd: dirA,
        };
      }
      await new Promise<void>((r) => {
        releaseSlowProbe = r;
      });
      return {
        ok: true as const,
        protocolVersion: 1,
        canSend: true,
        canCreate: true,
        projectId: 'p1',
        projectCwd: dirB,
      };
    },
    async send(input: { conversationId: string }) {
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: randomUUID() };
    },
  };
  const closingAdapter = createAgyAppAdapter({
    profile: root,
    bridge: slowBridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  // Wait for initial warmup probe to populate boundCwd = dirA.
  await delay(10);
  assert.equal(closingAdapter.boundCwd, dirA);

  // Start a slow forced probe, then close before it resolves.
  const inflight = closingAdapter.createModels!(dirA).catch(() => undefined);
  await delay(10);
  await closingAdapter.close?.();
  assert.equal(closingAdapter.boundCwd, undefined);
  releaseSlowProbe();
  await inflight;
  await delay(10);
  assert.equal(closingAdapter.boundCwd, undefined);

  // 3. Startup warmup failure (async reject or sync throw) never triggers unhandledRejection.
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  const rejectAdapter = createAgyAppAdapter({
    profile: root,
    bridge: {
      async health() {
        throw new Error('async warmup boom');
      },
      async send(input) {
        return { conversationId: input.conversationId };
      },
      async create() {
        return { conversationId: randomUUID() };
      },
    },
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  const throwAdapter = createAgyAppAdapter({
    profile: root,
    bridge: {
      health() {
        throw new Error('sync warmup boom');
      },
      async send(input) {
        return { conversationId: input.conversationId };
      },
      async create() {
        return { conversationId: randomUUID() };
      },
    },
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(async () => {
    await rejectAdapter.close?.();
    await throwAdapter.close?.();
  });

  await delay(20);
  assert.equal(rejectAdapter.boundCwd, undefined);
  assert.equal(throwAdapter.boundCwd, undefined);
  assert.equal(rejections.length, 0);
});

test('Agy App self-heals without restart when bridge.sock appears after adapter startup', async (t) => {
  // Keep defaultBridgeSocketPath(profile) below the 108-byte AF_UNIX sun_path limit.
  const base = process.platform !== 'win32' && tmpdir().length > 40 ? '/tmp' : tmpdir();
  const root = await realpath(await mkdtemp(join(base, 'ag-')));
  const profile = join(root, 'p');
  const configDir = join(root, 'cfg');
  const work = join(root, 'w');
  await mkdir(profile, { recursive: true });
  await mkdir(join(configDir, 'projects'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const socketPath = defaultBridgeSocketPath(profile);
  assert.ok(Buffer.byteLength(socketPath) < 108, `socket path too long: ${socketPath}`);

  const projectId = randomUUID();
  const createdId = randomUUID();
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

  // Daemon/Broker starts BEFORE Antigravity App: default bridge.sock does not exist yet.
  const adapter = createAgyAppAdapter({
    profile,
    env: {},
    watchFiles: false,
    checkWriters: async () => new Set(),
    listModels: async () =>
      parseModelsFromCli(['gemini-4-neon-high   Gemini 4 Neon (High)'].join('\n')),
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

  // Initial list() and create attempts before App starts fail cleanly with recoverable 409.
  assert.deepEqual(await adapter.list(), []);
  assert.equal(adapter.boundCwd, undefined);
  await assert.rejects(() => service.createModels('agy-app', work), {
    code: 'create_unavailable',
    status: 409,
  });
  const earlyCreate = await service.prepareCreate('agy-app', work, randomUUID(), 'before app');
  await assert.rejects(() => earlyCreate.deliver(), {
    code: 'create_unavailable',
    status: 409,
  });

  // Antigravity App starts later and creates the default bridge.sock without restarting the adapter.
  await mkdir(dirname(socketPath), { recursive: true });
  const sidecar = await startAgyAppSidecar({
    socketPath,
    configDir,
    env: {},
    runner: {
      async run(args) {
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

  // Even immediately (< 2.5s negative cache window), list() bypasses the ENOENT cache once
  // bridge.sock exists on disk and exposes boundCwd.
  await adapter.list();
  assert.equal(adapter.boundCwd, work);
  assert.equal(service.runtimeSources()[0]?.boundCwd, work);

  // createModels() and create() now succeed without restarting the adapter/broker.
  const models = await service.createModels('agy-app', work);
  assert.ok(models.models.some((m) => m.id === 'gemini-4-neon'));
  const reqId = randomUUID();
  const readyCreate = await service.prepareCreate(
    'agy-app',
    work,
    reqId,
    'after late app start',
    undefined,
    { model: 'gemini-4-neon', effort: 'high' },
  );
  const receipt = await readyCreate.deliver();
  assert.equal(receipt.nativeId, createdId);
  assert.equal(receipt.clientMessageId, reqId);
});

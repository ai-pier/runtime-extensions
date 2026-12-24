import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '@ai-pier/core/service';
import { createForkCapability } from '../src/fork-capability.ts';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';

test('Agy CLI exposes canFork during waiting-approval, waiting-input, and writer-locked states while staying fail-closed on missing cwd or legacy CLI', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fork-escape-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const activeId = randomUUID();
  const lockedId = randomUUID();
  const missingCwdId = randomUUID();
  const forkedId = randomUUID();

  seedSummaryDb(profile, [
    { id: activeId, cwd: work, title: 'Active Wait Chat', updatedAt: '2026-12-22 08:00:00+00:00' },
    { id: lockedId, cwd: work, title: 'Locked Chat', updatedAt: '2026-12-22 08:00:00+00:00' },
    {
      id: missingCwdId,
      cwd: join(dir, 'gone'),
      title: 'Missing Dir Chat',
      updatedAt: '2026-12-22 08:00:00+00:00',
    },
  ]);

  for (const sid of [activeId, lockedId, missingCwdId]) {
    const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T08:00:00Z',
        content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
      }) + '\n',
    );
  }

  let resolvePrompt!: (value: unknown) => void;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/resume') {
      return { sessionId: activeId, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      return new Promise((resolve) => {
        resolvePrompt = resolve;
      });
    }
    if (method === 'session/fork') {
      return { sessionId: forkedId, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async (_p, ids) => new Set(ids.filter((id) => id === lockedId)),
  });
  t.after(async () => {
    resolvePrompt?.({ stopReason: 'end_turn' });
    await adapter.close?.();
  });

  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const publicId = (id: string) => service.sourceAgents[0].prefix + '.' + id;

  // 1. Writer-locked session: read-only access, yet canFork is true via PierService too
  const lockedDetail = await service.read(publicId(lockedId));
  assert.equal(lockedDetail.access.mode, 'read-only');
  assert.equal(lockedDetail.canFork, true);

  // 2. Missing cwd: fail-closed canFork = false
  const missingDetail = await service.read(publicId(missingCwdId));
  assert.equal(missingDetail.access.mode, 'read-only');
  assert.equal(missingDetail.canFork, false);

  // 3. Waiting on approval: read-only access, yet canFork = true and interruptibleTurnId present
  await adapter.send(activeId, 'run risky step');
  emit({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: activeId,
      toolCall: {
        toolCallId: 'tool-1',
        name: 'run_command',
        kind: 'execute',
        title: 'rm -rf tmp',
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  const waitingApproval = await service.read(publicId(activeId));
  assert.equal(waitingApproval.session.activity.state, 'waiting-approval');
  assert.equal(waitingApproval.access.mode, 'read-only');
  assert.equal(waitingApproval.canFork, true);
  assert.ok(waitingApproval.interruptibleTurnId);

  // Clear approval and enter waiting-input via elicitation/create form
  await adapter.decideApproval!(activeId, waitingApproval.approvals![0].key, 'decline');
  emit({
    jsonrpc: '2.0',
    id: 'q-1',
    method: 'elicitation/create',
    params: {
      sessionId: activeId,
      mode: 'form',
      message: 'Proceed?',
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: { type: 'string', title: 'Proceed?', enum: ['Yes', 'No'] },
        },
        required: ['confirm'],
      },
    },
  });
  const waitingInput = await service.read(publicId(activeId));
  assert.equal(waitingInput.session.activity.state, 'waiting-input');
  assert.equal(waitingInput.access.mode, 'read-only');
  assert.equal(waitingInput.canFork, true);
  assert.ok(waitingInput.interruptibleTurnId);

  // 4. Cold-start legacy Agy CLI without calling send() first: fail-closed canFork = false
  const legacyRpc: AgyRpc = {
    supportsFork: false,
    async request(method) {
      throw new Error('Should not invoke ' + method + ' during cold-start read');
    },
  };
  const legacyFixedAdapter = createAgyAdapter({
    profile,
    rpc: legacyRpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => legacyFixedAdapter.close?.());
  const coldLegacyFixed = await legacyFixedAdapter.read(activeId);
  assert.equal(coldLegacyFixed.canFork, false);

  // Cold-start via connectRpc probing a legacy CLI (never calling send() first) caches supportsFork=false
  let legacyProbeConnects = 0;
  const legacyConnectAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async () => {
      legacyProbeConnects += 1;
      return legacyRpc;
    },
  });
  t.after(() => legacyConnectAdapter.close?.());
  assert.equal((await legacyConnectAdapter.read(activeId)).canFork, false);
  assert.equal((await legacyConnectAdapter.read(activeId)).canFork, false);
  assert.equal(legacyProbeConnects, 1);

  // Cold-start with supportsFork: undefined (legacy CLI omitting sessionCapabilities) fails closed on BOTH read and fork
  const undefinedForkRpc: AgyRpc = {
    async request(method) {
      throw new Error('Should not invoke ' + method + ' when supportsFork is undefined');
    },
  };
  const undefinedFixedAdapter = createAgyAdapter({
    profile,
    rpc: undefinedForkRpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => undefinedFixedAdapter.close?.());
  assert.equal((await undefinedFixedAdapter.read(activeId)).canFork, false);
  await assert.rejects(undefinedFixedAdapter.fork!(activeId, {}), {
    code: 'fork_unavailable',
    status: 409,
  });

  let undefinedProbeConnects = 0;
  const undefinedConnectAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async () => {
      undefinedProbeConnects += 1;
      return undefinedForkRpc;
    },
  });
  t.after(() => undefinedConnectAdapter.close?.());
  assert.equal((await undefinedConnectAdapter.read(activeId)).canFork, false);
  assert.equal((await undefinedConnectAdapter.read(activeId)).canFork, false);
  assert.equal(undefinedProbeConnects, 1);
  await assert.rejects(undefinedConnectAdapter.fork!(activeId, {}), {
    code: 'fork_unavailable',
    status: 409,
  });

  // Cold-start with missing CLI binary fails closed without spawning
  const missingCliAdapter = createAgyAdapter({
    profile,
    executable: join(dir, 'absent-agy'),
    env: { PATH: '' },
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => missingCliAdapter.close?.());
  assert.equal((await missingCliAdapter.read(activeId)).canFork, false);
});

test(
  'Agy CLI fails closed on unwritable workspace for writable Fork while still permitting read-only plan Fork',
  { skip: process.getuid?.() === 0 || process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-ro-cwd-'));
    const work = join(dir, 'work');
    const profile = join(dir, 'profile');
    await mkdir(work, { recursive: true });
    await mkdir(profile, { recursive: true });
    t.after(async () => {
      await chmod(work, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });

    const sid = randomUUID();
    const forkedId = randomUUID();
    seedSummaryDb(profile, [
      { id: sid, cwd: work, title: 'Read-only Dir', updatedAt: '2026-12-22 08:00:00+00:00' },
    ]);
    const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-22T08:00:00Z',
        content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
      }) + '\n',
    );
    await chmod(work, 0o555);

    const { rpc } = mockRpc((method) => {
      if (method === 'session/fork') {
        return { sessionId: forkedId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/set_mode' || method === 'session/close') return {};
      throw new Error('Unexpected RPC: ' + method);
    });
    const adapter = createAgyAdapter({
      profile,
      rpc,
      watchFiles: false,
      listModels: async () => sampleModels,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());

    const detail = await adapter.read(sid);
    assert.equal(detail.canFork, false);
    await assert.rejects(adapter.fork!(sid, {}), { code: 'invalid_directory', status: 409 });
    const planFork = await adapter.fork!(sid, { settings: { permissionMode: 'plan' } });
    assert.equal(planFork.nativeId, forkedId);
  },
);

test('agy forkCapability self-heals after negative TTL expiry, RPC disconnect, binary upgrade, or late CLI install', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fork-cap-heal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Negative TTL expiry and disconnect both invalidate cached false without restart.
  let now = 1_000;
  let probeCalls = 0;
  let currentSupported = false;
  let rpcClosed = false;
  const ttlCap = createForkCapability({
    options: { connectRpc: async () => ({ supportsFork: false, request: async () => ({}) }) },
    executable: 'agy',
    env: {},
    isClosed: () => false,
    negativeTtlMs: 5_000,
    now: () => now,
    runReadOnlyRpc: async (_skip, op) => {
      probeCalls += 1;
      const rpc: AgyRpc = {
        supportsFork: currentSupported,
        get closed() {
          return rpcClosed;
        },
        request: async () => ({}),
      };
      return op(rpc);
    },
  });

  assert.equal(await ttlCap.supportsFork(), false);
  assert.equal(probeCalls, 1);
  // Within short negative TTL and same live RPC: reuses cached false without spamming RPC.
  now += 2_000;
  assert.equal(await ttlCap.supportsFork(), false);
  assert.equal(probeCalls, 1);

  // Once the underlying RPC disconnects, negative cache invalidates immediately even within TTL.
  rpcClosed = true;
  currentSupported = false;
  assert.equal(await ttlCap.supportsFork(), false);
  assert.equal(probeCalls, 2);

  // When TTL expires and the CLI now supports fork, capability flips to true without restart.
  rpcClosed = false;
  currentSupported = true;
  now += 5_000;
  assert.equal(await ttlCap.supportsFork(), true);
  assert.equal(probeCalls, 3);

  // 2. Real executable fingerprint change (in-place CLI upgrade / late install) invalidates immediately.
  const binPath = join(dir, 'fake-agy');
  let diskProbeCalls = 0;
  let upgraded = false;
  const diskCap = createForkCapability({
    options: {},
    executable: binPath,
    env: { PATH: '' },
    isClosed: () => false,
    negativeTtlMs: 60_000,
    now: () => now,
    runReadOnlyRpc: async (_skip, op) => {
      diskProbeCalls += 1;
      return op({ supportsFork: upgraded, request: async () => ({}) });
    },
  });

  // Missing binary returns false without invoking RPC and never poisons cache.
  assert.equal(await diskCap.supportsFork(), false);
  assert.equal(diskProbeCalls, 0);

  // Install legacy binary -> probes once and caches false for this (mtime, size).
  await writeFile(binPath, '#!/bin/sh\necho v1\n', { mode: 0o755 });
  assert.equal(await diskCap.supportsFork(), false);
  assert.equal(diskProbeCalls, 1);
  assert.equal(await diskCap.supportsFork(), false);
  assert.equal(diskProbeCalls, 1);

  // In-place CLI upgrade changes size + mtime -> immediately invalidates cache and discovers fork=true!
  upgraded = true;
  await writeFile(binPath, '#!/bin/sh\necho v2-with-fork-capability\n', { mode: 0o755 });
  const future = new Date(Date.now() + 5_000);
  await utimes(binPath, future, future);
  assert.equal(await diskCap.supportsFork(), true);
  assert.equal(diskProbeCalls, 2);
});

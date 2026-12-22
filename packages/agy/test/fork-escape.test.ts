import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '@ai-pier/core/service';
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

  // 4. Legacy Agy CLI without fork support: fail-closed canFork = false
  const legacyRpc: AgyRpc = {
    supportsFork: false,
    async request(method) {
      if (method === 'session/resume') {
        return { sessionId: activeId, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/prompt') {
        return new Promise(() => {});
      }
      return {};
    },
  };
  const legacyAdapter = createAgyAdapter({
    profile,
    rpc: legacyRpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => legacyAdapter.close?.());
  await legacyAdapter.send(activeId, 'legacy turn');
  const legacyDetail = await legacyAdapter.read(activeId);
  assert.equal(legacyDetail.canFork, false);
});

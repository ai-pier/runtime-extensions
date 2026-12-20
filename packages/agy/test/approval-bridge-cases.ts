import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';
import { sampleModels } from './cli-fixture.ts';

const triOptions = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
] as const;

function permissionFrame(id: string, sid: string) {
  return {
    jsonrpc: '2.0' as const,
    id,
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: { toolCallId: 'tc-bridge-1', name: 'run_command', kind: 'execute' },
      options: triOptions.map((option) => ({ ...option })),
    },
  };
}

async function setupAdapter() {
  const dir = await mkdtemp(join(tmpdir(), 'agy-approval-bridge-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const mock = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/load') return { sessionId: sid };
    if (method === 'session/prompt') {
      return new Promise((resolve) => {
        resolvePrompt = resolve;
      });
    }
    if (method === 'session/set_mode' || method === 'session/close') return {};
    throw new Error('Unexpected Agy RPC method: ' + method);
  });
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async () => mock.rpc,
  });
  await adapter.create!(work, 'Run the approval bridge task', [], {});
  return { dir, sid, mock, adapter, resolvePrompt };
}

async function teardown(ctx: Awaited<ReturnType<typeof setupAdapter>>): Promise<void> {
  ctx.resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
  await ctx.adapter.close?.();
  await rm(ctx.dir, { recursive: true, force: true });
}

test('Agy tri-state permission frame projects one card and round-trips accept, always, and decline', async (t) => {
  const ctx = await setupAdapter();
  t.after(() => teardown(ctx));

  ctx.mock.emit(permissionFrame('perm-once', ctx.sid));
  await delay(10);

  const waiting = await ctx.adapter.read(ctx.sid);
  assert.equal(waiting.approvals?.length, 1);
  const card = waiting.approvals![0];
  assert.deepEqual(card.choices, ['accept', 'always', 'decline']);
  assert.equal(waiting.canReview, true);
  assert.ok(waiting.session.activity, 'permission frame must expose session activity');
  assert.equal(waiting.session.activity.state, 'waiting-approval');
  assert.equal(waiting.access.mode, 'read-only');

  assert.ok(ctx.adapter.decideApproval, 'adapter must implement decideApproval');
  await ctx.adapter.decideApproval(ctx.sid, card.key, 'accept');
  assert.deepEqual(ctx.mock.responses.at(-1), {
    id: 'perm-once',
    result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
  });

  const afterAccept = await ctx.adapter.read(ctx.sid);
  assert.equal(afterAccept.approvals?.length ?? 0, 0);
  assert.ok(afterAccept.session.activity, 'accepted approval must still expose activity');
  assert.notEqual(afterAccept.session.activity.state, 'waiting-approval');

  ctx.mock.emit(permissionFrame('perm-always', ctx.sid));
  await delay(10);
  const alwaysCard = (await ctx.adapter.read(ctx.sid)).approvals![0];
  await ctx.adapter.decideApproval(ctx.sid, alwaysCard.key, 'always');
  assert.deepEqual(ctx.mock.responses.at(-1), {
    id: 'perm-always',
    result: { outcome: { outcome: 'selected', optionId: 'allow_always' } },
  });

  ctx.mock.emit(permissionFrame('perm-decline', ctx.sid));
  await delay(10);
  const declineCard = (await ctx.adapter.read(ctx.sid)).approvals![0];
  await ctx.adapter.decideApproval(ctx.sid, declineCard.key, 'decline');
  assert.deepEqual(ctx.mock.responses.at(-1), {
    id: 'perm-decline',
    result: { outcome: { outcome: 'selected', optionId: 'reject_once' } },
  });
});

test('disconnecting the owning transport converges the stuck approval to a stale hint', async (t) => {
  const ctx = await setupAdapter();
  t.after(() => teardown(ctx));

  ctx.mock.emit(permissionFrame('perm-lost', ctx.sid));
  await delay(10);
  const card = (await ctx.adapter.read(ctx.sid)).approvals![0];
  assert.ok(card.key);

  ctx.mock.emit(null);
  await delay(30);

  const converged = await ctx.adapter.read(ctx.sid);
  assert.equal(converged.approvals?.length ?? 0, 0);
  assert.equal(typeof converged.staleApproval?.at, 'string');
  assert.ok(converged.session.activity, 'converged approval must expose activity');
  assert.notEqual(converged.session.activity.state, 'waiting-approval');

  assert.ok(ctx.adapter.decideApproval, 'adapter must implement decideApproval');
  await assert.rejects(
    ctx.adapter.decideApproval(ctx.sid, card.key, 'accept'),
    (error: unknown) => (error as { code?: string }).code === 'approval_stale',
  );
  assert.equal(ctx.mock.responses.length, 0);
});

test('a dead owner RPC still holding a request is pruned on read and refused by decide', async (t) => {
  const ctx = await setupAdapter();
  t.after(() => teardown(ctx));

  ctx.mock.emit(permissionFrame('perm-dead-owner', ctx.sid));
  await delay(10);
  const card = (await ctx.adapter.read(ctx.sid)).approvals![0];

  Object.assign(ctx.mock.rpc, { closed: true });

  assert.ok(ctx.adapter.decideApproval, 'adapter must implement decideApproval');
  await assert.rejects(
    ctx.adapter.decideApproval(ctx.sid, card.key, 'always'),
    (error: unknown) => (error as { code?: string }).code === 'approval_stale',
  );
  assert.equal(ctx.mock.responses.length, 0);

  const detail = await ctx.adapter.read(ctx.sid);
  assert.equal(detail.approvals?.length ?? 0, 0);
  assert.equal(typeof detail.staleApproval?.at, 'string');
});

test('live setPermissionMode applies session/set_mode and rejects transport-level full-access honestly', async (t) => {
  const ctx = await setupAdapter();
  t.after(() => teardown(ctx));

  const result = await ctx.adapter.setPermissionMode!(ctx.sid, 'accept-edits');
  assert.deepEqual(result, { permissionMode: 'accept-edits' });
  assert.ok(
    ctx.mock.calls.some(
      (call) =>
        call.method === 'session/set_mode' &&
        call.params.sessionId === ctx.sid &&
        call.params.modeId === 'accept-edits',
    ),
  );

  const detail = await ctx.adapter.read(ctx.sid);
  assert.equal(detail.replySelection?.permissionMode, 'accept-edits');

  await assert.rejects(
    ctx.adapter.setPermissionMode!(ctx.sid, 'full-access'),
    (error: unknown) => (error as { code?: string }).code === 'permission_mode_unavailable',
  );
  assert.ok(
    !ctx.mock.calls.some(
      (call) => call.method === 'session/set_mode' && call.params.modeId === 'full-access',
    ),
  );

  await assert.rejects(
    ctx.adapter.setPermissionMode!(ctx.sid, 'not-a-mode'),
    (error: unknown) => (error as { code?: string }).code === 'permission_mode_unavailable',
  );
});

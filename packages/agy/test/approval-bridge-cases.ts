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

test('live setPermissionMode applies session/set_mode, hot-switches to full-access to clear approvals, and downgrades cleanly', async (t) => {
  const ctx = await setupAdapter();
  t.after(() => teardown(ctx));

  // 1. Standard mode hot-switch dispatches session/set_mode immediately.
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
  assert.equal((await ctx.adapter.read(ctx.sid)).replySelection?.permissionMode, 'accept-edits');

  // 2. While waiting for multiple approvals, hot-switching to full-access auto-approves all live approvals
  //    via allow_always/allow_once, clears pendingApprovals/staleApproval, and auto-approves subsequent prompts.
  ctx.mock.emit(permissionFrame('perm-hot-1', ctx.sid));
  ctx.mock.emit({
    jsonrpc: '2.0',
    id: 'perm-hot-2',
    method: 'session/request_permission',
    params: {
      sessionId: ctx.sid,
      toolCall: { toolCallId: 'tc-bridge-2', name: 'write_file', kind: 'edit' },
      options: [
        { optionId: 'allow_once_only', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    },
  });
  await delay(10);
  assert.equal((await ctx.adapter.read(ctx.sid)).approvals?.length, 2);

  const escalated = await ctx.adapter.setPermissionMode!(ctx.sid, 'full-access');
  assert.deepEqual(escalated, { permissionMode: 'full-access' });
  assert.deepEqual(ctx.mock.responses, [
    { id: 'perm-hot-1', result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } },
    {
      id: 'perm-hot-2',
      result: { outcome: { outcome: 'selected', optionId: 'allow_once_only' } },
    },
  ]);
  assert.equal(
    ctx.mock.calls.some(
      (call) => call.method === 'session/set_mode' && call.params.modeId === 'full-access',
    ),
    false,
  );
  const afterFull = await ctx.adapter.read(ctx.sid);
  assert.equal(afterFull.replySelection?.permissionMode, 'full-access');
  assert.equal(afterFull.approvals?.length ?? 0, 0);
  assert.equal(afterFull.staleApproval, undefined);
  assert.equal(afterFull.session.activity?.state, 'running');

  // Subsequent permission requests during the same turn auto-approve without blocking.
  ctx.mock.emit(permissionFrame('perm-hot-3', ctx.sid));
  await delay(10);
  assert.deepEqual(ctx.mock.responses.at(-1), {
    id: 'perm-hot-3',
    result: { outcome: { outcome: 'selected', optionId: 'allow_always' } },
  });
  assert.equal((await ctx.adapter.inspectApprovals!(ctx.sid)).length, 0);

  // 3. Downgrading back to default on the standard connection sends session/set_mode and restores manual approvals.
  const downgraded = await ctx.adapter.setPermissionMode!(ctx.sid, 'default');
  assert.deepEqual(downgraded, { permissionMode: 'default' });
  assert.ok(
    ctx.mock.calls.some(
      (call) =>
        call.method === 'session/set_mode' &&
        call.params.sessionId === ctx.sid &&
        call.params.modeId === 'default',
    ),
  );
  ctx.mock.emit(permissionFrame('perm-manual-again', ctx.sid));
  await delay(10);
  const manual = await ctx.adapter.read(ctx.sid);
  assert.equal(manual.approvals?.length, 1);
  assert.equal(manual.replySelection?.permissionMode, 'default');

  await assert.rejects(
    ctx.adapter.setPermissionMode!(ctx.sid, 'not-a-mode'),
    (error: unknown) => (error as { code?: string }).code === 'permission_mode_unavailable',
  );
});

test('hot-upgraded full-access migrates to bypass transport on next turn and bypass downgrade unloads properly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-hotswitch-transport-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolveStandard!: (v: unknown) => void;
  let resolveBypass!: (v: unknown) => void;
  const connectFlags: boolean[] = [];

  const standard = mockRpc((method) => {
    if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveStandard = r;
      });
    }
    throw new Error('Unexpected standard RPC method: ' + method);
  });
  const bypass = mockRpc((method) => {
    if (method === 'session/new' || method === 'session/resume') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveBypass = r;
      });
    }
    throw new Error('Unexpected bypass RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      return opts.skipPermissions ? bypass.rpc : standard.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Start on standard transport, hot-upgrade to full-access mid-turn, finish turn 1.
  await adapter.create!(work, 'Turn 1 standard', [], { permissionMode: 'default' });
  assert.deepEqual(connectFlags, [false]);
  standard.emit(permissionFrame('p1', sid));
  await delay(10);
  await adapter.setPermissionMode!(sid, 'full-access');
  assert.equal(standard.responses.length, 1);
  resolveStandard({ stopReason: 'end_turn' });
  await delay(20);

  // 2. Turn 2 without repeating permissionMode MUST unload standard and migrate to bypass transport!
  await adapter.send(sid, 'Turn 2 migrated to bypass');
  assert.deepEqual(connectFlags, [false, true]);
  assert.ok(standard.calls.some((c) => c.method === 'session/close' && c.params.sessionId === sid));
  assert.ok(bypass.calls.some((c) => c.method === 'session/resume' && c.params.sessionId === sid));

  // 3. Downgrade mid-turn on bypass transport: disables auto-approve immediately & unloads bypass on turn end.
  await adapter.setPermissionMode!(sid, 'accept-edits');
  assert.equal((await adapter.read(sid)).replySelection?.permissionMode, 'accept-edits');
  // Even if bypass emits a fallback approval, skipPermissions is now false so it requires manual review.
  bypass.emit(permissionFrame('p-bypass-fallback', sid));
  await delay(10);
  assert.equal((await adapter.inspectApprovals!(sid)).length, 1);
  assert.equal(bypass.responses.length, 0);

  resolveBypass({ stopReason: 'end_turn' });
  await delay(25);
  assert.ok(bypass.calls.some((c) => c.method === 'session/close' && c.params.sessionId === sid));

  // 4. Turn 3 resumes on standard transport and applies accept-edits via session/set_mode!
  await adapter.send(sid, 'Turn 3 back on standard');
  assert.ok(
    standard.calls.some(
      (c) =>
        c.method === 'session/set_mode' &&
        c.params.sessionId === sid &&
        c.params.modeId === 'accept-edits',
    ),
  );
  resolveStandard({ stopReason: 'end_turn' });
  await delay(20);

  // 5. Upgrade back to full-access, run turn 4 on bypass, then downgrade while IDLE -> unloads immediately!
  await adapter.setPermissionMode!(sid, 'full-access');
  await adapter.send(sid, 'Turn 4 bypass');
  resolveBypass({ stopReason: 'end_turn' });
  await delay(20);
  const bypassClosesBefore = bypass.calls.filter((c) => c.method === 'session/close').length;
  await adapter.setPermissionMode!(sid, 'plan');
  const bypassClosesAfter = bypass.calls.filter((c) => c.method === 'session/close').length;
  assert.equal(bypassClosesAfter, bypassClosesBefore + 1);
  assert.equal((await adapter.read(sid)).replySelection?.permissionMode, 'plan');
});

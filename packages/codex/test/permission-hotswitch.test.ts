import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';

test('Codex setPermissionMode remembers idle preference for next turn and rejects live mid-turn switch honestly', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-perm-hot-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const cwd = process.cwd();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let threadStatus: { type: string; activeFlags?: string[] } = { type: 'notLoaded' };

  const rpc: CodexRpc = {
    async request(method, params = {}) {
      requests.push({ method, params });
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'codex-perm-1',
            cwd,
            path: join(home, 'rollout.jsonl'),
            updatedAt: Math.floor(Date.now() / 1000),
            preview: 'Codex permission session',
            status: threadStatus,
            turns:
              threadStatus.type === 'active'
                ? [{ id: 'turn-active', status: 'inProgress', items: [] }]
                : [],
          },
        };
      }
      if (method === 'thread/loaded/list') {
        return { data: threadStatus.type === 'notLoaded' ? [] : ['codex-perm-1'] };
      }
      if (method === 'thread/resume') {
        threadStatus = { type: 'idle' };
        return {
          thread: {
            id: 'codex-perm-1',
            cwd,
            path: join(home, 'rollout.jsonl'),
            updatedAt: Math.floor(Date.now() / 1000),
            preview: 'Codex permission session',
            status: threadStatus,
          },
        };
      }
      if (method === 'turn/start') {
        return { threadId: 'codex-perm-1', turn: { id: 'turn-next', threadId: 'codex-perm-1' } };
      }
      throw new Error('Unexpected Codex RPC method: ' + method);
    },
  };

  const adapter = createCodexAdapter({
    home,
    rpc,
    resolveRoute: () => ({ mode: 'available' }),
  });
  const changes: string[] = [];
  const stop = await adapter.observe!((change) => changes.push(change.nativeId));
  t.after(async () => {
    stop();
    await adapter.close?.();
  });

  // 1. Reject unknown permission mode before touching RPC.
  await assert.rejects(adapter.setPermissionMode!('codex-perm-1', 'unknown-mode'), {
    code: 'permission_mode_unavailable',
    status: 409,
  });

  // 2. While active (running or waitingOnApproval), reject honestly without pretending to switch live.
  for (const status of [
    { type: 'active' },
    { type: 'active', activeFlags: ['waitingOnApproval'] },
  ]) {
    threadStatus = status;
    await assert.rejects(adapter.setPermissionMode!('codex-perm-1', 'full-access'), {
      code: 'permission_mode_unavailable',
      status: 409,
    });
  }

  // 3. While systemError (read-only), reject with session_read_only.
  threadStatus = { type: 'systemError' };
  await assert.rejects(adapter.setPermissionMode!('codex-perm-1', 'read-only'), {
    code: 'session_read_only',
    status: 409,
  });

  // 4. While notLoaded/idle, remember preference, emit change, and apply on next send without repeating settings!
  threadStatus = { type: 'notLoaded' };
  const switched = await adapter.setPermissionMode!('codex-perm-1', 'full-access');
  assert.deepEqual(switched, { permissionMode: 'full-access' });
  assert.ok(changes.includes('codex-perm-1'));
  assert.equal((await adapter.read('codex-perm-1')).replySelection?.permissionMode, 'full-access');

  await adapter.send('codex-perm-1', 'Run with remembered full access');
  const resumeCall = requests.find((r) => r.method === 'thread/resume');
  const turnCall = requests.find((r) => r.method === 'turn/start');
  assert.equal(resumeCall?.params.sandbox, 'danger-full-access');
  assert.equal(resumeCall?.params.approvalPolicy, 'never');
  assert.deepEqual(turnCall?.params.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(turnCall?.params.approvalPolicy, 'never');
});

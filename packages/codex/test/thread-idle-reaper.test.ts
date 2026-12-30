import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SessionMcpProvider } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { createThreadIdleReaper } from '../src/thread-idle-reaper.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeRpc(options?: {
  initialStatus?: 'idle' | 'active' | 'notLoaded';
  activeFlags?: string[];
  cwd?: string;
  rolloutPath?: string;
}) {
  const cwd = options?.cwd ?? tmpdir();
  const rolloutPath = options?.rolloutPath;
  let statusType: 'idle' | 'active' | 'notLoaded' = options?.initialStatus ?? 'idle';
  let activeFlags: string[] = [...(options?.activeFlags ?? [])];
  const loaded = new Set<string>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const observers = new Set<(frame: unknown) => void>();
  let nextTurn = 1;

  const threadPayload = (id: string) => ({
    id,
    cwd,
    ...(rolloutPath ? { path: rolloutPath } : {}),
    preview: 'test',
    createdAt: 1700000000,
    updatedAt: 1700000001,
    status: { type: statusType, ...(activeFlags.length ? { activeFlags } : {}) },
    turns: [],
  });

  const rpc: CodexRpc = {
    experimentalApi: true,
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    respond() {},
    async request(method: string, params?: Record<string, unknown>) {
      const p = params ?? {};
      requests.push({ method, params: p });
      if (method === 'thread/start') {
        const id = 'thread-created-1';
        loaded.add(id);
        statusType = 'active';
        return { thread: threadPayload(id) };
      }
      if (method === 'thread/resume') {
        const id = String(p.threadId ?? 'thread-1');
        loaded.add(id);
        statusType = 'idle';
        activeFlags = [];
        return { thread: threadPayload(id) };
      }
      if (method === 'thread/unsubscribe') {
        const id = String(p.threadId ?? '');
        loaded.delete(id);
        statusType = 'notLoaded';
        return { status: 'unsubscribed' };
      }
      if (method === 'thread/loaded/list') {
        return { data: [...loaded], nextCursor: null };
      }
      if (method === 'thread/read') {
        const id = String(p.threadId ?? 'thread-1');
        return { thread: threadPayload(id) };
      }
      if (method === 'turn/start') {
        const id = String(p.threadId ?? 'thread-1');
        const turnId = `turn-${nextTurn++}`;
        statusType = 'active';
        // Confirm first input when create() observes item/completed.
        const input = Array.isArray(p.input) ? p.input : [];
        queueMicrotask(() => {
          for (const listener of observers) {
            listener({
              method: 'item/completed',
              params: {
                threadId: id,
                turnId,
                item: { id: `user-${turnId}`, type: 'userMessage', content: input },
              },
            });
          }
        });
        return { threadId: id, turn: { id: turnId, threadId: id } };
      }
      return {};
    },
    async close() {},
  };

  return {
    rpc,
    requests,
    emit(frame: unknown) {
      for (const listener of observers) listener(frame);
    },
    setStatus(next: 'idle' | 'active' | 'notLoaded', flags: string[] = []) {
      statusType = next;
      activeFlags = [...flags];
    },
    markLoaded(id: string) {
      loaded.add(id);
    },
    isLoaded(id: string) {
      return loaded.has(id);
    },
  };
}

test('createThreadIdleReaper defers while active or blocked, unsubscribes on idle, and clears timers cleanly', async () => {
  const unsubscribed: string[] = [];
  let decision: 'unsubscribe' | 'defer' | 'already-unloaded' = 'defer';
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/unsubscribe') {
        unsubscribed.push(String((params as { threadId?: string })?.threadId ?? ''));
        return { status: 'unsubscribed' };
      }
      return {};
    },
  };

  const reaper = createThreadIdleReaper({
    idleMs: 25,
    async checkBeforeUnsubscribe() {
      return decision;
    },
  });

  reaper.track('t-1', rpc, { active: true });
  await delay(50);
  assert.deepEqual(unsubscribed, [], 'active thread must never be unsubscribed');
  assert.equal(reaper.armedTimerCount(), 0);

  // Mark idle while blocked (decision = defer) -> must retry without unsubscribing.
  reaper.markIdle('t-1');
  assert.equal(reaper.armedTimerCount(), 1);
  await delay(45);
  assert.deepEqual(unsubscribed, [], 'deferred thread must not unsubscribe');

  // Allow unsubscribe -> next idle window releases the thread.
  decision = 'unsubscribe';
  await delay(55);
  assert.deepEqual(unsubscribed, ['t-1']);
  assert.equal(reaper.trackedCount(), 0);
  assert.equal(reaper.armedTimerCount(), 0);

  // Close clears armed timers without firing unsubscribe.
  reaper.track('t-2', rpc, { active: false });
  assert.equal(reaper.armedTimerCount(), 1);
  reaper.clear();
  assert.equal(reaper.trackedCount(), 0);
  assert.equal(reaper.armedTimerCount(), 0);
  await delay(50);
  assert.deepEqual(unsubscribed, ['t-1']);
});

test('Codex adapter auto-unsubscribes idle managed thread and seamlessly resumes with MCP on next send', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-idle-reap-'));
  const cwd = await mkdtemp(join(tmpdir(), 'codex-idle-cwd-'));
  try {
    const rolloutPath = join(home, 'rollout-thread-created-1.jsonl');
    await writeFile(rolloutPath, '', 'utf8');
    const fake = makeFakeRpc({ cwd, rolloutPath, initialStatus: 'idle' });
    const mcpCalls: string[] = [];
    const rememberedAccess = new Map<string, 'read-only' | 'read-write'>();
    const mcp: SessionMcpProvider = {
      access(nativeId) {
        return rememberedAccess.get(nativeId);
      },
      remember(nativeId, access) {
        rememberedAccess.set(nativeId, access);
      },
      servers(access, scope) {
        mcpCalls.push(`${access}:${scope?.nativeId ?? 'create'}`);
        return { pier: { command: 'node', args: ['-e', ''] } };
      },
    };

    const adapter = createCodexAdapter({
      home,
      rpc: fake.rpc,
      mcp,
      idleThreadUnsubscribeMs: 35,
      resolveRoute: () => ({ mode: 'reply', cwd }),
    });
    const stopObserve = await adapter.observe!(() => {});

    try {
      // 1. Create a thread with Pier MCP -> active turn must NOT unsubscribe.
      const created = await adapter.create!(cwd, 'hello world', [], undefined, {
        pierMcp: 'read-write',
      });
      assert.equal(created.nativeId, 'thread-created-1');
      assert.equal(fake.isLoaded(created.nativeId), true);
      await delay(65);
      assert.equal(
        fake.requests.filter((r) => r.method === 'thread/unsubscribe').length,
        0,
        'must not unsubscribe while turn is active',
      );

      // 2. While pending approval exists (even after turn ends), must defer unsubscribe.
      fake.setStatus('idle', ['waitingOnApproval']);
      fake.emit({
        method: 'turn/completed',
        params: {
          threadId: created.nativeId,
          turn: { id: created.turnId, status: 'completed' },
        },
      });
      await delay(65);
      assert.equal(
        fake.requests.filter((r) => r.method === 'thread/unsubscribe').length,
        0,
        'must not unsubscribe while waitingOnApproval activeFlag is present',
      );

      // 3. Clear activeFlag -> idle window expires -> automatic thread/unsubscribe fires.
      fake.setStatus('idle', []);
      await delay(80);
      const unsubReqs = fake.requests.filter((r) => r.method === 'thread/unsubscribe');
      assert.equal(unsubReqs.length, 1);
      assert.equal(unsubReqs[0].params.threadId, created.nativeId);
      assert.equal(fake.isLoaded(created.nativeId), false);

      // 4. Subsequent send() transparently calls thread/resume with mcp_servers re-injected.
      const sent = await adapter.send!(created.nativeId, 'follow up');
      assert.equal(sent.nativeId, created.nativeId);
      const resumeReqs = fake.requests.filter((r) => r.method === 'thread/resume');
      assert.equal(resumeReqs.length, 1);
      assert.equal(resumeReqs[0].params.threadId, created.nativeId);
      assert.ok(
        resumeReqs[0].params.config &&
          typeof resumeReqs[0].params.config === 'object' &&
          'mcp_servers' in (resumeReqs[0].params.config as Record<string, unknown>),
        'resumed thread must re-inject mcp_servers',
      );
      assert.ok(mcpCalls.includes(`read-write:${created.nativeId}`));
    } finally {
      stopObserve();
      await adapter.close!();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

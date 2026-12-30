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
    async respond() {},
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
    const rememberedAccess = new Map<string, 'read' | 'read-write'>();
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
      resolveRoute: () => ({ mode: 'available' }),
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

test('P1-03: concurrent lookup borrow, approval, or user-input during async readThread prevents mis-unsubscribe', async () => {
  for (const kind of ['borrow', 'approval', 'input'] as const) {
    const home = await mkdtemp(join(tmpdir(), `codex-race-${kind}-`));
    const cwd = await mkdtemp(join(tmpdir(), `codex-race-cwd-${kind}-`));
    try {
      const rolloutPath = join(home, 'rollout-race.jsonl');
      await writeFile(rolloutPath, '', 'utf8');

      let releaseReadThread!: () => void;
      let readThreadBlocked!: () => void;
      const onReadThreadBlocked = new Promise<void>((r) => {
        readThreadBlocked = r;
      });
      let blockNextRead = false;
      const observers = new Set<(frame: unknown) => void>();
      const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
      let statusType: 'idle' | 'active' | 'notLoaded' = 'idle';

      const threadPayload = (id: string) => ({
        id,
        cwd,
        path: rolloutPath,
        preview: 'race test',
        createdAt: 1700000000,
        updatedAt: 1700000001,
        status: { type: statusType },
        turns: [],
      });

      const rpc: CodexRpc = {
        experimentalApi: true,
        observe(listener) {
          observers.add(listener);
          return () => observers.delete(listener);
        },
        async respond() {},
        async request(method: string, params?: Record<string, unknown>) {
          const p = params ?? {};
          requests.push({ method, params: p });
          if (method === 'thread/start') {
            statusType = 'active';
            return { thread: threadPayload('thread-race-1') };
          }
          if (method === 'thread/read') {
            if (blockNextRead) {
              blockNextRead = false;
              readThreadBlocked();
              await new Promise<void>((r) => {
                releaseReadThread = r;
              });
            }
            return { thread: threadPayload(String(p.threadId ?? 'thread-race-1')) };
          }
          if (method === 'thread/unsubscribe') {
            statusType = 'notLoaded';
            return { status: 'unsubscribed' };
          }
          if (method === 'thread/loaded/list') {
            return { data: statusType === 'notLoaded' ? [] : ['thread-race-1'], nextCursor: null };
          }
          if (method === 'turn/start') {
            const input = Array.isArray(p.input) ? p.input : [];
            queueMicrotask(() => {
              for (const l of observers) {
                l({
                  method: 'item/completed',
                  params: {
                    threadId: 'thread-race-1',
                    turnId: 'turn-1',
                    item: { id: 'u1', type: 'userMessage', content: input },
                  },
                });
              }
            });
            return { threadId: 'thread-race-1', turn: { id: 'turn-1', threadId: 'thread-race-1' } };
          }
          return {};
        },
        async close() {},
      };

      const adapter = createCodexAdapter({
        home,
        rpc,
        idleThreadUnsubscribeMs: 25,
        resolveRoute: () => ({ mode: 'available' }),
      });

      try {
        await adapter.create!(cwd, 'start race');
        statusType = 'idle';
        blockNextRead = true;
        // Trigger turn/completed without adapter.observe() -> starts idle timer -> enters blocked thread/read
        for (const l of observers) {
          l({
            method: 'turn/completed',
            params: { threadId: 'thread-race-1', turn: { id: 'turn-1', status: 'completed' } },
          });
        }
        await onReadThreadBlocked;

        // While thread/read is suspended, inject concurrent borrow / approval / input!
        let lookupPromise: Promise<unknown> | undefined;
        if (kind === 'borrow') {
          lookupPromise = adapter.lookup('thread-race-1');
          await delay(5);
        } else if (kind === 'approval') {
          for (const l of observers) {
            l({
              id: 901,
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: 'thread-race-1',
                turnId: 'turn-1',
                itemId: 'cmd-1',
                command: 'ls',
              },
            });
          }
        } else {
          for (const l of observers) {
            l({
              id: 902,
              method: 'item/tool/requestUserInput',
              params: {
                threadId: 'thread-race-1',
                turnId: 'turn-1',
                itemId: 'q-1',
                isBlocking: true,
                questions: [{ id: 'q1', question: 'Confirm?', isSecret: false, isOther: false }],
              },
            });
          }
        }

        releaseReadThread();
        if (lookupPromise) await lookupPromise;
        await delay(15);

        assert.equal(
          requests.filter((r) => r.method === 'thread/unsubscribe').length,
          0,
          `concurrent ${kind} during readThread must prevent thread/unsubscribe`,
        );
      } finally {
        await adapter.close!();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test('P1-04: reaper recovers from turn.started during check, rejected turn/start after resume, and works without adapter.observe()', async () => {
  // Path 1: turn.started arrives mid-check -> unsubscribing must reset to false so next idle still reaps.
  {
    const unsubscribed: string[] = [];
    let releaseCheck!: () => void;
    let checkStarted!: () => void;
    const onCheckStarted = new Promise<void>((r) => {
      checkStarted = r;
    });
    let firstCheck = true;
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
        if (firstCheck) {
          firstCheck = false;
          checkStarted();
          await new Promise<void>((r) => {
            releaseCheck = r;
          });
        }
        return 'unsubscribe';
      },
    });
    reaper.track('t-stuck', rpc, { active: false });
    await onCheckStarted;
    // New turn starts while check is in flight
    reaper.markActive('t-stuck');
    releaseCheck();
    await delay(10);
    assert.deepEqual(unsubscribed, [], 'active turn during check must cancel unsubscribe');
    // Now that turn finishes -> must NOT be stuck with unsubscribing=true!
    reaper.markIdle('t-stuck');
    await delay(65);
    assert.deepEqual(unsubscribed, ['t-stuck'], 'next idle window must still unsubscribe cleanly');
    reaper.clear();
  }

  // Path 2 & 3: without adapter.observe(), both normal turn/completed AND rejected turn/start after thread/resume still auto-unsubscribe.
  {
    const home = await mkdtemp(join(tmpdir(), 'codex-no-observe-'));
    const cwd = await mkdtemp(join(tmpdir(), 'codex-no-observe-cwd-'));
    try {
      const rolloutPath = join(home, 'rollout-no-obs.jsonl');
      await writeFile(rolloutPath, '', 'utf8');
      const fake = makeFakeRpc({ cwd, rolloutPath, initialStatus: 'idle' });
      let rejectNextTurnStart = false;
      const origRequest = fake.rpc.request.bind(fake.rpc);
      fake.rpc.request = async (method: string, params?: Record<string, unknown>) => {
        if (method === 'turn/start' && rejectNextTurnStart) {
          rejectNextTurnStart = false;
          throw new Error('simulated turn/start rejection');
        }
        return origRequest(method, params ?? {});
      };

      const adapter = createCodexAdapter({
        home,
        rpc: fake.rpc,
        idleThreadUnsubscribeMs: 30,
        resolveRoute: () => ({ mode: 'available' }),
      });
      // Deliberately DO NOT call adapter.observe()!
      try {
        // Path 3: create + turn/completed without adapter.observe() -> must auto-unsubscribe
        const created = await adapter.create!(cwd, 'no observer hello');
        fake.setStatus('idle', []);
        fake.emit({
          method: 'turn/completed',
          params: { threadId: created.nativeId, turn: { id: created.turnId, status: 'completed' } },
        });
        await delay(75);
        assert.equal(
          fake.requests.filter((r) => r.method === 'thread/unsubscribe').length,
          1,
          'must auto-unsubscribe on turn/completed even when adapter.observe() was never called',
        );

        // Path 2: send() triggers thread/resume, then turn/start throws -> must still auto-unsubscribe
        rejectNextTurnStart = true;
        await assert.rejects(() => adapter.send!(created.nativeId, 'will reject turn/start'));
        assert.equal(
          fake.isLoaded(created.nativeId),
          true,
          'thread was resumed before turn/start failed',
        );
        await delay(75);
        assert.equal(
          fake.requests.filter((r) => r.method === 'thread/unsubscribe').length,
          2,
          'resumed thread whose turn/start failed must still auto-unsubscribe on idle',
        );
      } finally {
        await adapter.close!();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

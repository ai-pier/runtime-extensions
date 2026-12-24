import { strict as assert } from 'node:assert';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveLiveApprovals } from '../src/approvals.ts';
import { createCodexAdapter } from '../src/index.ts';
import type { CodexRpc } from '../src/index.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const baseWaitingThread = {
  id: 'one',
  cwd: '/example',
  updatedAt: 1_700_000_000,
  preview: 'approval projection test',
  status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  historyMode: 'paginated' as const,
  turns: [
    {
      id: 'turn-active',
      status: 'inProgress',
      itemsView: 'full' as const,
      items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'apply change' }] },
        {
          id: 'fc-item-1',
          type: 'fileChange',
          changes: [{ path: 'src/app.ts', kind: { type: 'add' }, diff: '+export const ok = 1;' }],
        },
      ],
    },
  ],
};

test('Codex detail() projects live approvals directly from stdio cache, supports direct decideApproval, and fails closed on stale keys', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-detail-stdio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const waitingThread = { ...baseWaitingThread, cwd: dir };
  let emit!: (frame: unknown) => void;
  const responses: Array<{ id: string | number; result: unknown }> = [];
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, waitingThread);
      }
      if (method === 'thread/read') return { thread: waitingThread };
      if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
      throw new Error(`Unexpected RPC: ${method}`);
    },
    observe(listener) {
      emit = listener;
      return () => {};
    },
    async respond(id, result) {
      responses.push({ id, result });
    },
  };

  const adapter = createCodexAdapter({ home: dir, rpc });
  t.after(() => adapter.close?.());

  // 1. Empty cache: canReview=false and approvals omitted (never empty array), escape actions remain available.
  const emptyDetail = await adapter.read('one');
  assert.equal(emptyDetail.canReview, false);
  assert.equal(emptyDetail.approvals, undefined);
  assert.equal(emptyDetail.canFork, true);
  assert.equal(emptyDetail.interruptibleTurnId, 'turn-active');

  // 2. Live fileChange approval arrives: detail() projects the exact card directly.
  emit({
    id: 'req-fc-1',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'one', turnId: 'turn-active', itemId: 'fc-item-1', cwd: dir },
  });
  const liveDetail = await adapter.read('one');
  assert.equal(liveDetail.canReview, true);
  assert.equal(liveDetail.approvals?.length, 1);
  assert.equal(liveDetail.approvals![0].title, 'Codex 请求修改文件');
  assert.match(liveDetail.approvals![0].description, /新增文件：src\/app\.ts/);
  assert.deepEqual(liveDetail.approvals![0].choices, ['accept', 'decline']);

  // 3. Direct decideApproval using the key projected in detail.approvals succeeds without calling inspectApprovals.
  const cardKey = liveDetail.approvals![0].key;
  await adapter.decideApproval!('one', cardKey, 'accept');
  assert.deepEqual(responses, [{ id: 'req-fc-1', result: { decision: 'accept' } }]);

  // 4. Subsequent detail() has canReview=false and approvals omitted; re-submitting old key fails closed with 409 approval_stale.
  const afterDetail = await adapter.read('one');
  assert.equal(afterDetail.canReview, false);
  assert.equal(afterDetail.approvals, undefined);
  await assert.rejects(adapter.decideApproval!('one', cardKey, 'accept'), {
    code: 'approval_stale',
    status: 409,
  });

  // 5. Mutated request between detail() and decideApproval() fails closed with 409 approval_stale.
  emit({
    id: 'req-cmd-1',
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'one', turnId: 'turn-active', itemId: 'c1', command: 'ls -la', cwd: dir },
  });
  const cmdDetail = await adapter.read('one');
  assert.equal(cmdDetail.approvals?.length, 1);
  const originalKey = cmdDetail.approvals![0].key;
  emit({
    id: 'req-cmd-1',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'c1',
      command: 'rm -rf /tmp/changed',
      cwd: dir,
    },
  });
  await assert.rejects(adapter.decideApproval!('one', originalKey, 'accept'), {
    code: 'approval_stale',
    status: 409,
  });
  assert.equal(responses.length, 1);
});

test('Codex detail() projects live approvals from socket observer replay, always closes observer, and degrades safely on withdrawal/error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-detail-socket-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const events: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.codex.approval', onDiag);
  t.after(() => unsubscribe('ai-pier.codex.approval', onDiag));

  const waitingThread = { ...baseWaitingThread, cwd: dir };
  const sent: Array<{ id: string | number; result: unknown }> = [];
  let observerOpens = 0;
  let observerCloses = 0;
  let mode: 'live' | 'withdrawn' | 'throw' | 'mutated' = 'live';

  const makeObserver = (): CodexRpc => {
    let listener: ((frame: unknown) => void) | undefined;
    return {
      observe(cb) {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      async respond(id, result) {
        sent.push({ id, result });
      },
      async request(method, params) {
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          return paginatedFixture(method, params, waitingThread);
        }
        if (method === 'thread/read') return { thread: waitingThread };
        if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
        if (method === 'thread/resume') {
          if (mode === 'throw') throw new Error('observer_resume_failed');
          const frame = {
            id: 42,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'one',
              turnId: 'turn-active',
              itemId: 'cmd-42',
              command: mode === 'mutated' ? 'echo mutated' : 'echo safe',
              cwd: dir,
            },
          };
          if (mode === 'withdrawn') {
            listener?.({
              method: 'serverRequest/resolved',
              params: { threadId: 'one', requestId: 42 },
            });
          }
          listener?.(frame);
          return { thread: waitingThread };
        }
        throw new Error(`Unexpected observer RPC: ${method}`);
      },
      async close() {
        observerCloses += 1;
      },
    };
  };

  const controlRpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, waitingThread);
      }
      if (method === 'thread/read') return { thread: waitingThread };
      if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
      throw new Error(`Unexpected control RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
    async openObserver() {
      observerOpens += 1;
      return makeObserver();
    },
  };

  const adapter = createCodexAdapter({ home: dir, rpc: controlRpc });
  t.after(() => adapter.close?.());

  // 1. Live socket replay projects approvals[] directly in detail() and closes the observer.
  const detail = await adapter.read('one');
  assert.equal(detail.canReview, true);
  assert.equal(detail.approvals?.length, 1);
  assert.match(detail.approvals![0].description, /echo safe/);
  assert.equal(observerOpens, 1);
  assert.equal(observerCloses, 1);

  // 2. Direct decideApproval using detail.approvals[0].key succeeds and closes its observer.
  const projectedKey = detail.approvals![0].key;
  await adapter.decideApproval!('one', projectedKey, 'accept');
  assert.deepEqual(sent, [{ id: 42, result: { decision: 'accept' } }]);
  assert.equal(observerOpens, 2);
  assert.equal(observerCloses, 2);

  // 3. If card mutated before decideApproval, rejects with 409 approval_stale and still closes observer.
  mode = 'mutated';
  await assert.rejects(adapter.decideApproval!('one', projectedKey, 'accept'), {
    code: 'approval_stale',
    status: 409,
  });
  assert.equal(observerOpens, 3);
  assert.equal(observerCloses, 3);

  // 4. Withdrawn approval before replay: canReview=false, approvals omitted, observer closed.
  mode = 'withdrawn';
  const withdrawn = await adapter.read('one');
  assert.equal(withdrawn.canReview, false);
  assert.equal(withdrawn.approvals, undefined);
  assert.equal(withdrawn.canFork, true);
  assert.equal(withdrawn.interruptibleTurnId, 'turn-active');
  assert.equal(observerOpens, 4);
  assert.equal(observerCloses, 4);

  // 5. Observer failure: degrades cleanly without throwing, emits diagnostic, keeps escape actions, and closes observer.
  events.length = 0;
  mode = 'throw';
  const failed = await adapter.read('one');
  assert.equal(failed.canReview, false);
  assert.equal(failed.approvals, undefined);
  assert.equal(failed.canFork, true);
  assert.equal(failed.interruptibleTurnId, 'turn-active');
  assert.equal(observerOpens, 5);
  assert.equal(observerCloses, 5);
  assert.ok(events.some((e) => e.stage === 'detail' && e.outcome === 'observer_probe_failed'));
});

test('Codex resolveLiveApprovals single-flights concurrent socket probes and enforces total probe timeout with exact-once observer close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-singleflight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const events: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.codex.approval', onDiag);
  t.after(() => unsubscribe('ai-pier.codex.approval', onDiag));

  const waitingThread = { ...baseWaitingThread, cwd: dir };

  // 1. Concurrent detail() calls share a single openObserver() probe and close it once.
  let openCalls = 0;
  let closeCalls = 0;
  let releaseHandshake!: () => void;
  const handshakeGate = new Promise<void>((resolve) => {
    releaseHandshake = resolve;
  });

  const controlRpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, waitingThread);
      }
      if (method === 'thread/read') return { thread: waitingThread };
      if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
      throw new Error(`Unexpected control RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
    async openObserver() {
      openCalls += 1;
      await handshakeGate;
      let listener: ((frame: unknown) => void) | undefined;
      return {
        observe(cb) {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
        async respond() {},
        async request(method) {
          if (method === 'thread/resume') {
            listener?.({
              id: 99,
              method: 'item/commandExecution/requestApproval',
              params: {
                threadId: 'one',
                turnId: 'turn-active',
                itemId: 'cmd-99',
                command: 'echo coalesced',
                cwd: dir,
              },
            });
            return { thread: waitingThread };
          }
          throw new Error(`Unexpected observer RPC: ${method}`);
        },
        async close() {
          closeCalls += 1;
        },
      };
    },
  };

  const adapter = createCodexAdapter({ home: dir, rpc: controlRpc });
  t.after(() => adapter.close?.());

  const concurrent = Promise.all([
    adapter.read('one'),
    adapter.read('one'),
    adapter.read('one'),
    adapter.read('one'),
    adapter.read('one'),
  ]);
  await t.waitFor(() => assert.equal(openCalls, 1), { interval: 5 });
  releaseHandshake();
  const details = await concurrent;
  assert.equal(openCalls, 1, 'concurrent detail() calls must coalesce into one observer probe');
  assert.equal(closeCalls, 1, 'coalesced observer must close once');
  for (const d of details) {
    assert.equal(d.canReview, true);
    assert.equal(d.approvals?.length, 1);
    assert.match(d.approvals![0].description, /echo coalesced/);
  }

  // 2. Total timeout bounds slow openObserver handshake and closes late-opened observer cleanly.
  let lateCloses = 0;
  let resolveLateOpen!: (obs: CodexRpc) => void;
  const lateHandshakeRpc: CodexRpc = {
    async request() {
      throw new Error('unused');
    },
    openObserver() {
      return new Promise<CodexRpc>((resolve) => {
        resolveLateOpen = resolve;
      });
    },
  };
  events.length = 0;
  const startHandshakeTimeout = Date.now();
  const timedOutHandshake = await resolveLiveApprovals(lateHandshakeRpc, waitingThread, 'native', {
    probeTimeoutMs: 40,
  });
  assert.deepEqual(timedOutHandshake, []);
  assert.ok(Date.now() - startHandshakeTimeout < 1_000);
  assert.ok(events.some((e) => e.stage === 'detail' && e.outcome === 'observer_probe_failed'));
  resolveLateOpen({
    async request() {
      throw new Error('late');
    },
    async close() {
      lateCloses += 1;
    },
  });
  await t.waitFor(() => assert.equal(lateCloses, 1), { interval: 5 });

  // 3. Total timeout bounds hung thread/resume and closes active observer exactly once.
  let resumeCloses = 0;
  const hungResumeRpc: CodexRpc = {
    async request() {
      throw new Error('unused');
    },
    async openObserver() {
      return {
        observe() {
          return () => {};
        },
        async respond() {},
        request() {
          return new Promise(() => {});
        },
        async close() {
          resumeCloses += 1;
        },
      };
    },
  };
  events.length = 0;
  const startResumeTimeout = Date.now();
  const timedOutResume = await resolveLiveApprovals(hungResumeRpc, waitingThread, 'native', {
    probeTimeoutMs: 40,
  });
  assert.deepEqual(timedOutResume, []);
  assert.ok(Date.now() - startResumeTimeout < 1_000);
  assert.equal(resumeCloses, 1, 'hung observer must be closed exactly once on timeout');
  assert.ok(events.some((e) => e.stage === 'detail' && e.outcome === 'observer_probe_failed'));
});

import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Activity, NativeChange } from '@ai-pier/core';
import { ActivityReader } from '../src/activity.ts';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import {
  createTransientNoticeStore,
  sanitizeTransientNoticeText,
  withTransientNotice,
  type ActivityWithTransientNotice,
  type TransientActivityNotice,
} from '../src/transient-notices.ts';
import { paginatedFixture } from './pagination-fixture.ts';

type Params = Record<string, unknown>;

const baseThread = {
  id: 'thread-retry',
  cwd: '/example',
  updatedAt: 1_700_000_000,
  preview: 'retry check',
  status: { type: 'active', activeFlags: [] as string[] },
  historyMode: 'paginated' as const,
  turns: [
    {
      id: 'turn-1',
      status: 'inProgress',
      itemsView: 'full' as const,
      items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'run task' }] }],
    },
  ],
};

function readNotice(activity: Activity | undefined): TransientActivityNotice | undefined {
  return (activity as ActivityWithTransientNotice | undefined)?.transientNotice;
}

function createFixture(
  getThread: () => typeof baseThread,
  options?: { transientNoticeThrottleMs?: number },
) {
  const observers = new Set<(frame: unknown) => void>();
  const emit = (frame: unknown) => {
    for (const observer of [...observers]) observer(frame);
  };
  const rpc: CodexRpc = {
    async request(method, params: Params) {
      const current = getThread();
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, current);
      }
      if (method === 'thread/read') return { thread: current };
      if (method === 'thread/list') return { data: [current], nextCursor: null };
      if (method === 'thread/loaded/list') return { data: [current.id] };
      throw new Error(`Unexpected RPC method: ${method}`);
    },
    observe(listener) {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
  };
  const adapter = createCodexAdapter({
    rpc,
    transientNoticeThrottleMs: options?.transientNoticeThrottleMs,
  });
  return { adapter, emit };
}

test('classifies non-terminal error(willRetry:true), auth recovery, warnings and increments attempt across lookup/read/list', async () => {
  const current = structuredClone(baseThread);
  const { adapter, emit } = createFixture(() => current, { transientNoticeThrottleMs: 0 });
  const hints: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => hints.push(hint));
  try {
    // 1. Timeout / stream disconnect with generic Reconnecting message prefers additionalDetails
    emit({
      method: 'error',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        willRetry: true,
        error: {
          message: 'Reconnecting... 1/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          additionalDetails: 'error sending request: operation timed out',
        },
      },
    });
    const looked = await adapter.lookup!(current.id);
    const detail = await adapter.read(current.id);
    const listed = await adapter.list();
    assert.equal(looked.activity?.state, 'running');
    const first = readNotice(looked.activity);
    assert.ok(first);
    assert.equal(first.kind, 'retrying');
    assert.equal(first.attempt, 1);
    assert.equal(first.message, 'error sending request: operation timed out');
    assert.ok(first.at && !Number.isNaN(Date.parse(first.at)));
    assert.deepEqual(readNotice(detail.session.activity), first);
    assert.deepEqual(readNotice(listed[0]?.activity), first);
    assert.deepEqual(hints, [{ nativeId: current.id, scope: 'session' }]);

    // 2. Subsequent retry increments attempt monotonically even if upstream attempt counter resets
    emit({
      method: 'error',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        willRetry: true,
        error: {
          message: 'Reconnecting... 4/5',
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } },
          additionalDetails: '502 Bad Gateway',
        },
      },
    });
    const second = readNotice((await adapter.lookup!(current.id)).activity);
    assert.equal(second?.kind, 'upstream_error');
    assert.equal(second?.attempt, 4);
    assert.equal(second?.message, '502 Bad Gateway');

    emit({
      method: 'error',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        willRetry: true,
        error: {
          message: 'Reconnecting... 1/5',
          codexErrorInfo: 'rateLimitExceeded',
          additionalDetails: '429 Too Many Requests',
        },
      },
    });
    const third = readNotice((await adapter.lookup!(current.id)).activity);
    assert.equal(third?.kind, 'rate_limited');
    assert.equal(third?.attempt, 5);
    assert.equal(third?.message, '429 Too Many Requests');

    // 3. Generic warning does not downgrade active retry/rate_limited notice
    emit({
      method: 'warning',
      params: { threadId: current.id, message: 'minor warning' },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity)?.kind, 'rate_limited');

    // 4. Auth failure classification, credential redaction over live adapter, and authRecoveryCompleted clearance
    emit({
      method: 'error',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        willRetry: true,
        error: {
          message:
            '401 Unauthorized: Missing bearer token Bearer live-secret-token-987654321 for https://api.example.com/v1?api_key=sk-secret9876543210',
          codexErrorInfo: 'unauthorized',
          additionalDetails: null,
        },
      },
    });
    const fourth = readNotice((await adapter.lookup!(current.id)).activity);
    assert.equal(fourth?.kind, 'auth_issue');
    assert.equal(fourth?.attempt, 6);
    assert.equal(fourth?.message.includes('live-secret-token-987654321'), false);
    assert.equal(fourth?.message.includes('sk-secret9876543210'), false);
    assert.ok(fourth?.message.includes('[REDACTED]'));

    emit({
      method: 'modelProvider/authRecoveryCompleted',
      params: { threadId: current.id, turnId: 'turn-1', provider: 'openai', message: 'Recovered' },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);

    // 5. Thread-scoped warning surfaces when no stronger error is active; global warning is ignored
    emit({ method: 'warning', params: { threadId: null, message: 'global notice' } });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);
    emit({
      method: 'warning',
      params: { threadId: current.id, message: 'Context nearing limit' },
    });
    const warningNotice = readNotice((await adapter.lookup!(current.id)).activity);
    assert.equal(warningNotice?.kind, 'warning');
    assert.equal(warningNotice?.attempt, undefined);
    assert.equal(warningNotice?.message, 'Context nearing limit');
  } finally {
    stop();
    await adapter.close?.();
  }
});

test('sanitizes credentials, URLs, JWTs, Basic auth and truncates overly long error details', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV';
  const raw =
    `HTTP 401 for https://alice:s3cr3t@api.example.com/v1/responses?api_key=sk-proj-secret1234567890#access_token=fragsecret ` +
    `Bearer super-secret-bearer-token Basic dXNlcjpwYXNzd29yZA== ${jwt} {"authorization":"hidden"} ` +
    'x'.repeat(240);
  const cleaned = sanitizeTransientNoticeText(raw);
  assert.ok(cleaned.length <= 160, `expected <= 160 chars, got ${cleaned.length}`);
  assert.ok(cleaned.endsWith('…'));
  for (const secret of [
    'alice:s3cr3t',
    'sk-proj-secret1234567890',
    'fragsecret',
    'super-secret-bearer-token',
    'dXNlcjpwYXNzd29yZA==',
    jwt,
    'hidden',
  ]) {
    assert.equal(cleaned.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('clears transientNotice immediately on normal delta/item output, waiting states, terminal turn, turn switch and disconnect', async () => {
  const current = structuredClone(baseThread);
  const { adapter, emit } = createFixture(() => current, { transientNoticeThrottleMs: 0 });
  const hints: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => hints.push(hint));
  try {
    const triggerRetry = (turnId = 'turn-1') =>
      emit({
        method: 'error',
        params: {
          threadId: current.id,
          turnId,
          willRetry: true,
          error: {
            message: 'Upstream timeout',
            codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 504 } },
            additionalDetails: null,
          },
        },
      });

    // A. Non-output frames (queue update, active status refresh, userMessage steer) do NOT clear notice
    triggerRetry();
    emit({ method: 'thread/queue/changed', params: { threadId: current.id } });
    emit({
      method: 'thread/status/changed',
      params: { threadId: current.id, status: { type: 'active', activeFlags: [] } },
    });
    emit({
      method: 'item/started',
      params: { threadId: current.id, turnId: 'turn-1', item: { id: 'u2', type: 'userMessage' } },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity)?.kind, 'retrying');

    // B. Normal agentMessage delta clears notice immediately and emits one session hint; later deltas do not
    hints.length = 0;
    emit({
      method: 'item/agentMessage/delta',
      params: { threadId: current.id, turnId: 'turn-1', itemId: 'a1', delta: 'Hello' },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);
    const sessionHintsAfterFirstDelta = hints.filter((h) => h.scope === 'session');
    assert.equal(sessionHintsAfterFirstDelta.length, 1);

    hints.length = 0;
    emit({
      method: 'item/agentMessage/delta',
      params: { threadId: current.id, turnId: 'turn-1', itemId: 'a1', delta: ' world' },
    });
    assert.equal(
      hints.filter((h) => h.scope === 'session').length,
      0,
      'subsequent deltas must not emit redundant session hints',
    );

    // C. Normal item/started (non-userMessage) clears notice without duplicating session hints
    triggerRetry();
    hints.length = 0;
    emit({
      method: 'item/started',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        item: { id: 'cmd-1', type: 'commandExecution' },
      },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);
    assert.equal(hints.filter((h) => h.scope === 'session').length, 0);
    assert.equal(hints.filter((h) => h.scope === 'messages').length, 1);

    // D. Approval / user-input waiting clears notice and never attaches to non-running states
    triggerRetry();
    emit({
      method: 'item/commandExecution/requestApproval',
      params: { threadId: current.id, turnId: 'turn-1' },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);

    triggerRetry();
    current.status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
    const waitingActivity = (await adapter.lookup!(current.id)).activity;
    assert.equal(waitingActivity?.state, 'waiting-input');
    assert.equal(readNotice(waitingActivity), undefined);
    // Switching back to active without new error must not resurrect cleared notice
    current.status = { type: 'active', activeFlags: [] };
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);

    // E. Terminal turn (completed / failed / interrupted) and error(willRetry:false) clear notice
    triggerRetry();
    emit({
      method: 'error',
      params: {
        threadId: current.id,
        turnId: 'turn-1',
        willRetry: false,
        error: { message: 'Fatal failure', codexErrorInfo: 'other', additionalDetails: null },
      },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);

    triggerRetry();
    emit({
      method: 'turn/completed',
      params: { threadId: current.id, turn: { id: 'turn-1', status: 'completed' } },
    });
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);

    // F. New turn starts or FullThread reflects next turn -> old turn notice never leaks across turns
    triggerRetry('turn-1');
    current.turns = [
      { id: 'turn-1', status: 'completed', itemsView: 'full', items: [] },
      { id: 'turn-2', status: 'inProgress', itemsView: 'full', items: [] },
    ];
    const nextTurnDetail = await adapter.read(current.id);
    assert.equal(nextTurnDetail.session.activity?.state, 'running');
    assert.equal(readNotice(nextTurnDetail.session.activity), undefined);

    // G. Transport disconnect (null frame) clears notice and notifies session subscribers
    triggerRetry('turn-2');
    hints.length = 0;
    emit(null);
    assert.equal(readNotice((await adapter.lookup!(current.id)).activity), undefined);
    assert.deepEqual(hints, [{ nativeId: current.id, scope: 'session' }]);
  } finally {
    stop();
    await adapter.close?.();
  }
});

test('throttles rapid repeated retry errors into leading + single trailing session hint without event storms', async () => {
  let clock = 10_000;
  const store = createTransientNoticeStore({ throttleMs: 50, now: () => clock });
  const observer = store.createObserver();
  const hints: NativeChange[] = [];
  const publish = (hint: NativeChange) => hints.push(hint);

  try {
    for (let i = 1; i <= 25; i++) {
      clock += 1;
      observer.handleFrame(
        {
          method: 'error',
          params: {
            threadId: 'storm-thread',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: `Reconnecting... ${i}/25`,
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
              additionalDetails: 'connection reset by peer',
            },
          },
        },
        { publish, willPublish: false },
      );
    }

    // Immediate leading hint only; latest attempt is already visible in memory
    assert.equal(hints.length, 1);
    assert.equal(store.peek('storm-thread')?.attempt, 25);

    // Advance clock past throttle window and let single trailing timer fire
    clock += 80;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(hints.length, 2, 'burst of 25 retries must coalesce into at most 2 hints');

    // Clearing while a trailing timer is pending cancels it so no stale hint fires later
    hints.length = 0;
    clock += 60;
    observer.handleFrame(
      {
        method: 'error',
        params: {
          threadId: 'storm-thread',
          turnId: 'turn-1',
          willRetry: true,
          error: { message: 'timeout again', codexErrorInfo: null, additionalDetails: null },
        },
      },
      { publish, willPublish: false },
    );
    assert.equal(hints.length, 1);
    clock += 5;
    observer.handleFrame(
      {
        method: 'error',
        params: {
          threadId: 'storm-thread',
          turnId: 'turn-1',
          willRetry: true,
          error: { message: 'timeout again 2', codexErrorInfo: null, additionalDetails: null },
        },
      },
      { publish, willPublish: false },
    );
    assert.equal(hints.length, 1);
    observer.handleFrame(
      {
        method: 'turn/completed',
        params: { threadId: 'storm-thread', turn: { id: 'turn-1', status: 'completed' } },
      },
      { publish, willPublish: true },
    );
    clock += 80;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(hints.length, 1, 'cancelled trailing timer must not emit after clearance');
  } finally {
    store.clear();
  }
});

test('isolates disconnect cleanup across multiple observers and honors legacy stream_error frames', () => {
  const store = createTransientNoticeStore({ throttleMs: 0 });
  const obsA = store.createObserver();
  const obsB = store.createObserver();
  const hints: NativeChange[] = [];
  const publish = (hint: NativeChange) => hints.push(hint);

  obsA.handleFrame(
    {
      method: 'codex/event/stream_error',
      params: {
        conversationId: 'thread-a',
        msg: {
          type: 'stream_error',
          turn_id: 'turn-a',
          message: 'Reconnecting... 2/5',
          additional_details: 'HTTP 429 rate limit exceeded',
        },
      },
    },
    { publish, willPublish: false },
  );
  obsB.handleFrame(
    {
      method: 'error',
      params: {
        threadId: 'thread-b',
        turnId: 'turn-b',
        willRetry: true,
        error: { message: '503 Service Unavailable', codexErrorInfo: 'serverOverloaded' },
      },
    },
    { publish, willPublish: false },
  );

  assert.equal(store.peek('thread-a')?.kind, 'rate_limited');
  assert.equal(store.peek('thread-a')?.attempt, 2);
  assert.equal(store.peek('thread-b')?.kind, 'upstream_error');

  // Disconnecting observer A clears thread-a without touching thread-b
  obsA.handleDisconnected(publish);
  assert.equal(store.peek('thread-a'), undefined);
  assert.equal(store.peek('thread-b')?.kind, 'upstream_error');
  store.clear();
});

test('projects rollout stream_error on open turns, clears on rollout recovery, and blocks stale rollout resurrection after live clear', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-codex-transient-rollout-'));
  try {
    const sessionsDir = join(root, 'sessions', '2026', '12', '31');
    await mkdir(sessionsDir, { recursive: true });
    const threadId = 'rollout-retry-thread';
    const rolloutPath = join(sessionsDir, `rollout-2026-12-31-${threadId}.jsonl`);
    const t0 = new Date(Date.now() - 5_000).toISOString();
    const t1 = new Date(Date.now() - 3_000).toISOString();
    const t2 = new Date(Date.now() - 2_000).toISOString();

    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: t0,
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-r1' },
        }),
        JSON.stringify({
          timestamp: t1,
          type: 'event_msg',
          payload: {
            type: 'stream_error',
            message: 'Reconnecting... 1/5',
            additional_details: 'operation timed out with Bearer secret-token-123456',
          },
        }),
        '',
      ].join('\n'),
    );

    const store = createTransientNoticeStore({ throttleMs: 0 });
    const reader = new ActivityReader(root, undefined, store);
    const activeThread = {
      ...baseThread,
      id: threadId,
      path: rolloutPath,
      status: { type: 'active', activeFlags: [] },
      turns: [{ id: 'turn-r1', status: 'inProgress', itemsView: 'full' as const, items: [] }],
    };

    const observed1 = await reader.observe(activeThread);
    const notice1 = readNotice(observed1.activity);
    assert.equal(notice1?.kind, 'retrying');
    assert.equal(notice1?.attempt, 1);
    assert.ok(notice1?.message.includes('[REDACTED]'));
    assert.equal(notice1?.message.includes('secret-token-123456'), false);

    // Once live stream explicitly clears the thread later than t1, stale rollout does not resurrect it
    store.clearThread(threadId);
    const observedAfterClear = await reader.observe(activeThread);
    assert.equal(readNotice(observedAfterClear.activity), undefined);

    // Fresh reader (e.g., daemon restart) sees clearance once rollout records normal assistant output
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: t0,
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-r1' },
        }),
        JSON.stringify({
          timestamp: t1,
          type: 'event_msg',
          payload: {
            type: 'stream_error',
            message: 'Reconnecting... 1/5',
            additional_details: 'timed out',
          },
        }),
        JSON.stringify({
          timestamp: t2,
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'Back online' },
        }),
        '',
      ].join('\n'),
    );
    const restartedReader = new ActivityReader(root);
    const observedRecovered = await restartedReader.observe(activeThread);
    assert.equal(observedRecovered.activity.state, 'running');
    assert.equal(readNotice(observedRecovered.activity), undefined);

    // Helper invariant: never attaches transientNotice to non-running states
    const failed = withTransientNotice({ state: 'failed' }, { kind: 'retrying', message: 'x' });
    assert.equal(readNotice(failed), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

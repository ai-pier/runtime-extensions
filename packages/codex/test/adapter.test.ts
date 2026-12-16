import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexAdapter } from '../src/index.ts';
import type { CodexRpc } from '../src/index.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const base = {
  id: 'one',
  cwd: '/example',
  updatedAt: 1_700_000_000,
  preview: 'example',
  status: { type: 'idle' },
  historyMode: 'paginated',
  turns: [
    {
      id: 't',
      status: 'completed',
      itemsView: 'full',
      items: [
        { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] },
        { id: 'a', type: 'agentMessage', text: 'hello' },
      ],
    },
  ],
};
type Params = Record<string, unknown>;

function fixture(
  handle: (method: string, params: Params, publish: (frame: unknown) => void) => unknown,
) {
  const calls: { method: string; params: Params }[] = [];
  const observers = new Set<(frame: unknown) => void>();
  const publish = (frame: unknown) => {
    for (const observer of observers) observer(frame);
  };
  const rpc: CodexRpc = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        const value = handle(
          'thread/read',
          { threadId: params.threadId, includeTurns: true },
          publish,
        ) as { thread: typeof base };
        return paginatedFixture(method, params, value.thread);
      }
      return handle(method, params, publish);
    },
    observe(observer) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
  };
  return { adapter: createCodexAdapter({ rpc }), calls };
}

test('Codex creates once and only opens history after the first native input is recorded', async () => {
  const native = { ...base, cwd: process.cwd(), historyMode: 'legacy' };
  let onSubmitted!: (publish: (frame: unknown) => void) => void;
  const submitted = new Promise<(frame: unknown) => void>((resolve) => {
    onSubmitted = resolve;
  });
  let readable = false;
  const { adapter, calls } = fixture((method, params, publish) => {
    if (method === 'thread/start') return { thread: native };
    if (method === 'turn/start') {
      onSubmitted(publish);
      return { turn: { id: 't' } };
    }
    if (method === 'thread/read') {
      assert.ok(readable, 'native rollout is still empty');
      assert.equal(params.includeTurns, true);
      return { thread: native };
    }
    throw new Error(method);
  });
  const creating = adapter.create!(native.cwd, 'hi');
  const notify = await submitted;
  notify({
    method: 'turn/started',
    params: { threadId: 'one', turn: { id: 't', status: 'inProgress' } },
  });
  notify({
    method: 'item/completed',
    params: { threadId: 'another', turnId: 't', item: { id: 'u', type: 'userMessage' } },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['thread/start', 'turn/start'],
  );
  readable = true;
  notify({
    method: 'item/completed',
    params: { threadId: 'one', turnId: 't', item: { id: 'u', type: 'userMessage' } },
  });
  assert.deepEqual(await creating, { nativeId: 'one', turnId: 't' });
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['thread/start', 'turn/start', 'thread/read'],
  );
});

test('Codex paginates native discovery and reads a thread without joining it', async () => {
  const { adapter, calls } = fixture((method, p) => {
    switch (method) {
      case 'thread/list':
        return {
          data: [{ ...base, id: p.cursor ? 'two' : 'one' }],
          nextCursor: p.cursor ? null : 'page2',
        };
      case 'thread/read':
        return { thread: base };
      case 'thread/loaded/list':
        return { data: ['one'] };
      default:
        throw new Error(method);
    }
  });
  assert.deepEqual(
    (await adapter.list()).map((s) => s.nativeId),
    ['one', 'two'],
  );
  const detail = await adapter.read('one');
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['hi', 'hello'],
  );
  assert.deepEqual(detail.access, { mode: 'reply' });
  assert.ok(calls.every((c) => !['thread/resume', 'turn/start'].includes(c.method)));
});

test('a fresh adapter routes a follow-up to the proven loaded owner without a prior list or history call', async () => {
  const { adapter, calls } = fixture((method) => {
    switch (method) {
      case 'thread/read':
        return { thread: base };
      case 'thread/loaded/list':
        return { data: ['one'] };
      case 'turn/start':
        return { turn: { id: 'reply-turn' } };
      default:
        throw new Error(method);
    }
  });
  assert.deepEqual(await adapter.send('one', 'follow-up'), {
    nativeId: 'one',
    turnId: 'reply-turn',
  });
  assert.deepEqual(calls.at(-1)?.params, {
    threadId: 'one',
    input: [{ type: 'text', text: 'follow-up', text_elements: [] }],
  });
});

test('an observation join that races the end of a turn releases only its observation subscription', async (t) => {
  const current = {
    ...base,
    historyMode: 'legacy',
    status: { type: 'active' },
    turns: [{ id: 'running', status: 'inProgress', items: [] }],
  };
  const controlMethods: string[] = [],
    observerMethods: string[] = [];
  let unsubscribed!: () => void;
  const cleaned = new Promise<void>((resolve) => {
    unsubscribed = resolve;
  });
  const adapter = createCodexAdapter({
    rpc: {
      async request(method) {
        controlMethods.push(method);
        if (method === 'thread/read') return { thread: current };
        if (method === 'thread/loaded/list') return { data: ['one'] };
        throw new Error(method);
      },
      observe() {
        return () => {};
      },
      async openObserver() {
        return {
          async request(method, params) {
            observerMethods.push(method);
            if (method === 'thread/loaded/list') return { data: ['one'] };
            assert.equal(params.threadId, 'one');
            if (method === 'thread/resume') return { thread: base };
            if (method === 'thread/unsubscribe') {
              unsubscribed();
              return { status: 'unsubscribed' };
            }
            throw new Error(method);
          },
          observe() {
            return () => {};
          },
        };
      },
    },
  });
  t.after(() => adapter.close?.());
  await adapter.observe!(() => {});
  await adapter.read('one');
  await cleaned;
  assert.deepEqual(observerMethods, ['thread/loaded/list', 'thread/resume', 'thread/unsubscribe']);
  assert.ok(
    controlMethods.every(
      (method) => !['thread/resume', 'thread/unsubscribe', 'turn/start'].includes(method),
    ),
  );
});

test('Codex creation and follow-up send the selected approval reviewer and sandbox', async () => {
  const choices = [
    {
      id: 'ask-user',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspaceWrite',
    },
    {
      id: 'auto-review',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspaceWrite',
    },
    {
      id: 'full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'dangerFullAccess',
    },
  ];
  for (const choice of choices) {
    const current = { ...base, cwd: process.cwd() };
    const { adapter, calls } = fixture((method, _params, publish) => {
      if (method === 'thread/start' || method === 'thread/read') return { thread: current };
      if (method === 'thread/loaded/list') return { data: ['one'] };
      if (method === 'turn/start') {
        publish({
          method: 'item/completed',
          params: { threadId: 'one', turnId: 't', item: { id: 'u', type: 'userMessage' } },
        });
        return { turn: { id: 't' } };
      }
      throw new Error(method);
    });
    assert.ok((await adapter.permissionModes!()).some((mode) => mode.id === choice.id));
    await adapter.create!(process.cwd(), 'first', [], { permissionMode: choice.id });
    await adapter.send('one', 'second', [], { permissionMode: choice.id });
    for (const { params } of calls.filter((call) => call.method === 'turn/start')) {
      assert.equal(params.approvalPolicy, choice.approvalPolicy);
      assert.equal(params.approvalsReviewer, choice.approvalsReviewer);
      assert.equal((params.sandboxPolicy as { type: string }).type, choice.sandbox);
      if (choice.sandbox === 'workspaceWrite') {
        assert.deepEqual(params.sandboxPolicy, {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        });
      }
    }
  }
});

test('a pending request, unloaded owner, or mismatched native identity cannot receive a write', async () => {
  for (const thread of [
    { ...base, status: { type: 'notLoaded' } },
    { ...base, status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
    { ...base, id: 'other' },
    base,
  ]) {
    const { adapter, calls } = fixture((method) =>
      method === 'thread/read' ? { thread } : { data: [] },
    );
    await assert.rejects(adapter.send('one', 'hi'), { name: 'PierError' });
    assert.ok(
      calls.every((c) => !['turn/start', 'turn/steer', 'thread/resume'].includes(c.method)),
    );
  }
});

test('a failed steer never starts a replacement turn', async () => {
  const { adapter, calls } = fixture((method) => {
    if (method === 'thread/read')
      return {
        thread: {
          ...base,
          status: { type: 'active' },
          turns: [{ id: 't1', status: 'inProgress', items: [] }],
        },
      };
    if (method === 'thread/loaded/list') return { data: ['one'] };
    throw new Error('native owner changed');
  });
  await assert.rejects(adapter.send('one', 'add note'), /native owner changed/);
  assert.equal(calls.at(-1)?.params.expectedTurnId, 't1');
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 0);
});

test('fresh observers present a replayed native approval, and route only the matching explicit decision', async () => {
  const frame = {
    id: 12,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn1',
      itemId: 'command1',
      startedAtMs: 1700000000123,
      command: 'printf native-check',
      cwd: '/example',
      availableDecisions: ['accept', 'decline'],
    },
  };
  const sent: unknown[] = [];
  let reads = 0;
  let actual = frame;
  let resolvedBeforeReplay = false;
  const create = () => {
    let listener: ((frame: unknown) => void) | undefined;
    const rpc: CodexRpc = {
      observe(fn) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      async respond(id, result) {
        sent.push({ id, result });
      },
      async request(method, params) {
        if (method === 'thread/read') {
          reads++;
          return {
            thread: { ...base, status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
          };
        }
        if (method === 'thread/turns/list' || method === 'thread/items/list')
          return paginatedFixture(method, params, base);
        if (method === 'thread/loaded/list') return { data: ['one'] };
        if (method === 'thread/resume') {
          assert.equal(params.threadId, 'one');
          listener?.({ ...actual, id: 77, params: { ...actual.params, threadId: 'other' } });
          if (resolvedBeforeReplay)
            listener?.({
              method: 'serverRequest/resolved',
              params: { threadId: 'one', requestId: actual.id },
            });
          listener?.(actual);
          return { thread: base };
        }
        throw new Error(method);
      },
    };
    return createCodexAdapter({ rpc });
  };
  assert.equal((await create().read('one')).canReview, true);
  const [card] = await create().inspectApprovals!('one');
  assert.deepEqual(card.choices, ['accept', 'decline']);
  assert.match(card.description, /printf native-check/);
  assert.deepEqual(sent, []);
  await create().decideApproval!('one', card.key, 'accept');
  assert.deepEqual(sent, [{ id: 12, result: { decision: 'accept' } }]);
  actual = { ...frame, params: { ...frame.params, command: 'changed command' } };
  await assert.rejects(create().decideApproval!('one', card.key, 'accept'), {
    code: 'approval_stale',
  });
  resolvedBeforeReplay = true;
  assert.deepEqual(await create().inspectApprovals!('one'), []);
  assert.equal(sent.length, 1);
  assert.ok(reads >= 5);
});

test('metadata lookup requests no transcript, does not subscribe or change the native session', async () => {
  const { adapter, calls } = fixture(() => ({ thread: base }));
  assert.equal((await adapter.lookup!('one')).nativeId, 'one');
  assert.deepEqual(calls, [
    { method: 'thread/read', params: { threadId: 'one', includeTurns: false } },
  ]);
});

test('paginated Codex histories read bounded native item pages, while sending only reads the latest turn header', async () => {
  const calls: { method: string; params: Params }[] = [];
  const turns = [
    { id: 'old', status: 'completed', items: [], itemsView: 'notLoaded' },
    { id: 'new', status: 'inProgress', items: [], itemsView: 'notLoaded' },
  ];
  const rpc: CodexRpc = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') {
        assert.equal(
          params.includeTurns,
          false,
          'paginated history must not use unbounded native hydration',
        );
        return { thread: { ...base, status: { type: 'active' }, turns: undefined } };
      }
      if (method === 'thread/turns/list') {
        if (params.sortDirection === 'desc')
          return params.cursor === 'older'
            ? { data: [turns[0]], nextCursor: null }
            : { data: [turns[1]], nextCursor: 'older' };
        return params.cursor
          ? { data: [turns[1]], nextCursor: null }
          : { data: [turns[0]], nextCursor: 'next-turn' };
      }
      if (method === 'thread/items/list') {
        assert.equal(params.limit, 10);
        if (params.turnId === 'old')
          return {
            data: [
              {
                turnId: 'old',
                item: {
                  id: 'u1',
                  type: 'userMessage',
                  content: [{ type: 'text', text: 'old question' }],
                },
              },
            ],
            nextCursor: null,
          };
        if (!params.cursor)
          return {
            data: [
              {
                turnId: 'new',
                item: {
                  id: 'u2',
                  clientId: 'original-client-id',
                  type: 'userMessage',
                  content: [{ type: 'text', text: 'new question' }],
                },
              },
            ],
            nextCursor: 'next-item',
          };
        return {
          data: [{ turnId: 'new', item: { id: 'a2', type: 'agentMessage', text: 'new answer' } }],
          nextCursor: null,
        };
      }
      if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
      if (method === 'turn/steer') return { turnId: 'new' };
      throw new Error('unexpected ' + method);
    },
  };
  const adapter = createCodexAdapter({ rpc });
  const detail = await adapter.read('one');
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['old question', 'new question', 'new answer'],
  );
  assert.equal(detail.messages[1].sourceMessageId, 'original-client-id');
  assert.equal(detail.messages[1].id, 'new/u2');
  assert.ok(calls.filter((call) => call.method === 'thread/items/list').length >= 3);
  calls.length = 0;
  const recent = await adapter.read('one', { recentTurns: 1 });
  assert.deepEqual(
    recent.messages.map(({ text }) => text),
    ['new question', 'new answer'],
  );
  assert.ok(
    calls
      .filter(({ method }) => method === 'thread/items/list')
      .every(({ params }) => params.turnId === 'new'),
  );
  const before = recent.history?.before;
  assert.ok(before);
  calls.length = 0;
  const earlier = await adapter.readHistory!('one', { turns: 1, before });
  assert.deepEqual(
    earlier.messages.map(({ text }) => text),
    ['old question'],
  );
  assert.deepEqual(earlier.history, {});
  assert.ok(
    calls
      .filter(({ method }) => method === 'thread/items/list')
      .every(({ params }) => params.turnId === 'old'),
  );
  await assert.rejects(adapter.readHistory!('one', { turns: 1, before: 'other.older' }), {
    code: 'invalid_request',
  });
  const initial = await adapter.readObserved!('one', { changedTurns: [], rewritten: false });
  assert.deepEqual(initial.history?.readTurns, ['old', 'new']);
  const checkpoint = initial.history?.turns;
  calls.length = 0;
  const incremental = await createCodexAdapter({ rpc }).readObserved!('one', {
    checkpoint,
    changedTurns: [],
    rewritten: false,
  });
  assert.deepEqual(incremental.history?.readTurns, ['new']);
  assert.deepEqual(incremental.history?.turns, checkpoint);
  assert.ok(
    calls
      .filter(({ method }) => method === 'thread/items/list')
      .every(({ params }) => params.turnId === 'new'),
  );
  const lateItem = await adapter.readObserved!('one', {
    checkpoint,
    changedTurns: ['old'],
    rewritten: false,
  });
  assert.deepEqual(lateItem.history?.readTurns, ['old', 'new']);
  calls.length = 0;
  assert.deepEqual(
    await adapter.send('one', 'continue', [], undefined, { requestId: 'steering-client-id' }),
    {
      nativeId: 'one',
      turnId: 'new',
      clientMessageId: 'steering-client-id',
    },
  );
  assert.equal(
    calls.find(({ method }) => method === 'turn/steer')?.params.clientUserMessageId,
    'steering-client-id',
  );
  assert.equal(
    calls.some((call) => call.method === 'thread/items/list'),
    false,
  );
  assert.deepEqual(calls.find((call) => call.method === 'thread/turns/list')?.params, {
    threadId: 'one',
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'notLoaded',
  });
});

test('Codex reports replySelection.permissionMode from memory and rollout turn_context', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-perm-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions', '2026', '01', '01');
  await mkdir(sessionsDir, { recursive: true });

  // 1. In-memory recording on create, send, and fork alongside model/effort
  const createdThread = {
    ...base,
    id: 'created-thread',
    cwd: process.cwd(),
    model: 'gpt-5.4',
    reasoningEffort: 'high',
  };
  const forkedThread = {
    ...base,
    id: 'forked-thread',
    cwd: process.cwd(),
    model: 'gpt-5.4',
  };
  const { adapter } = fixture((method, params, publish) => {
    if (method === 'thread/start') return { thread: createdThread };
    if (method === 'thread/fork') return { thread: forkedThread };
    if (method === 'thread/loaded/list') return { data: ['created-thread', 'forked-thread'] };
    if (method === 'thread/read') {
      return { thread: params.threadId === 'forked-thread' ? forkedThread : createdThread };
    }
    if (method === 'turn/start') {
      publish({
        method: 'item/completed',
        params: {
          threadId: params.threadId,
          turnId: 't',
          item: { id: 'u', type: 'userMessage' },
        },
      });
      return { turn: { id: 't' } };
    }
    throw new Error(method);
  });

  await adapter.create!(process.cwd(), 'hi', [], { permissionMode: 'full-access' });
  const afterCreate = await adapter.read('created-thread');
  assert.deepEqual(afterCreate.replySelection, {
    model: 'gpt-5.4',
    effort: 'high',
    permissionMode: 'full-access',
  });

  await adapter.send('created-thread', 'switch to auto', [], { permissionMode: 'auto-review' });
  const afterSend = await adapter.read('created-thread');
  assert.equal(afterSend.replySelection?.permissionMode, 'auto-review');

  await adapter.fork!('created-thread', {
    text: 'fork with ask-user',
    settings: { permissionMode: 'ask-user' },
  });
  const afterFork = await adapter.read('forked-thread');
  assert.deepEqual(afterFork.replySelection, {
    model: 'gpt-5.4',
    permissionMode: 'ask-user',
  });

  // 2. Cold read infers permissionMode from latest rollout turn_context
  for (const scenario of [
    {
      id: 'rollout-full',
      turns: [
        { approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } },
        { approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } },
      ],
      expected: 'full-access',
    },
    {
      id: 'rollout-auto',
      turns: [
        {
          approval_policy: 'on-request',
          sandbox_policy: { type: 'workspace-write' },
          approvals_reviewer: 'auto_review',
        },
      ],
      expected: 'auto-review',
    },
    {
      id: 'rollout-ask',
      turns: [
        {
          approval_policy: 'on-request',
          sandbox_policy: { type: 'workspace-write' },
          approvals_reviewer: 'user',
        },
      ],
      expected: 'ask-user',
    },
  ]) {
    const rolloutPath = join(sessionsDir, `rollout-2026-01-01-${scenario.id}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: scenario.id } }),
      ...scenario.turns.map((payload, idx) =>
        JSON.stringify({ type: 'turn_context', payload: { turn_id: `turn-${idx}`, ...payload } }),
      ),
    ];
    await writeFile(rolloutPath, lines.join('\n') + '\n');
    const threadSnapshot = {
      ...base,
      id: scenario.id,
      path: rolloutPath,
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      historyMode: 'paginated' as const,
    };
    const coldRpc: CodexRpc = {
      async request(method, params) {
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          return paginatedFixture(method, params, threadSnapshot);
        }
        if (method === 'thread/read') return { thread: threadSnapshot };
        if (method === 'thread/loaded/list') return { data: [scenario.id] };
        throw new Error(method);
      },
    };
    const coldAdapter = createCodexAdapter({ home, rpc: coldRpc });
    const detail = await coldAdapter.read(scenario.id);
    assert.deepEqual(detail.replySelection, {
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: scenario.expected,
    });
  }
});

import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { liveApproval, observeApprovals } from '../src/approvals.ts';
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
  const listCalls = calls.filter((c) => c.method === 'thread/list');
  assert.equal(listCalls.length, 2);
  for (const call of listCalls) {
    assert.equal('sourceKinds' in call.params, false);
  }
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
      async request(method, params) {
        controlMethods.push(method);
        if (method === 'thread/read') return { thread: current };
        if (method === 'thread/turns/list') return paginatedFixture(method, params, current);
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
      id: 'read-only',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      threadSandbox: 'read-only',
      sandbox: 'readOnly',
      sandboxPolicy: { type: 'readOnly' },
    },
    {
      id: 'ask-user',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      threadSandbox: 'workspace-write',
      sandbox: 'workspaceWrite',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    },
    {
      id: 'auto-review',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      threadSandbox: 'workspace-write',
      sandbox: 'workspaceWrite',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    },
    {
      id: 'full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      threadSandbox: 'danger-full-access',
      sandbox: 'dangerFullAccess',
      sandboxPolicy: { type: 'dangerFullAccess' },
    },
  ];
  for (const choice of choices) {
    const current = { ...base, cwd: process.cwd() };
    const { adapter, calls } = fixture((method, params, publish) => {
      if (method === 'thread/start' || method === 'thread/read') return { thread: current };
      if (method === 'thread/loaded/list') return { data: ['one'] };
      if (method === 'turn/start') {
        publish({
          method: 'item/completed',
          params: {
            threadId: 'one',
            turnId: 't',
            item: { id: 'u', type: 'userMessage', content: params.input },
          },
        });
        return { turn: { id: 't' } };
      }
      throw new Error(method);
    });
    const modes = await adapter.permissionModes!();
    const matchedMode = modes.find((mode) => mode.id === choice.id);
    assert.ok(matchedMode);
    assert.equal(
      modes.some((mode) => mode.isDefault),
      false,
    );
    if (choice.id === 'read-only') {
      assert.equal(Boolean(matchedMode.requiresConfirmation), false);
    }
    if (choice.id === 'full-access') {
      assert.equal(matchedMode.requiresConfirmation, true);
    }
    await adapter.create!(process.cwd(), 'first', [], { permissionMode: choice.id });
    await adapter.send('one', 'second', [], { permissionMode: choice.id });
    const startCall = calls.find((call) => call.method === 'thread/start');
    assert.ok(startCall);
    assert.equal(startCall.params.approvalPolicy, choice.approvalPolicy);
    assert.equal(startCall.params.approvalsReviewer, choice.approvalsReviewer);
    assert.equal(startCall.params.sandbox, choice.threadSandbox);
    const turnCalls = calls.filter((call) => call.method === 'turn/start');
    assert.equal(turnCalls.length, 2);
    for (const { params } of turnCalls) {
      assert.equal(params.approvalPolicy, choice.approvalPolicy);
      assert.equal(params.approvalsReviewer, choice.approvalsReviewer);
      assert.equal((params.sandboxPolicy as { type: string }).type, choice.sandbox);
      assert.deepEqual(params.sandboxPolicy, choice.sandboxPolicy);
    }
  }
  const { adapter } = fixture(() => {
    throw new Error('should not issue rpc for unsupported permissionMode');
  });
  await assert.rejects(
    adapter.create!(process.cwd(), 'invalid', [], { permissionMode: 'unsupported-mode' }),
    { code: 'permission_mode_unavailable', status: 409 },
  );
});

test('Codex read-only fork passes read-only sandbox on thread/fork, resume, and follow-up turns', async () => {
  const cwd = process.cwd();
  const sourceThread = { ...base, id: 'source-thread', cwd };
  const forkedZeroTurn = {
    ...base,
    id: 'fork-zero',
    cwd,
    status: { type: 'notLoaded' },
    path: '/tmp/fake-rollout.jsonl',
  };
  const forkedResumed = { ...forkedZeroTurn, status: { type: 'idle' } };
  const forkedPrompted = { ...base, id: 'fork-prompted', cwd };
  let forkCount = 0;
  let zeroLoaded = false;
  const { adapter, calls } = fixture((method, params) => {
    if (method === 'thread/read') {
      if (params.threadId === 'source-thread') return { thread: sourceThread };
      if (params.threadId === 'fork-zero') {
        return { thread: zeroLoaded ? forkedResumed : forkedZeroTurn };
      }
      if (params.threadId === 'fork-prompted') return { thread: forkedPrompted };
    }
    if (method === 'thread/fork') {
      forkCount++;
      return { thread: forkCount === 1 ? forkedResumed : forkedPrompted };
    }
    if (method === 'thread/resume') {
      zeroLoaded = true;
      return { thread: forkedResumed };
    }
    if (method === 'thread/loaded/list') {
      return {
        data: zeroLoaded
          ? ['source-thread', 'fork-zero', 'fork-prompted']
          : ['source-thread', 'fork-prompted'],
      };
    }
    if (method === 'turn/start') return { turn: { id: 'turn-ro' } };
    throw new Error(method);
  });

  // 1. Zero-turn read-only fork configures sandbox immediately on thread/fork
  const zeroReceipt = await adapter.fork!('source-thread', {
    settings: { permissionMode: 'read-only' },
  });
  assert.deepEqual(zeroReceipt, { nativeId: 'fork-zero' });
  const zeroForkCall = calls.find((call) => call.method === 'thread/fork');
  assert.equal(zeroForkCall?.params.approvalPolicy, 'never');
  assert.equal(zeroForkCall?.params.approvalsReviewer, 'user');
  assert.equal(zeroForkCall?.params.sandbox, 'read-only');
  assert.equal(
    calls.some((call) => call.method === 'turn/start'),
    false,
  );
  assert.equal((await adapter.read('fork-zero')).replySelection?.permissionMode, 'read-only');

  // 2. Subsequent send without repeating permissionMode retains read-only across resume + turn/start
  await adapter.send('fork-zero', 'summarize files');
  const resumeCall = calls.find((call) => call.method === 'thread/resume');
  assert.equal(resumeCall?.params.approvalPolicy, 'never');
  assert.equal(resumeCall?.params.approvalsReviewer, 'user');
  assert.equal(resumeCall?.params.sandbox, 'read-only');
  const firstTurnCall = calls.find((call) => call.method === 'turn/start');
  assert.equal(firstTurnCall?.params.approvalPolicy, 'never');
  assert.equal(firstTurnCall?.params.approvalsReviewer, 'user');
  assert.deepEqual(firstTurnCall?.params.sandboxPolicy, { type: 'readOnly' });

  // 3. Prompted read-only fork applies read-only to both thread/fork and turn/start
  calls.length = 0;
  const promptedReceipt = await adapter.fork!('source-thread', {
    text: 'analyze only',
    settings: { permissionMode: 'read-only' },
  });
  assert.deepEqual(promptedReceipt, { nativeId: 'fork-prompted', turnId: 'turn-ro' });
  const promptedForkCall = calls.find((call) => call.method === 'thread/fork');
  assert.equal(promptedForkCall?.params.approvalPolicy, 'never');
  assert.equal(promptedForkCall?.params.approvalsReviewer, 'user');
  assert.equal(promptedForkCall?.params.sandbox, 'read-only');
  const promptedTurnCall = calls.find((call) => call.method === 'turn/start');
  assert.equal(promptedTurnCall?.params.approvalPolicy, 'never');
  assert.equal(promptedTurnCall?.params.approvalsReviewer, 'user');
  assert.deepEqual(promptedTurnCall?.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal((await adapter.read('fork-prompted')).replySelection?.permissionMode, 'read-only');

  // 4. Active read-only turn allows same-mode steer and rejects permission escalation mid-turn
  const runningThread = {
    ...base,
    id: 'active-ro',
    cwd,
    status: { type: 'active' },
    turns: [
      {
        id: 'turn-running',
        status: 'inProgress',
        itemsView: 'full',
        items: [{ id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'start ro' }] }],
      },
    ],
  };
  let startedActive = false;
  const { adapter: steerAdapter, calls: steerCalls } = fixture((method, _params, publish) => {
    if (method === 'thread/start')
      return { thread: { ...runningThread, status: { type: 'idle' } } };
    if (method === 'thread/read') {
      return {
        thread: startedActive ? runningThread : { ...runningThread, status: { type: 'idle' } },
      };
    }
    if (method === 'thread/loaded/list') return { data: ['active-ro'] };
    if (method === 'turn/start') {
      startedActive = true;
      publish({
        method: 'item/completed',
        params: {
          threadId: 'active-ro',
          turnId: 'turn-running',
          item: { id: 'u', type: 'userMessage' },
        },
      });
      return { turn: { id: 'turn-running' } };
    }
    if (method === 'turn/steer') return { turnId: 'turn-running' };
    throw new Error(method);
  });
  await steerAdapter.create!(cwd, 'start ro', [], { permissionMode: 'read-only' });
  await steerAdapter.send('active-ro', 'add context', [], { permissionMode: 'read-only' });
  assert.equal(steerCalls.at(-1)?.method, 'turn/steer');
  await assert.rejects(
    steerAdapter.send('active-ro', 'escalate mid-turn', [], { permissionMode: 'full-access' }),
    { code: 'reply_settings_unavailable', status: 409 },
  );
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
      async openObserver() {
        return rpc;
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
  assert.equal((await create().read('one')).canReview, false);
  assert.deepEqual(await create().inspectApprovals!('one'), []);
  assert.equal(sent.length, 1);
  assert.ok(reads >= 5);
});

test('stdio reviews answer the original app-server without spawning or resuming another owner', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-approval-'));
  const executable = join(home, 'codex.mjs');
  const thread = {
    ...base,
    historyMode: undefined,
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    turns: [{ id: 't', status: 'inProgress', items: [] }],
  };
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = (entry) => appendFileSync(process.env.CODEX_HOME + '/calls', JSON.stringify(entry) + '\\n');
const send = (frame) => console.log(JSON.stringify(frame));
log('spawn');
let first = true;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { codexHome: process.env.CODEX_HOME } });
  else if (method === 'thread/read') {
    if (first) send({ id: 12, method: 'item/commandExecution/requestApproval',
      params: { threadId: 'one', turnId: 't', itemId: 'cmd', startedAtMs: 1, command: 'pwd' } });
    first = false;
    send({ id, result: { thread: ${JSON.stringify(thread)} } });
  } else if (method === 'thread/loaded/list') send({ id, result: { data: ['one'] } });
  else if (!method) log({ id, result });
  else if (method !== 'initialized') throw new Error(method);
}
`,
    { mode: 0o700 },
  );
  const adapter = createCodexAdapter({ home, executable, endpoint: 'stdio://' });
  t.after(async () => {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  });
  await adapter.lookup!('one');
  const [card] = await adapter.inspectApprovals!('one');
  assert.match(card.description, /pwd/);
  await adapter.decideApproval!('one', card.key, 'accept');
  assert.deepEqual(await adapter.inspectApprovals!('one'), []);
  const calls = await readFile(join(home, 'calls'), 'utf8');
  assert.deepEqual(
    calls
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row)),
    ['spawn', { id: 12, result: { decision: 'accept' } }],
  );
});

test('stdio approvals expire only on matching resolution, turn end, thread close or disconnect', async () => {
  let emit!: (frame: unknown) => void;
  const rpc: CodexRpc = {
    observe(listener) {
      assert.equal(emit, undefined);
      emit = listener;
      return () => {};
    },
    async request(method) {
      assert.fail(method);
    },
    async respond() {
      assert.fail('stale approval');
    },
  };
  observeApprovals(rpc);
  observeApprovals(rpc);
  const thread = { ...base, historyMode: undefined, turns: [] };
  for (const end of [
    { method: 'serverRequest/resolved', params: { threadId: 'one', requestId: 'file' } },
    { method: 'turn/completed', params: { threadId: 'one', turn: { id: 't' } } },
    { method: 'thread/closed', params: { threadId: 'one' } },
    null,
  ]) {
    emit({
      id: 'file',
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'one', turnId: 't', itemId: 'f', startedAtMs: 1, grantRoot: '/tmp' },
    });
    emit({ method: 'turn/failed', params: { threadId: 'one', turnId: 'other' } });
    emit({ method: 'thread/closed', params: { threadId: 'other' } });
    const [card] = await liveApproval(rpc, thread);
    emit(end);
    await assert.rejects(liveApproval(rpc, thread, { key: card.key, choice: 'accept' }), {
      code: 'approval_stale',
    });
  }
});

test('list and lookup merge live waiting-approval activity from pooled proxy stdio owners', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-status-'));
  const executable = join(home, 'codex-proxy.mjs');
  const proxyThread = {
    ...base,
    id: 'proxy-1',
    cwd: home,
    historyMode: undefined,
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    turns: [
      {
        id: 't1',
        status: 'inProgress',
        itemsView: 'full',
        items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }],
      },
    ],
  };
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (frame) => console.log(JSON.stringify(frame));
const isProxy = process.argv.some((arg) => arg.includes('proxy-gw'));
const thread = ${JSON.stringify(proxyThread)};
const ephemeralThread = { ...thread, id: 'ephemeral-1', ephemeral: true };
const stale = { ...thread, status: { type: 'notLoaded' } };
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { codexHome: process.env.CODEX_HOME } });
  else if (method === 'thread/start') send({ id, result: { thread } });
  else if (method === 'turn/start') {
    send({ id, result: { turn: { id: 't1' } } });
    send({ method: 'item/completed', params: { threadId: 'proxy-1', turnId: 't1', item: { id: 'u1', type: 'userMessage' } } });
  } else if (method === 'thread/list') send({ id, result: { data: [isProxy ? thread : stale], nextCursor: null } });
  else if (method === 'thread/loaded/list') send({ id, result: { data: isProxy ? ['proxy-1', 'ephemeral-1'] : [], nextCursor: null } });
  else if (method === 'thread/read') send({ id, result: { thread: params?.threadId === 'ephemeral-1' ? ephemeralThread : (isProxy ? thread : stale) } });
  else if (method !== 'initialized') send({ id, result: {} });
}
`,
    { mode: 0o700 },
  );
  const assigned = new Map<string, string>();
  const adapter = createCodexAdapter({
    home,
    executable,
    endpoint: 'stdio://',
    providers: {
      list: () => [
        {
          id: 'proxy-gw',
          label: 'Proxy GW',
          mode: 'proxy',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19999/v1',
          hasCredentials: true,
        },
      ],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({
        profile: {
          id: 'proxy-gw',
          label: 'Proxy GW',
          mode: 'proxy',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19999/v1',
          hasCredentials: true,
        },
        apiKey: 'test-key',
      }),
    },
  });
  t.after(async () => {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  });
  await adapter.create!(home, 'hi', [], { provider: 'proxy-gw' });
  const listed = await adapter.list(undefined, 'indexed');
  assert.equal(listed.find((s) => s.nativeId === 'proxy-1')?.activity?.state, 'waiting-approval');
  assert.equal(
    listed.some((s) => s.nativeId === 'ephemeral-1'),
    false,
  );
  assert.equal((await adapter.lookup!('proxy-1')).activity?.state, 'waiting-approval');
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

  await adapter.send('created-thread', 'switch to read-only', [], { permissionMode: 'read-only' });
  const afterReadOnly = await adapter.read('created-thread');
  assert.equal(afterReadOnly.replySelection?.permissionMode, 'read-only');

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
      id: 'rollout-read-only',
      turns: [
        { approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } },
        {
          approval_policy: 'never',
          sandbox_policy: { type: 'read-only' },
          approvals_reviewer: 'user',
        },
      ],
      expected: 'read-only',
    },
    {
      id: 'rollout-read-only-camel',
      turns: [
        {
          approval_policy: 'never',
          sandbox_policy: { type: 'readOnly' },
          approvals_reviewer: 'user',
        },
      ],
      expected: 'read-only',
    },
    {
      id: 'rollout-read-only-on-request',
      turns: [
        {
          approval_policy: 'on-request',
          sandbox_policy: { type: 'read-only' },
          approvals_reviewer: 'user',
        },
      ],
      expected: 'read-only',
    },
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

test('Codex forwards SessionMcpScope across create, fork, and resume', async () => {
  const cwd = process.cwd();
  const createdThread = { ...base, id: 'created-1', cwd, historyMode: 'legacy' };
  const forkedThread = { ...base, id: 'forked-1', cwd, historyMode: 'legacy' };
  const unloadedForkedThread = { ...forkedThread, status: { type: 'notLoaded' } };
  const serverScopes: Array<{ access: string; scope: unknown }> = [];
  const remembered: Array<{ nativeId: string; access: string; scope: unknown }> = [];
  const storedAccess = new Map<string, 'read' | 'read-write'>();
  const mcp = {
    access: (nativeId: string) => storedAccess.get(nativeId),
    servers: (access: 'read' | 'read-write', scope?: { requestId?: string; nativeId?: string }) => {
      serverScopes.push({ access, scope });
      return { pier_sessions: { command: 'pier-mcp', args: [access] } };
    },
    remember: (
      nativeId: string,
      access: 'read' | 'read-write',
      scope?: { requestId?: string; nativeId?: string },
    ) => {
      remembered.push({ nativeId, access, scope });
      storedAccess.set(nativeId, access);
    },
  };

  let createdReady = false;
  const observers = new Set<(frame: unknown) => void>();
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, unloadedForkedThread);
      }
      if (method === 'thread/start') return { thread: createdThread };
      if (method === 'thread/fork') return { thread: forkedThread };
      if (method === 'thread/resume') return { thread: forkedThread };
      if (method === 'thread/loaded/list') return { data: [] };
      if (method === 'thread/read') {
        if (params.threadId === 'forked-1') return { thread: unloadedForkedThread };
        assert.ok(createdReady);
        return { thread: createdThread };
      }
      if (method === 'turn/start') {
        if (params.threadId === 'created-1') {
          queueMicrotask(() => {
            createdReady = true;
            for (const observer of observers) {
              observer({
                method: 'item/completed',
                params: {
                  threadId: 'created-1',
                  turnId: 't',
                  item: { id: 'u', type: 'userMessage', content: params.input },
                },
              });
            }
          });
        }
        return { turn: { id: 't' } };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
    observe(observer) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
  };

  const adapter = createCodexAdapter({ rpc, mcp });
  await adapter.create!(cwd, 'hello', [], undefined, {
    requestId: 'req-create',
    pierMcp: 'read-write',
  });
  await adapter.fork!('created-1', { requestId: 'req-fork', text: 'fork prompt' });
  await adapter.send('forked-1', 'resume follow-up');

  assert.deepEqual(serverScopes, [
    { access: 'read-write', scope: { requestId: 'req-create' } },
    { access: 'read-write', scope: { requestId: 'req-fork' } },
    { access: 'read-write', scope: { nativeId: 'forked-1' } },
  ]);
  assert.deepEqual(remembered, [
    { nativeId: 'created-1', access: 'read-write', scope: { requestId: 'req-create' } },
    { nativeId: 'forked-1', access: 'read-write', scope: { requestId: 'req-fork' } },
  ]);
});

test('Codex list() reconciles duplicate thread IDs from rotated rollouts via authoritative thread/read', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-dup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions', '2026', '12', '17');
  await mkdir(sessionsDir, { recursive: true });

  const dupId = '019b1000-0000-7000-8000-000000000001';
  const otherId = '019b1000-0000-7000-8000-000000000002';
  const stalePath = join(sessionsDir, `rollout-2026-12-17T00-00-00-${dupId}.jsonl`);
  const rotatedPath = join(
    sessionsDir,
    `rollout-2026-12-17T00-01-00-${dupId}_019b2000-0000-7000-8000-000000000099.jsonl`,
  );

  // Stale base rollout ends with a failed turn; authoritative rotated rollout ends idle.
  await writeFile(
    stalePath,
    [
      JSON.stringify({
        timestamp: '2026-12-17T00:00:00Z',
        type: 'session_meta',
        payload: { id: dupId },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T00:00:10Z',
        type: 'event_msg',
        payload: { type: 'turn_complete', turn_id: 't1', error: 'stale failure' },
      }),
    ].join('\n') + '\n',
  );
  await writeFile(
    rotatedPath,
    [
      JSON.stringify({
        timestamp: '2026-12-17T00:01:00Z',
        type: 'session_meta',
        payload: { id: dupId },
      }),
      JSON.stringify({
        timestamp: '2026-12-17T00:05:00Z',
        type: 'event_msg',
        payload: { type: 'turn_complete', turn_id: 't2' },
      }),
    ].join('\n') + '\n',
  );
  await utimes(stalePath, 1_797_466_200, 1_797_466_200);
  await utimes(rotatedPath, 1_797_465_900, 1_797_465_900);

  const readThreadIds: string[] = [];
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/list') {
        // Reproduces Codex app-server reconcile scan: stale rollout has higher mtime/updatedAt
        // and appears first, while authoritative rotated rollout appears second.
        return {
          data: [
            {
              ...base,
              id: dupId,
              path: stalePath,
              updatedAt: 1_797_466_200,
              preview: 'stale-base-rollout',
              status: { type: 'notLoaded' },
            },
            {
              ...base,
              id: dupId,
              path: rotatedPath,
              updatedAt: 1_797_465_900,
              preview: 'authoritative-rotated',
              status: { type: 'notLoaded' },
            },
            {
              ...base,
              id: otherId,
              path: null,
              updatedAt: 1_797_465_000,
              preview: 'unique-session',
              status: { type: 'idle' },
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'thread/read') {
        readThreadIds.push(String(params.threadId));
        assert.equal(params.includeTurns, false);
        assert.equal(params.threadId, dupId);
        // Real codex app-server thread/read resolves to the rotated rollout and may report
        // session_meta creation timestamp as updatedAt.
        return {
          thread: {
            ...base,
            id: dupId,
            path: rotatedPath,
            updatedAt: 1_797_465_660,
            preview: 'authoritative-rotated',
            status: { type: 'notLoaded' },
          },
        };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  const adapter = createCodexAdapter({ home, rpc });
  const service = new PierService([{ source: home, adapter, label: 'Codex' }], () => true);
  const catalog = await service.localList('reconcile');

  assert.deepEqual(catalog.issues, []);
  assert.deepEqual(
    catalog.sessions.map((s) => s.nativeId),
    [dupId, otherId],
  );
  // Only the conflicting duplicate ID should trigger an authoritative thread/read lookup.
  assert.deepEqual(readThreadIds, [dupId]);

  const dupSession = catalog.sessions.find((s) => s.nativeId === dupId);
  assert.ok(dupSession);
  assert.equal(dupSession.title, 'authoritative-rotated');
  // Activity must come from the authoritative rotated rollout tail (idle), NOT the stale file (failed).
  assert.equal(dupSession.activity.state, 'idle');
  // UpdatedAt preserves the matched list candidate's mtime (1_797_465_900) rather than regressing.
  assert.equal(dupSession.updatedAt, new Date(1_797_465_900 * 1000).toISOString());
});

test('Codex list() deduplicates pagination overlap, omits vanished duplicates, and propagates real errors', async () => {
  const sharedPath = '/tmp/codex-shared-rollout.jsonl';
  const readCalls: string[] = [];
  const { adapter: overlapAdapter } = fixture((method, params) => {
    if (method === 'thread/list') {
      if (!params.cursor) {
        return {
          data: [
            {
              ...base,
              id: 'overlap-1',
              path: sharedPath,
              updatedAt: 1_700_000_100,
              status: { type: 'notLoaded' },
            },
          ],
          nextCursor: 'p2',
        };
      }
      return {
        data: [
          {
            ...base,
            id: 'overlap-1',
            path: sharedPath,
            updatedAt: 1_700_000_105,
            status: { type: 'active' },
          },
          { ...base, id: 'page2-only', path: null, updatedAt: 1_700_000_050 },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/read') {
      readCalls.push(String(params.threadId));
      return { thread: base };
    }
    throw new Error(method);
  });

  const overlapList = await overlapAdapter.list();
  assert.deepEqual(
    overlapList.map((s) => s.nativeId),
    ['overlap-1', 'page2-only'],
  );
  assert.equal(overlapList[0].activity?.state, 'running');
  assert.equal(overlapList[0].updatedAt, new Date(1_700_000_105 * 1000).toISOString());
  assert.deepEqual(readCalls, []);

  // Vanished duplicate (session_not_found during thread/read) is omitted cleanly.
  const { adapter: vanishedAdapter } = fixture((method) => {
    if (method === 'thread/list') {
      return {
        data: [
          { ...base, id: 'vanished', path: '/tmp/a.jsonl' },
          { ...base, id: 'vanished', path: '/tmp/b.jsonl' },
          { ...base, id: 'alive', path: '/tmp/c.jsonl' },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/read') {
      throw new PierError('session_not_found', '没有找到这段 Codex 会话。', 404);
    }
    throw new Error(method);
  });
  assert.deepEqual(
    (await vanishedAdapter.list()).map((s) => s.nativeId),
    ['alive'],
  );

  // Real transport/protocol errors during conflict resolution must propagate honestly.
  const { adapter: brokenAdapter } = fixture((method) => {
    if (method === 'thread/list') {
      return {
        data: [
          { ...base, id: 'broken', path: '/tmp/a.jsonl' },
          { ...base, id: 'broken', path: '/tmp/b.jsonl' },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/read') {
      throw new PierError('codex_rpc', 'Codex thread/read failed', 502);
    }
    throw new Error(method);
  });
  await assert.rejects(() => brokenAdapter.list(), { code: 'codex_rpc', status: 502 });
});

test('Codex canFork is explicit for systemError recovery and fail-closed on structural gaps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-fork-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const systemError = { ...base, cwd: dir, status: { type: 'systemError' } };
  const readWith = (thread: typeof base | Record<string, unknown>) =>
    fixture((method) => {
      if (method === 'thread/read') return { thread };
      if (method === 'thread/loaded/list') return { data: ['one'] };
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(method);
    }).adapter;

  const recovered = await readWith(systemError).read('one');
  assert.equal(recovered.access.mode, 'read-only');
  assert.equal(recovered.canFork, true);

  const missingCwd = await readWith({ ...systemError, cwd: join(dir, 'missing') }).read('one');
  assert.equal(missingCwd.canFork, false);

  const emptyHistory = await readWith({ ...systemError, turns: [] }).read('one');
  assert.equal(emptyHistory.canFork, false);

  const parentManaged = await readWith({ ...base, cwd: dir, parentThreadId: 'parent' }).read('one');
  assert.equal(parentManaged.access.mode, 'read-only');
  assert.equal(parentManaged.canFork, false);

  const foreignContext = await readWith({
    ...systemError,
    modelProvider: 'some-foreign-provider',
  }).read('one');
  assert.equal(foreignContext.access.mode, 'read-only');
  assert.equal(foreignContext.canFork, false);

  const healthy = await readWith({ ...base, cwd: dir }).read('one');
  assert.deepEqual(healthy.access, { mode: 'reply' });
  assert.equal(healthy.canFork, true);
});

test(
  'Codex canFork stays open for a notLoaded thread held by a live writer',
  { skip: !['linux', 'darwin'].includes(process.platform), timeout: 15_000 },
  async (t) => {
    const { spawn } = await import('node:child_process');
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-writer-fork-'));
    const dir = join(home, 'project');
    const locks = join(home, 'thread-writer-locks');
    await mkdir(dir, { recursive: true });
    await mkdir(locks, { recursive: true });
    const lock = join(locks, 'one.lock');
    await writeFile(lock, '');
    const proc =
      process.platform === 'darwin'
        ? spawn(
            '/usr/bin/perl',
            [
              '-e',
              'use Fcntl qw(:flock); open my $f, "<", $ARGV[0] or die $!; flock($f, LOCK_EX) or die $!; $|=1; print "ready"; while (<STDIN>) {}',
              lock,
            ],
            { stdio: ['pipe', 'pipe', 'ignore'] },
          )
        : spawn('flock', ['--exclusive', lock, 'sh', '-c', 'printf ready; cat >/dev/null'], {
            stdio: ['pipe', 'pipe', 'ignore'],
          });
    await new Promise<void>((resolve, reject) => {
      proc.stdout?.once('data', () => resolve());
      proc.on('error', reject);
    });
    t.after(async () => {
      proc.stdin?.end();
      proc.kill();
      await rm(home, { recursive: true, force: true });
    });
    const thread = { ...base, cwd: dir, status: { type: 'notLoaded' } };
    const rpc: CodexRpc = {
      async request(method, params) {
        return (
          paginatedFixture(method, params, thread) ??
          (method === 'thread/read' ? { thread } : { data: ['one'] })
        );
      },
      observe() {
        return () => {};
      },
    };
    const detail = await createCodexAdapter({ home, rpc }).read('one');
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(detail.canFork, true);
  },
);

test('a fresh reader binds empty active outputs using exact item order across two steers', async () => {
  const user = (id: string) => ({
    type: 'userMessage',
    id,
    clientId: 'client-' + id,
    content: [
      { type: 'text', text: 'same' },
      { type: 'image', url: 'data:image/png;base64,eA==' },
    ],
  });
  const agent = (id: string) => ({ type: 'agentMessage', id, text: '' });
  const thread = {
    ...base,
    status: { type: 'active', activeFlags: [] },
    turns: [
      {
        ...base.turns[0],
        status: 'inProgress',
        items: [agent('before'), user('u1'), agent('old'), user('u2'), agent('new')],
      },
    ],
  };
  const { adapter } = fixture((method) =>
    method === 'thread/loaded/list' ? { data: ['one'], nextCursor: null } : { thread },
  );
  const detail = await adapter.read('one');
  assert.deepEqual(detail.turns?.[0].liveInputs, [
    { itemId: 'old', inputId: 'client-u1' },
    { itemId: 'new', inputId: 'client-u2' },
  ]);
  assert.deepEqual(
    detail.messages.filter((m) => m.role === 'user').map((m) => m.sourceMessageId),
    ['client-u1', 'client-u1', 'client-u2', 'client-u2'],
  );
});

test('Codex reconcile list keeps authoritative state-DB cwd/updatedAt and DB-only threads while including unindexed disk threads', async () => {
  const { adapter } = fixture((method, params) => {
    if (method !== 'thread/list') throw new Error(`Unexpected RPC: ${method}`);
    if (params.useStateDbOnly) {
      return {
        data: [
          {
            ...base,
            id: 'migrated',
            cwd: '/workspace/worktrees/feature-a',
            updatedAt: 1_795_000_010,
            preview: 'Migrated thread',
          },
          {
            ...base,
            id: 'db-only',
            cwd: '/workspace/main',
            updatedAt: 1_795_000_020,
            preview: 'Paginated DB-only thread',
          },
        ],
        nextCursor: null,
      };
    }
    return {
      data: [
        {
          ...base,
          id: 'migrated',
          cwd: '/workspace/original-stale',
          updatedAt: 1_795_000_009,
          preview: 'Migrated thread',
        },
        {
          ...base,
          id: 'disk-only',
          cwd: '/workspace/legacy',
          updatedAt: 1_794_000_000,
          preview: 'Unindexed disk thread',
        },
      ],
      nextCursor: null,
    };
  });

  const indexed = await adapter.list(undefined, 'indexed');
  const reconciled = await adapter.list(undefined, 'reconcile');
  const indexedById = new Map(indexed.map((s) => [s.nativeId, s]));
  const reconciledById = new Map(reconciled.map((s) => [s.nativeId, s]));

  assert.deepEqual([...reconciledById.keys()].sort(), ['db-only', 'disk-only', 'migrated']);
  // Shared entries must be byte-for-byte identical between indexed and reconcile scans.
  assert.deepEqual(reconciledById.get('migrated'), indexedById.get('migrated'));
  assert.deepEqual(reconciledById.get('db-only'), indexedById.get('db-only'));
  assert.equal(reconciledById.get('migrated')?.cwd, '/workspace/worktrees/feature-a');
  assert.equal(reconciledById.get('disk-only')?.cwd, '/workspace/legacy');
});

test('Codex reconcile falls back to state-DB with catalog_partial warning, stops extra pages, enforces post-settle cooldown, and recovers after cooldown', async () => {
  let diskPage1Calls = 0;
  let diskPage2Calls = 0;
  let indexedCalls = 0;
  let releaseFirstDisk!: (value: unknown) => void;
  const adapter = createCodexAdapter({
    diskReconcileBudgetMs: 30,
    diskReconcileCooldownMs: 80,
    rpc: {
      async request(method, params) {
        if (method !== 'thread/list') throw new Error(`Unexpected RPC: ${method}`);
        if (params.useStateDbOnly) {
          indexedCalls += 1;
          return {
            data: [{ ...base, id: 'db-1', cwd: '/workspace/db', preview: 'Indexed thread' }],
            nextCursor: null,
          };
        }
        if (params.cursor === 'page-2') {
          diskPage2Calls += 1;
          return { data: [], nextCursor: null };
        }
        diskPage1Calls += 1;
        if (diskPage1Calls === 1) {
          return new Promise((resolve) => {
            releaseFirstDisk = resolve;
          });
        }
        return {
          data: [{ ...base, id: 'disk-only', cwd: '/workspace/legacy', preview: 'Disk thread' }],
          nextCursor: null,
        };
      },
    },
  });

  // 1. First reconcile hits disk budget, returns authoritative state-DB threads, and reports catalog_partial warning.
  const issues1: PierError[] = [];
  const first = await adapter.list((issue) => issues1.push(issue), 'reconcile');
  assert.deepEqual(
    first.map((s) => s.nativeId),
    ['db-1'],
  );
  assert.equal(diskPage1Calls, 1);
  assert.equal(indexedCalls, 1);
  assert.equal(issues1.length, 1);
  assert.equal(issues1[0].code, 'catalog_partial');
  assert.equal(issues1[0].severity, 'warning');

  // Release page 1 with a nextCursor after timeout: abandoned walk must NOT request page 2.
  releaseFirstDisk({
    data: [{ ...base, id: 'stale-disk', cwd: '/workspace/stale', preview: 'Stale thread' }],
    nextCursor: 'page-2',
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(diskPage2Calls, 0);

  // 2. Second reconcile AFTER first walk settled, still inside cooldown: skips disk walk and still reports catalog_partial.
  const issues2: PierError[] = [];
  const second = await adapter.list((issue) => issues2.push(issue), 'reconcile');
  assert.deepEqual(
    second.map((s) => s.nativeId),
    ['db-1'],
  );
  assert.equal(diskPage1Calls, 1);
  assert.equal(indexedCalls, 2);
  assert.equal(issues2.length, 1);
  assert.equal(issues2[0].code, 'catalog_partial');

  // 3. After cooldown expires, a fast disk walk succeeds completely with no catalog_partial warning.
  await new Promise((resolve) => setTimeout(resolve, 85));
  const issues3: PierError[] = [];
  const third = await adapter.list((issue) => issues3.push(issue), 'reconcile');
  assert.deepEqual(third.map((s) => s.nativeId).sort(), ['db-1', 'disk-only']);
  assert.equal(diskPage1Calls, 2);
  assert.equal(indexedCalls, 3);
  assert.equal(issues3.length, 0);
  await adapter.close?.();
});

test('Codex reconcile shares one in-flight disk walk across concurrent callers and handles fast errors, late rejections, and budget=0', async () => {
  // Concurrent reconcile calls before budget expires must share a single disk walk.
  let sharedDiskCalls = 0;
  let releaseShared!: (value: unknown) => void;
  const sharedAdapter = createCodexAdapter({
    diskReconcileBudgetMs: 500,
    rpc: {
      async request(method, params) {
        if (method !== 'thread/list') throw new Error(`Unexpected RPC: ${method}`);
        if (params.useStateDbOnly) {
          return { data: [{ ...base, id: 'db-shared' }], nextCursor: null };
        }
        sharedDiskCalls += 1;
        return new Promise((resolve) => {
          releaseShared = resolve;
        });
      },
    },
  });
  const sharedIssues: PierError[] = [];
  const p1 = sharedAdapter.list((issue) => sharedIssues.push(issue), 'reconcile');
  const p2 = sharedAdapter.list((issue) => sharedIssues.push(issue), 'reconcile');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sharedDiskCalls, 1);
  releaseShared({ data: [{ ...base, id: 'disk-shared' }], nextCursor: null });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1.map((s) => s.nativeId).sort(), ['db-shared', 'disk-shared']);
  assert.deepEqual(r2.map((s) => s.nativeId).sort(), ['db-shared', 'disk-shared']);
  assert.equal(sharedIssues.length, 0);
  await sharedAdapter.close?.();

  // Fast error before budget expires must still propagate.
  const failingAdapter = createCodexAdapter({
    diskReconcileBudgetMs: 500,
    rpc: {
      async request(method, params) {
        if (method === 'thread/list' && !params.useStateDbOnly) {
          throw new PierError('codex_disconnected', 'disconnected', 503);
        }
        return { data: [], nextCursor: null };
      },
    },
  });
  await assert.rejects(
    () => failingAdapter.list(undefined, 'reconcile'),
    (error: unknown) => error instanceof PierError && error.code === 'codex_disconnected',
  );
  await failingAdapter.close?.();

  // Late rejection after budget timeout must not escape as an unhandled rejection.
  let rejectLate!: (error: unknown) => void;
  const lateFailAdapter = createCodexAdapter({
    diskReconcileBudgetMs: 20,
    diskReconcileCooldownMs: 60_000,
    rpc: {
      async request(method, params) {
        if (method === 'thread/list' && params.useStateDbOnly) {
          return { data: [{ ...base, id: 'db-live' }], nextCursor: null };
        }
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      },
    },
  });
  const liveIssues: PierError[] = [];
  const live = await lateFailAdapter.list((issue) => liveIssues.push(issue), 'reconcile');
  assert.deepEqual(
    live.map((s) => s.nativeId),
    ['db-live'],
  );
  assert.equal(liveIssues[0]?.code, 'catalog_partial');
  rejectLate(new Error('late disk failure'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await lateFailAdapter.close?.();

  // diskReconcileBudgetMs = 0 skips disk walk completely and reports catalog_partial warning.
  let diskWalkCount = 0;
  const indexedOnlyAdapter = createCodexAdapter({
    diskReconcileBudgetMs: 0,
    rpc: {
      async request(method, params) {
        if (method !== 'thread/list') throw new Error(`Unexpected RPC: ${method}`);
        if (!params.useStateDbOnly) diskWalkCount += 1;
        return { data: [{ ...base, id: 'db-fast' }], nextCursor: null };
      },
    },
  });
  const budgetZeroIssues: PierError[] = [];
  const fast = await indexedOnlyAdapter.list((issue) => budgetZeroIssues.push(issue), 'reconcile');
  assert.deepEqual(
    fast.map((s) => s.nativeId),
    ['db-fast'],
  );
  assert.equal(diskWalkCount, 0);
  assert.equal(budgetZeroIssues.length, 1);
  assert.equal(budgetZeroIssues[0].code, 'catalog_partial');
  assert.equal(budgetZeroIssues[0].severity, 'warning');
  await indexedOnlyAdapter.close?.();
});

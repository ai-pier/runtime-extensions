import { strict as assert } from 'node:assert';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { liveApproval, observeApprovals } from '../src/approvals.ts';
import { createCodexAdapter } from '../src/index.ts';
import type { CodexRpc } from '../src/index.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const baseThread = {
  id: 'one',
  cwd: '/example',
  updatedAt: 1_700_000_000,
  preview: 'example',
  status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  historyMode: 'paginated' as const,
  turns: [
    {
      id: 'turn-active',
      status: 'inProgress',
      itemsView: 'full' as const,
      items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'run task' }] }],
    },
  ],
};

test('Codex exposes canFork and interruptibleTurnId across waitingOnApproval, waitingOnUserInput, notAttached, unconfirmed turn, and systemError', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-deadlock-escape-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cases = [
    {
      name: 'waitingOnApproval (owned)',
      thread: {
        ...baseThread,
        cwd: dir,
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      },
      loaded: ['one'],
      expectCanFork: true,
      expectInterruptible: 'turn-active',
    },
    {
      name: 'waitingOnUserInput (owned)',
      thread: {
        ...baseThread,
        cwd: dir,
        status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
      },
      loaded: ['one'],
      expectCanFork: true,
      expectInterruptible: 'turn-active',
    },
    {
      name: 'notAttached (active but owned by another process)',
      thread: {
        ...baseThread,
        cwd: dir,
        status: { type: 'active', activeFlags: ['waitingOnApproval'] },
      },
      loaded: [] as string[],
      expectCanFork: true,
      expectInterruptible: undefined,
    },
    {
      name: 'unconfirmed turn (active with no inProgress turn yet)',
      thread: {
        ...baseThread,
        cwd: dir,
        status: { type: 'active', activeFlags: [] },
        turns: [
          {
            id: 'turn-prev',
            status: 'completed',
            itemsView: 'full' as const,
            items: [{ id: 'u0', type: 'userMessage', content: [{ type: 'text', text: 'prev' }] }],
          },
        ],
      },
      loaded: ['one'],
      expectCanFork: true,
      expectInterruptible: undefined,
    },
    {
      name: 'systemError',
      thread: {
        ...baseThread,
        cwd: dir,
        status: { type: 'systemError' },
      },
      loaded: ['one'],
      expectCanFork: true,
      expectInterruptible: undefined,
    },
  ];

  for (const scenario of cases) {
    const interrupts: Array<{ threadId: unknown; turnId: unknown }> = [];
    const forks: Array<{ threadId: unknown; cwd: unknown }> = [];
    const forkedThread = {
      ...baseThread,
      id: 'forked-escape',
      cwd: dir,
      status: { type: 'idle' },
    };
    const rpc: CodexRpc = {
      async request(method, params) {
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          return paginatedFixture(method, params, scenario.thread);
        }
        if (method === 'thread/read') return { thread: scenario.thread };
        if (method === 'thread/loaded/list') return { data: scenario.loaded, nextCursor: null };
        if (method === 'turn/interrupt') {
          interrupts.push({ threadId: params.threadId, turnId: params.turnId });
          return {};
        }
        if (method === 'thread/fork') {
          forks.push({ threadId: params.threadId, cwd: params.cwd });
          return { thread: forkedThread };
        }
        throw new Error(`Unexpected RPC method in ${scenario.name}: ${method}`);
      },
      observe() {
        return () => {};
      },
    };
    const adapter = createCodexAdapter({ rpc });
    const detail = await adapter.read('one');
    assert.equal(detail.access.mode, 'read-only', scenario.name);
    assert.equal(detail.canFork, scenario.expectCanFork, scenario.name);
    assert.equal(detail.interruptibleTurnId, scenario.expectInterruptible, scenario.name);

    // Fork escape must succeed even while original thread is stalled.
    const receipt = await adapter.fork!('one', {});
    assert.equal(receipt.nativeId, 'forked-escape', scenario.name);
    assert.deepEqual(forks, [{ threadId: 'one', cwd: dir }], scenario.name);

    if (scenario.expectInterruptible) {
      await adapter.interrupt!('one', scenario.expectInterruptible);
      assert.deepEqual(
        interrupts,
        [{ threadId: 'one', turnId: scenario.expectInterruptible }],
        scenario.name,
      );
    } else {
      await assert.rejects(adapter.interrupt!('one', 'turn-active'), { code: 'turn_changed' });
    }
  }
});

test('Codex parses permissions, MCP elicitation, extended command/network approvals, empty fileChange, legacy approvals, and missing startedAtMs without dropping to []', async () => {
  let emit!: (frame: unknown) => void;
  const responses: Array<{ id: string | number; result: unknown }> = [];
  const rpc: CodexRpc = {
    observe(listener) {
      emit = listener;
      return () => {};
    },
    async request(method) {
      throw new Error(`Unexpected request: ${method}`);
    },
    async respond(id, result) {
      responses.push({ id, result });
    },
  };
  observeApprovals(rpc);
  const thread = { ...baseThread, historyMode: undefined };

  // 1. item/permissions/requestApproval -> accept grants requested profile for turn, decline grants empty profile
  emit({
    id: 'perm-1',
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'item-perm',
      environmentId: null,
      startedAtMs: 1_700_000_001,
      cwd: '/workspace/app',
      reason: 'Need write access to build output and network fetch',
      permissions: {
        network: { enabled: true },
        fileSystem: { read: ['/etc/hosts'], write: ['/workspace/dist'] },
      },
    },
  });
  let cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Codex 请求额外权限');
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  assert.match(cards[0].description, /\/workspace\/app/);
  assert.match(cards[0].description, /申请网络访问权限/);
  assert.match(cards[0].description, /\/workspace\/dist/);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'accept' });
  assert.deepEqual(responses.at(-1), {
    id: 'perm-1',
    result: {
      permissions: {
        network: { enabled: true },
        fileSystem: { read: ['/etc/hosts'], write: ['/workspace/dist'] },
      },
      scope: 'turn',
    },
  });

  // Permissions with unrecognized extra key fail closed on accept but stay visible with safe decline
  emit({
    id: 'perm-2',
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'item-perm-2',
      cwd: '/workspace/app',
      reason: 'Future permission scope',
      permissions: { network: null, fileSystem: null, hardwareAccess: true },
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].choices, ['decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'perm-2',
    result: { permissions: {}, scope: 'turn' },
  });

  // 2. mcpServer/elicitation/request -> visible card with safe decline wire response
  emit({
    id: 'mcp-1',
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'one',
      turnId: null,
      serverName: 'docs-mcp',
      environmentId: null,
      mode: 'url',
      message: 'Please authorize docs access',
      url: 'https://example.com/oauth',
      elicitationId: 'elicit-9',
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /docs-mcp/);
  assert.match(cards[0].description, /Please authorize docs access/);
  assert.match(cards[0].description, /https:\/\/example\.com\/oauth/);
  assert.deepEqual(cards[0].choices, ['decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'mcp-1',
    result: { action: 'decline', content: null, _meta: null },
  });

  // 3. Command approval with additionalPermissions, networkApprovalContext, missing startedAtMs, and only 'cancel' in availableDecisions
  emit({
    id: 'cmd-net',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'cmd-1',
      command: 'curl https://api.example.com',
      cwd: '/workspace/app',
      networkApprovalContext: { host: 'api.example.com', protocol: 'https' },
      additionalPermissions: { network: { enabled: true }, fileSystem: null },
      availableDecisions: [
        { applyNetworkPolicyAmendment: { network_policy_amendment: {} } },
        'cancel',
      ],
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Codex 请求网络访问权限');
  assert.match(cards[0].description, /https:\/\/api\.example\.com/);
  assert.match(cards[0].description, /申请网络访问权限/);
  assert.deepEqual(cards[0].choices, ['decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'cmd-net',
    result: { decision: 'cancel' },
  });

  // Command approval with zero compatible choices still renders informative card instead of []
  emit({
    id: 'cmd-policy-only',
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'cmd-2',
      kind: 'writeStdin',
      command: 'interactive-tool',
      availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } }],
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Codex 请求向终端发送输入');
  assert.deepEqual(cards[0].choices, []);
  await assert.rejects(liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' }), {
    code: 'approval_stale',
  });
  emit({
    method: 'serverRequest/resolved',
    params: { threadId: 'one', requestId: 'cmd-policy-only' },
  });

  // 4. item/fileChange/requestApproval without grantRoot/changes and without startedAtMs still renders card
  emit({
    id: 'fc-empty',
    method: 'item/fileChange/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'missing-item',
      reason: 'Apply pending edits',
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Codex 请求修改文件');
  assert.match(cards[0].description, /Apply pending edits/);
  assert.deepEqual(cards[0].choices, ['decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), { id: 'fc-empty', result: { decision: 'decline' } });

  // 5. Legacy execCommandApproval and applyPatchApproval
  emit({
    id: 'legacy-exec',
    method: 'execCommandApproval',
    params: {
      conversationId: 'one',
      callId: 'call-1',
      command: ['git', 'status'],
      cwd: '/workspace/app',
      reason: 'Inspect repository state',
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, /git status/);
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'accept' });
  assert.deepEqual(responses.at(-1), { id: 'legacy-exec', result: { decision: 'approved' } });

  emit({
    id: 'legacy-patch',
    method: 'applyPatchApproval',
    params: {
      conversationId: 'one',
      callId: 'call-2',
      fileChanges: { 'src/a.ts': { type: 'update', unified_diff: '+export const ok = true;' } },
      reason: 'Update source file',
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, /src\/a\.ts/);
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'legacy-patch',
    result: { decision: { denied: { rejection: 'Declined by user.' } } },
  });
});

test('Codex reports structured diagnostics when proxyPool misses an approval owner or cache is empty, while keeping Fork open', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const events: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.codex.approval', onDiag);
  t.after(() => unsubscribe('ai-pier.codex.approval', onDiag));

  const proxyThread = {
    ...baseThread,
    id: 'proxy-thread-1',
    cwd: dir,
    modelProvider: 'proxy-gw',
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  };
  const forkedThread = {
    ...proxyThread,
    id: 'proxy-forked-2',
    status: { type: 'idle' },
  };

  const nativeRpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, proxyThread);
      }
      if (method === 'thread/read') return { thread: proxyThread };
      if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(`Unexpected native RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
    async respond() {},
  };

  const proxyRpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, proxyThread);
      }
      if (method === 'thread/read') return { thread: proxyThread };
      if (method === 'thread/loaded/list') return { data: ['proxy-thread-1'], nextCursor: null };
      if (method === 'config/read') return { config: { model_provider: 'proxy-gw' } };
      if (method === 'thread/fork') return { thread: forkedThread };
      throw new Error(`Unexpected proxy RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
    async respond() {},
  };

  const assigned = new Map<string, string>([['proxy-thread-1', 'proxy-gw']]);
  const adapter = createCodexAdapter({
    home: dir,
    rpc: nativeRpc,
    proxyRpc: () => proxyRpc,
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
  t.after(() => adapter.close?.());

  // 1. Cold proxy session (proxyPool empty) -> diagnostic emitted, canFork stays true, and fork succeeds
  const coldDetail = await adapter.read('proxy-thread-1');
  assert.equal(coldDetail.canFork, true);
  assert.equal(coldDetail.canReview, false);
  assert.deepEqual(await adapter.inspectApprovals!('proxy-thread-1'), []);
  assert.ok(
    events.some(
      (e) =>
        e.stage === 'detail' &&
        e.outcome === 'missing_proxy_owner' &&
        e.threadId === 'proxy-thread-1' &&
        e.providerId === 'proxy-gw',
    ),
  );
  assert.ok(
    events.some(
      (e) =>
        e.stage === 'inspect' &&
        e.outcome === 'missing_proxy_owner' &&
        e.threadId === 'proxy-thread-1' &&
        e.providerId === 'proxy-gw',
    ),
  );

  // Fork warms proxyPool and creates a clean escaped thread
  const forked = await adapter.fork!('proxy-thread-1', {});
  assert.equal(forked.nativeId, 'proxy-forked-2');

  // 2. Warm proxyPool with empty outstandingApprovals cache -> diagnostic emitted cleanly
  events.length = 0;
  assert.deepEqual(await adapter.inspectApprovals!('proxy-thread-1'), []);
  assert.ok(
    events.some(
      (e) =>
        e.stage === 'inspect' &&
        e.outcome === 'empty_approval_cache' &&
        e.threadId === 'proxy-thread-1' &&
        e.providerId === 'proxy-gw' &&
        e.hasCache === true &&
        e.cacheSize === 0,
    ),
  );
});

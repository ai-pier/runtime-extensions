import { strict as assert } from 'node:assert';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

  // 1. item/permissions/requestApproval -> single source of truth: every granted field (including globScanMaxDepth) is displayed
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
        fileSystem: {
          read: ['/etc/hosts'],
          write: ['/workspace/dist'],
          globScanMaxDepth: 4,
          entries: [{ path: { type: 'glob_pattern', pattern: '*.ts' }, access: 'read' }],
        },
      },
    },
  });
  let cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Codex 请求额外权限');
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  assert.match(cards[0].description, /\/workspace\/app/);
  assert.match(cards[0].description, /申请网络访问权限/);
  assert.match(cards[0].description, /\/etc\/hosts/);
  assert.match(cards[0].description, /\/workspace\/dist/);
  assert.match(cards[0].description, /文件搜索最大深度：4/);
  assert.match(cards[0].description, /read:glob:\*\.ts/);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'accept' });
  assert.deepEqual(responses.at(-1), {
    id: 'perm-1',
    result: {
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: ['/etc/hosts'],
          write: ['/workspace/dist'],
          globScanMaxDepth: 4,
          entries: [{ path: { type: 'glob_pattern', pattern: '*.ts' }, access: 'read' }],
        },
      },
      scope: 'turn',
    },
  });

  // Permissions with valid allowlisted special path kind ('project_roots') succeeds
  emit({
    id: 'perm-special-ok',
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'item-perm-special-ok',
      cwd: '/workspace/app',
      permissions: {
        network: null,
        fileSystem: {
          read: null,
          write: null,
          entries: [
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: 'dist' } },
              access: 'write',
            },
          ],
        },
      },
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  assert.match(cards[0].description, /write:project_roots\/dist/);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'accept' });
  assert.deepEqual(responses.at(-1), {
    id: 'perm-special-ok',
    result: {
      permissions: {
        fileSystem: {
          read: null,
          write: null,
          entries: [
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: 'dist' } },
              access: 'write',
            },
          ],
        },
      },
      scope: 'turn',
    },
  });

  // Permissions with non-allowlisted special.value.kind ('unknown' / future kind) or unknown top-level param fail closed
  for (const [id, params] of [
    [
      'perm-special-unknown',
      {
        threadId: 'one',
        turnId: 'turn-active',
        itemId: 'item-perm-special-unknown',
        cwd: '/workspace/app',
        permissions: {
          network: null,
          fileSystem: {
            read: null,
            write: null,
            entries: [
              {
                path: { type: 'special', value: { kind: 'unknown', path: '/etc' } },
                access: 'read',
              },
            ],
          },
        },
      },
    ],
    [
      'perm-top-unknown',
      {
        threadId: 'one',
        turnId: 'turn-active',
        itemId: 'item-perm-top-unknown',
        cwd: '/workspace/app',
        scopeOverride: 'session',
        permissions: { network: { enabled: true }, fileSystem: null },
      },
    ],
  ] as const) {
    emit({ id, method: 'item/permissions/requestApproval', params });
    cards = await liveApproval(rpc, thread);
    assert.equal(cards.length, 1, id);
    assert.deepEqual(cards[0].choices, ['decline'], id);
    await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
    assert.deepEqual(responses.at(-1), { id, result: { permissions: {}, scope: 'turn' } });
  }

  // Permissions with unrecognized extra key or unknown entry access fail closed on accept but stay visible with safe decline
  emit({
    id: 'perm-2',
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 'one',
      turnId: 'turn-active',
      itemId: 'item-perm-2',
      cwd: '/workspace/app',
      reason: 'Future permission scope',
      permissions: {
        network: null,
        fileSystem: {
          read: null,
          write: ['/tmp/ok'],
          entries: [{ path: { type: 'path', path: '/dev/gpu' }, access: 'execute' }],
        },
        hardwareAccess: true,
      },
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, /hardwareAccess/);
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

  // 4. item/fileChange/requestApproval: semantic add/delete/update+move_path rendering and fail-closed unknown kind
  const richFileThread = {
    ...thread,
    turns: [
      {
        id: 'turn-active',
        status: 'inProgress',
        items: [
          {
            id: 'fc-rich-item',
            type: 'fileChange',
            changes: [
              { path: 'src/new.ts', kind: { type: 'add' }, diff: '+export const a = 1;' },
              { path: 'src/old.ts', kind: { type: 'delete' }, diff: '-export const b = 2;' },
              {
                path: 'src/before.ts',
                kind: { type: 'update', move_path: 'src/after.ts' },
                diff: '@@ -1 +1 @@\n-old\n+new',
              },
            ],
          },
          {
            id: 'fc-unknown-item',
            type: 'fileChange',
            changes: [{ path: 'bin/run.sh', kind: { type: 'chmod', mode: '0777' }, diff: '' }],
          },
          {
            id: 'fc-bad-diff-item',
            type: 'fileChange',
            changes: [
              {
                path: 'src/a.ts',
                kind: { type: 'update', move_path: 42 },
                diff: { lines: ['+1'] },
              },
            ],
          },
        ],
      },
    ],
  };
  emit({
    id: 'fc-rich',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'one', turnId: 'turn-active', itemId: 'fc-rich-item' },
  });
  cards = await liveApproval(rpc, richFileThread);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  assert.match(cards[0].description, /新增文件：src\/new\.ts/);
  assert.match(cards[0].description, /删除文件：src\/old\.ts/);
  assert.match(cards[0].description, /更新并移动文件：src\/before\.ts -> src\/after\.ts/);
  await liveApproval(rpc, richFileThread, { key: cards[0].key, choice: 'accept' });
  assert.deepEqual(responses.at(-1), { id: 'fc-rich', result: { decision: 'accept' } });

  emit({
    id: 'fc-unknown',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'one', turnId: 'turn-active', itemId: 'fc-unknown-item' },
  });
  cards = await liveApproval(rpc, richFileThread);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].choices, ['decline']);
  assert.match(cards[0].description, /未知变更操作\(chmod\)：bin\/run\.sh/);
  await liveApproval(rpc, richFileThread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), { id: 'fc-unknown', result: { decision: 'decline' } });

  // Non-string diff/move_path or unknown top-level param on item/fileChange/requestApproval fail closed
  for (const [id, params] of [
    ['fc-bad-diff', { threadId: 'one', turnId: 'turn-active', itemId: 'fc-bad-diff-item' }],
    [
      'fc-top-unknown',
      {
        threadId: 'one',
        turnId: 'turn-active',
        itemId: 'fc-rich-item',
        escalationPolicy: 'session',
      },
    ],
  ] as const) {
    emit({ id, method: 'item/fileChange/requestApproval', params });
    cards = await liveApproval(rpc, richFileThread);
    assert.equal(cards.length, 1, id);
    assert.deepEqual(cards[0].choices, ['decline'], id);
    await liveApproval(rpc, richFileThread, { key: cards[0].key, choice: 'decline' });
    assert.deepEqual(responses.at(-1), { id, result: { decision: 'decline' } });
  }

  // item/fileChange/requestApproval without grantRoot/changes and without startedAtMs still renders card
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

  // 5. Legacy execCommandApproval and applyPatchApproval (add/delete/update+move_path + fail-closed unknown type)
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
      fileChanges: {
        'src/added.ts': { type: 'add', content: 'export const added = true;' },
        'src/removed.ts': { type: 'delete', content: 'export const old = 1;' },
        'src/a.ts': {
          type: 'update',
          move_path: 'src/b.ts',
          unified_diff: '+export const ok = true;',
        },
      },
      reason: 'Update source files',
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, /新增文件：src\/added\.ts/);
  assert.match(cards[0].description, /export const added = true;/);
  assert.match(cards[0].description, /删除文件：src\/removed\.ts/);
  assert.match(cards[0].description, /更新并移动文件：src\/a\.ts -> src\/b\.ts/);
  assert.deepEqual(cards[0].choices, ['accept', 'decline']);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'legacy-patch',
    result: { decision: { denied: { rejection: 'Declined by user.' } } },
  });

  emit({
    id: 'legacy-patch-unknown',
    method: 'applyPatchApproval',
    params: {
      conversationId: 'one',
      callId: 'call-3',
      fileChanges: { 'link.txt': { type: 'symlink', target: '/etc/passwd' } },
    },
  });
  cards = await liveApproval(rpc, thread);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].choices, ['decline']);
  assert.match(cards[0].description, /未知变更操作\(symlink\)：link\.txt/);
  await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
  assert.deepEqual(responses.at(-1), {
    id: 'legacy-patch-unknown',
    result: { decision: { denied: { rejection: 'Declined by user.' } } },
  });

  // Legacy applyPatchApproval with non-string content/unified_diff/move_path or unknown top-level param fails closed
  for (const [id, params] of [
    [
      'legacy-patch-bad-content',
      {
        conversationId: 'one',
        callId: 'call-4',
        fileChanges: { 'src/bin.dat': { type: 'add', content: { base64: 'AAAA' } } },
      },
    ],
    [
      'legacy-patch-bad-update',
      {
        conversationId: 'one',
        callId: 'call-5',
        fileChanges: { 'src/a.ts': { type: 'update', unified_diff: 123, move_path: ['b.ts'] } },
      },
    ],
    [
      'legacy-patch-top-unknown',
      {
        conversationId: 'one',
        callId: 'call-6',
        fileChanges: { 'src/a.ts': { type: 'add', content: 'ok' } },
        extraGrant: '/etc',
      },
    ],
  ] as const) {
    emit({ id, method: 'applyPatchApproval', params });
    cards = await liveApproval(rpc, thread);
    assert.equal(cards.length, 1, id);
    assert.deepEqual(cards[0].choices, ['decline'], id);
    await liveApproval(rpc, thread, { key: cards[0].key, choice: 'decline' });
    assert.deepEqual(responses.at(-1), {
      id,
      result: { decision: { denied: { rejection: 'Declined by user.' } } },
    });
  }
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

  // 2. Warm proxyPool with empty outstandingApprovals cache -> canReview=false (never blank drawer), canFork=true, diagnostic emitted
  events.length = 0;
  const warmEmptyDetail = await adapter.read('proxy-thread-1');
  assert.equal(warmEmptyDetail.canReview, false);
  assert.equal(warmEmptyDetail.canFork, true);
  assert.equal(warmEmptyDetail.interruptibleTurnId, 'turn-active');
  assert.ok(
    events.some(
      (e) =>
        e.stage === 'detail' &&
        e.outcome === 'empty_approval_cache' &&
        e.threadId === 'proxy-thread-1' &&
        e.providerId === 'proxy-gw' &&
        e.hasCache === true &&
        e.cacheSize === 0,
    ),
  );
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

test('Codex canReview aligns with actual displayable approvals across fresh instance, live arrival, and withdrawn request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-can-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const events: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.codex.approval', onDiag);
  t.after(() => unsubscribe('ai-pier.codex.approval', onDiag));

  const waitingThread = { ...baseThread, cwd: dir };
  let emit!: (frame: unknown) => void;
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
    async respond() {},
  };

  const adapter = createCodexAdapter({ home: dir, rpc });
  t.after(() => adapter.close?.());

  // 1. Fresh instance without observed approval frame -> canReview=false, approvals omitted, canFork=true, interruptibleTurnId present
  const fresh = await adapter.read('one');
  assert.equal(fresh.canReview, false);
  assert.equal(fresh.approvals, undefined);
  assert.equal(fresh.canFork, true);
  assert.equal(fresh.interruptibleTurnId, 'turn-active');
  assert.ok(events.some((e) => e.stage === 'detail' && e.outcome === 'empty_approval_cache'));

  // 2. Live approval arrives -> canReview flips to true, detail.approvals projects the card directly, and inspectApprovals matches
  emit({
    id: 'req-live',
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'one', turnId: 'turn-active', itemId: 'c1', command: 'ls -la', cwd: dir },
  });
  const live = await adapter.read('one');
  assert.equal(live.canReview, true);
  assert.equal(live.approvals?.length, 1);
  assert.deepEqual(await adapter.inspectApprovals!('one'), live.approvals);

  // 3. Request withdrawn via serverRequest/resolved -> canReview flips back to false, approvals omitted, while canFork stays true
  events.length = 0;
  emit({ method: 'serverRequest/resolved', params: { threadId: 'one', requestId: 'req-live' } });
  const withdrawn = await adapter.read('one');
  assert.equal(withdrawn.canReview, false);
  assert.equal(withdrawn.approvals, undefined);
  assert.equal(withdrawn.canFork, true);
  assert.equal(withdrawn.interruptibleTurnId, 'turn-active');
  assert.ok(events.some((e) => e.stage === 'detail' && e.outcome === 'empty_approval_cache'));
});

test('Codex cold proxy nativeRoute supports history read, replyModels, permission config, and ordinary send while failing closed on removed/foreign providers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-cold-proxy-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const coldThread = {
    ...baseThread,
    id: 'proxy-cold-1',
    cwd: dir,
    path: join(dir, 'rollout.jsonl'),
    modelProvider: 'proxy-gw',
    model: 'proxy-gpt-5.4',
    status: { type: 'notLoaded' },
    turns: [
      {
        id: 't-1',
        status: 'completed',
        itemsView: 'full' as const,
        items: [
          { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'initial question' }] },
          { id: 'a-1', type: 'agentMessage', text: 'initial answer' },
        ],
      },
    ],
  };

  const nativeCalls: string[] = [];
  const proxyCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const nativeRpc: CodexRpc = {
    async request(method, params) {
      nativeCalls.push(method);
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, coldThread);
      }
      if (method === 'thread/read') return { thread: coldThread };
      if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(`Unexpected native RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
  };
  const proxyRpc: CodexRpc = {
    async request(method, params) {
      proxyCalls.push({ method, params });
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, coldThread);
      }
      if (method === 'thread/read') return { thread: coldThread };
      if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
      if (method === 'config/read') return { config: { model_provider: 'proxy-gw' } };
      if (method === 'thread/resume') {
        return { thread: { ...coldThread, status: { type: 'idle' } } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn-resumed-2' } };
      throw new Error(`Unexpected proxy RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
  };

  let providerListed = true;
  const assigned = new Map<string, string>([['proxy-cold-1', 'proxy-gw']]);
  const adapter = createCodexAdapter({
    home: dir,
    rpc: nativeRpc,
    proxyRpc: () => proxyRpc,
    providers: {
      list: () =>
        providerListed
          ? [
              {
                id: 'proxy-gw',
                label: 'Proxy GW',
                mode: 'proxy',
                wireApi: 'openai-responses',
                baseUrl: 'http://127.0.0.1:19999/v1',
                defaultModel: 'proxy-gpt-5.4',
                hasCredentials: true,
              },
            ]
          : [],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      models: async () => ({
        controls: { model: true, effort: false },
        models: [
          {
            id: 'proxy-gpt-5.4',
            name: 'Proxy GPT 5.4',
            isDefault: true,
            efforts: [],
            acceptsImages: true,
          },
        ],
      }),
      resolve: async () => ({
        profile: {
          id: 'proxy-gw',
          label: 'Proxy GW',
          mode: 'proxy',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19999/v1',
          defaultModel: 'proxy-gpt-5.4',
          hasCredentials: true,
        },
        apiKey: 'test-key',
      }),
    },
  });
  t.after(() => adapter.close?.());

  // 1. Cold read, replyModels, and setPermissionMode succeed without spawning proxy RPC
  const detail = await adapter.read('proxy-cold-1');
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.canFork, true);
  assert.equal(detail.resumesOnSend, true);
  assert.equal(detail.canConfigureReply, true);
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['initial question', 'initial answer'],
  );
  const catalog = await adapter.replyModels!('proxy-cold-1');
  assert.equal(catalog.models[0]?.id, 'proxy-gpt-5.4');
  await adapter.setPermissionMode!('proxy-cold-1', 'read-only');
  assert.equal((await adapter.read('proxy-cold-1')).replySelection?.permissionMode, 'read-only');
  assert.equal(proxyCalls.length, 0);

  // 2. Removed provider stays read-only for ordinary replies while keeping canFork open for target-provider escape
  providerListed = false;
  const removed = await adapter.read('proxy-cold-1');
  assert.equal(removed.access.mode, 'read-only');
  assert.equal(removed.canFork, true);
  await assert.rejects(adapter.replyModels!('proxy-cold-1'), {
    code: 'native_context_unavailable',
  });
  await assert.rejects(adapter.fork!('proxy-cold-1', {}), {
    code: 'native_context_unavailable',
  });

  // 3. Restored provider routes ordinary send() strictly to proxy RPC (never native)
  providerListed = true;
  const receipt = await adapter.send('proxy-cold-1', 'continue on proxy');
  assert.equal(receipt.turnId, 'turn-resumed-2');
  assert.ok(proxyCalls.some((c) => c.method === 'thread/resume'));
  assert.ok(proxyCalls.some((c) => c.method === 'turn/start'));
  assert.equal(nativeCalls.includes('turn/start'), false);
});

test(
  'Codex fails closed on unwritable workspace for writable Fork while still permitting explicit read-only Fork',
  { skip: process.getuid?.() === 0 || process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-codex-ro-cwd-'));
    t.after(async () => {
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });
    await chmod(dir, 0o555);

    const thread = { ...baseThread, cwd: dir, status: { type: 'idle' } };
    const forked = { ...thread, id: 'forked-ro' };
    const rpc: CodexRpc = {
      async request(method, params) {
        if (method === 'thread/turns/list' || method === 'thread/items/list') {
          return paginatedFixture(method, params, thread);
        }
        if (method === 'thread/read') return { thread };
        if (method === 'thread/loaded/list') return { data: ['one'], nextCursor: null };
        if (method === 'thread/fork') return { thread: forked };
        throw new Error(`Unexpected RPC: ${method}`);
      },
      observe() {
        return () => {};
      },
    };
    const adapter = createCodexAdapter({ rpc });
    const detail = await adapter.read('one');
    assert.equal(detail.canFork, true);
    await assert.rejects(adapter.fork!('one', {}), { code: 'invalid_directory', status: 409 });
    const roFork = await adapter.fork!('one', { settings: { permissionMode: 'read-only' } });
    assert.equal(roFork.nativeId, 'forked-ro');
  },
);

test('Codex foreignContext / removed proxy session permits explicit target-provider escape fork while failing closed on implicit same-provider fork', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-escape-fork-'));
  const work = join(home, 'work');
  const rolloutDir = join(home, 'sessions', '2026', '12', '25');
  await mkdir(work, { recursive: true });
  await mkdir(rolloutDir, { recursive: true });
  t.after(() => rm(home, { recursive: true, force: true }));

  const rolloutPath = join(rolloutDir, 'rollout-foreign-1.jsonl');
  await writeFile(
    rolloutPath,
    [
      JSON.stringify({
        timestamp: '2026-12-25T00:00:00Z',
        type: 'session_meta',
        payload: { id: 'foreign-1', cwd: work, model_provider: 'deleted-proxy' },
      }),
      JSON.stringify({
        timestamp: '2026-12-25T00:00:01Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'hello' },
      }),
    ].join('\n') + '\n',
  );

  const foreignThread = {
    ...baseThread,
    id: 'foreign-1',
    cwd: work,
    path: rolloutPath,
    modelProvider: 'deleted-proxy',
    status: { type: 'notLoaded' },
  };
  let forkedPath: string | undefined;
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/read') return { thread: foreignThread };
      if (method === 'thread/turns/list' || method === 'thread/items/list') {
        return paginatedFixture(method, params, foreignThread);
      }
      if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/fork') {
        forkedPath = (params as { path?: string } | undefined)?.path;
        return { thread: { ...foreignThread, id: 'escaped-native-1', modelProvider: 'openai' } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    observe() {
      return () => {};
    },
  };

  const adapter = createCodexAdapter({ home, rpc });
  const detail = await adapter.read('foreign-1');
  assert.equal(detail.access.mode, 'read-only');
  assert.equal(detail.canFork, true);

  await assert.rejects(adapter.fork!('foreign-1', {}), {
    code: 'native_context_unavailable',
    status: 409,
  });

  const escaped = await adapter.fork!('foreign-1', { settings: { provider: 'native' } });
  assert.equal(escaped.nativeId, 'escaped-native-1');
  assert.ok(forkedPath, 'escape fork should sanitize rollout for target provider');
});

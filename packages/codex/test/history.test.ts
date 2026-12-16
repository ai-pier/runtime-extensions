import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { selectExchanges } from '@ai-pier/core/timeline';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { history } from '../src/messages.ts';
import type { FullThread } from '../src/protocol.ts';
import { changes } from '../src/notifications.ts';
import type { NativeChange, SessionProviderResolver } from '@ai-pier/core';
import { paginatedFixture } from './pagination-fixture.ts';

const base: FullThread = {
  id: 'one',
  cwd: '/tmp',
  updatedAt: 1700000000,
  preview: 'mock',
  historyMode: 'paginated',
  status: { type: 'notLoaded' },
  turns: [],
};
test('projects native turn items with stable IDs, public reasoning, tool inputs/results and typed failure', () => {
  const items = [
    {
      type: 'userMessage',
      id: 'u',
      content: [
        { type: 'text', text: 'review' },
        { type: 'image', url: 'data:image/png;base64,hidden' },
      ],
    },
    {
      type: 'reasoning',
      id: 'r',
      summary: ['first paragraph', 'second paragraph'],
      content: ['internal'],
      encrypted_content: 'hidden',
    },
    {
      type: 'reasoning',
      id: 'r2',
      summary: [],
      content: ['internal'],
      encrypted_content: 'hidden',
    },
    {
      type: 'commandExecution',
      id: 'c',
      status: 'completed',
      command: 'pwd',
      cwd: '/tmp',
      durationMs: 62,
      exitCode: 0,
      aggregatedOutput: '/tmp',
    },
    {
      type: 'fileChange',
      id: 'f',
      status: 'completed',
      changes: [{ path: 'f.ts', kind: { type: 'update', move_path: 'next.ts' }, diff: '-a\n+b' }],
    },
    {
      type: 'dynamicToolCall',
      id: 'p',
      status: 'completed',
      tool: 'update_plan',
      arguments: { plan: [{ step: 'read', status: 'completed' }] },
    },
    {
      type: 'mcpToolCall',
      id: 'm',
      status: 'failed',
      server: 'fixture',
      tool: 'lookup',
      arguments: { key: 'v' },
      error: { message: 'boom' },
    },
    {
      type: 'collabAgentToolCall',
      id: 'sub',
      status: 'inProgress',
      tool: 'spawnAgent',
      receiverThreadIds: ['child'],
    },
    {
      type: 'dynamicToolCall',
      id: 'd',
      tool: 'media',
      contentItems: [
        { type: 'image', data: 'hidden' },
        { type: 'text', text: 'caption' },
      ],
    },
    {
      type: 'agentMessage',
      id: 'ask',
      delivery: 'async',
      text: '',
      questions: [{ title: 'Select one', options: ['one', 'two'] }],
    },
    { type: 'contextCompaction', id: 'cc' },
    { type: 'futureEvent', id: 'v' },
  ];
  const messages = history({
    ...base,
    turns: [{ id: 't', items, status: 'failed', error: { message: 'native failure' } }],
  });
  const find = (id: string) => messages.find((m) => m.id === 't/' + id)?.presentation;
  assert.equal(messages[0].text, 'review');
  assert.deepEqual(
    messages.filter((m) => m.role === 'user').map((m) => m.sourceMessageId),
    ['u', 'u'],
  );
  assert.equal(find('u/attachment/1')?.kind, 'attachment');
  assert.equal(messages.find((m) => m.id === 't/r')?.text, 'first paragraph\n\nsecond paragraph');
  assert.equal(
    messages.some((m) => m.id === 't/r2'),
    false,
  );
  const command = find('c');
  assert.ok(command?.kind === 'tool');
  assert.deepEqual(
    [command.callId, command.status, command.durationMs, command.exitCode, command.output],
    ['c', 'completed', 62, 0, '/tmp'],
  );
  const file = find('f');
  assert.ok(file?.kind === 'tool');
  assert.equal(file.changes?.[0].movePath, 'next.ts');
  assert.deepEqual(find('p'), { kind: 'plan', steps: [{ text: 'read', status: 'completed' }] });
  const mcp = find('m');
  assert.ok(mcp?.kind === 'tool');
  assert.deepEqual(mcp.output, { message: 'boom' });
  assert.equal(find('sub')?.kind, 'tool');
  assert.equal(find('v')?.kind, 'notice');
  assert.deepEqual(find('ask/question/0'), {
    kind: 'notice',
    title: 'Select one',
    detail: ['one', 'two'],
  });
  const final = find('outcome');
  assert.ok(final?.kind === 'notice');
  assert.equal(final.detail, 'native failure');
  assert.doesNotMatch(JSON.stringify(messages), /hidden|internal/);
});

test('only legacy calls join by original turn and call, retaining order between native chat items', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-legacy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir);
  const path = join(dir, 'rollout-today-one.jsonl');
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  const originalOutput = 'original result\n'.repeat(180);
  const records = [
    row('session_meta', { id: 'one' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn' }),
    row('response_item', { type: 'message', role: 'developer', content: 'private prompt' }),
    row('event_msg', { type: 'user_message', message: 'hi' }),
    row('response_item', {
      type: 'function_call',
      call_id: 'call',
      name: 'exec_command',
      arguments: '{"cmd":"pwd"}',
    }),
    row('response_item', {
      type: 'function_call_output',
      call_id: 'call',
      output: originalOutput,
    }),
    row('event_msg', { type: 'agent_message', message: 'done' }),
    row('response_item', {
      type: 'message',
      role: 'assistant',
      id: 'msg-first',
      content: [{ type: 'output_text', text: 'done' }],
    }),
    row('event_msg', { type: 'agent_message', message: 'done' }),
    row('response_item', {
      type: 'message',
      role: 'assistant',
      id: 'msg-second',
      content: [{ type: 'output_text', text: 'done' }],
    }),
    row('event_msg', { type: 'task_complete', turn_id: 'turn' }),
  ];
  await writeFile(path, records.join('\n') + '\n');
  const thread: FullThread = {
    ...base,
    path,
    historyMode: 'legacy',
    turns: [
      {
        id: 'turn',
        status: 'completed',
        items: [
          { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] },
          { id: 'a', type: 'agentMessage', text: 'done' },
          { id: 'a-repeat', type: 'agentMessage', text: 'done' },
        ],
      },
      {
        id: 'next',
        status: 'completed',
        items: [
          { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'next question' }] },
        ],
      },
    ],
  };
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const adapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) => {
        requests.push({ method, params });
        return paginatedFixture(method, params, thread) ?? { thread };
      },
    },
  });
  const detail = await adapter.read('one');
  assert.deepEqual(
    detail.messages.map((m) => m.id),
    ['turn/u', 'turn/call', 'turn/a', 'turn/a-repeat', 'next/u2'],
  );
  const tool = detail.messages[1].presentation;
  assert.ok(tool?.kind === 'tool');
  assert.equal(tool.output, originalOutput);
  assert.equal(tool.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(detail), /private prompt/);
  assert.deepEqual(
    detail.messages
      .filter(({ role }) => role === 'assistant')
      .map(({ sourceMessageId }) => sourceMessageId),
    ['msg-first', 'msg-second'],
  );
  requests.length = 0;
  const recent = await adapter.read('one', { recentTurns: 1, toolBodies: 'on-demand' });
  assert.deepEqual(
    recent.messages.map(({ id }) => id),
    ['next/u2'],
  );
  assert.ok(recent.history?.before);
  const older = await adapter.readHistory!('one', {
    turns: 1,
    before: recent.history.before,
    toolBodies: 'on-demand',
  });
  assert.deepEqual(
    older.messages.map(({ id }) => id),
    detail.messages.slice(0, 4).map(({ id }) => id),
  );
  const preview = older.messages[1].presentation;
  assert.ok(preview?.kind === 'tool' && preview.bodyRef);
  assert.equal(preview.output, undefined);
  assert.ok(
    Buffer.byteLength(JSON.stringify(older.messages)) <
      0.6 * Buffer.byteLength(JSON.stringify(detail.messages.slice(0, 4))),
  );
  assert.deepEqual(older.history, {});
  assert.ok(
    requests
      .filter(({ method }) => method === 'thread/read')
      .every(({ params }) => params.includeTurns === false),
  );
  assert.equal(
    requests.some(({ method }) => method === 'thread/items/list'),
    false,
  );
  assert.equal(
    requests.filter(
      ({ method, params }) => method === 'thread/turns/list' && params.itemsView === 'full',
    ).length,
    2,
  );
  requests.length = 0;
  const expanded = await adapter.readToolBody!('one', preview.bodyRef);
  assert.equal(expanded.body.output, originalOutput);
  assert.deepEqual(
    requests.map(({ method }) => method),
    ['thread/read'],
  );
  await assert.rejects(adapter.readToolBody!('one', { ...preview.bodyRef, turnId: 'next' }), {
    code: 'tool_body_unavailable',
  });
  await writeFile(path, records.join('\n').replace('original result', 'updated result') + '\n');
  await assert.rejects(adapter.readToolBody!('one', preview.bodyRef), {
    code: 'tool_body_changed',
  });
  thread.historyMode = 'paginated';
  assert.deepEqual(
    (await adapter.read('one')).messages.map((m) => m.id),
    ['turn/u', 'turn/a', 'turn/a-repeat', 'next/u2'],
  );
  thread.historyMode = 'legacy';
  await writeFile(path, records.join('\n').replace('"id":"one"', '"id":"abc"') + '\n');
  await assert.rejects(adapter.read('one'), { code: 'codex_identity' });
});

test('unloaded historical activity follows a native terminal event; a dangling start without a held writer remains unknown', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-status-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir);
  const path = join(dir, 'rollout-today-one.jsonl');
  const thread: FullThread = { ...base, path };
  const adapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) =>
        paginatedFixture(method, params, thread) ??
        (method === 'thread/list' ? { data: [thread] } : { thread }),
    },
  });
  for (const [event, state] of [
    ['task_started', 'unknown'],
    ['turn_aborted', 'interrupted'],
    ['task_complete', 'idle'],
  ]) {
    await writeFile(
      path,
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: { type: event, turn_id: 'turn' },
      }) + '\n',
    );
    assert.equal((await adapter.list())[0].activity?.state, state);
    assert.equal((await adapter.lookup('one')).activity?.state, state);
    assert.equal((await adapter.read('one')).session.activity?.state, state);
  }
  thread.status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  assert.equal((await adapter.lookup('one')).activity?.state, 'waiting-input');
  thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  assert.equal((await adapter.lookup('one')).activity?.state, 'waiting-approval');
});

test('passively observes only thread-bound native changes and releases the subscription', () => {
  let listener: ((f: unknown) => void) | undefined;
  const hints: NativeChange[] = [];
  const remove = changes(
    {
      request: async () => {
        throw Error('unexpected RPC');
      },
      observe(f) {
        listener = f;
        return () => {
          listener = undefined;
        };
      },
    },
    (hint) => hints.push(hint),
  );
  listener?.({ method: 'turn/completed', params: { threadId: 'one' } });
  listener?.({ method: 'thread/started', params: { thread: { id: 'two' } } });
  listener?.({ method: 'item/started', params: { item: { id: 'x' } } });
  listener?.({ method: 'unrelated', params: { threadId: 'one' } });
  assert.deepEqual(hints, [
    { nativeId: 'one', scope: 'messages' },
    { nativeId: 'two', scope: 'session' },
  ]);
  listener?.({
    method: 'turn/started',
    params: { threadId: 'one', turn: { id: 't', status: 'inProgress' } },
  });
  listener?.({
    method: 'item/completed',
    params: { threadId: 'one', turnId: 't', item: { id: 'i', type: 'fileChange' } },
  });
  listener?.({
    method: 'turn/completed',
    params: { threadId: 'one', turn: { id: 't', status: 'interrupted' } },
  });
  assert.deepEqual(
    hints.slice(2).map((h) => h.transition),
    [
      { type: 'turn.started', turnId: 't' },
      { type: 'item.completed', turnId: 't', itemId: 'i', nativeType: 'fileChange' },
      { type: 'turn.interrupted', turnId: 't' },
    ],
  );
  remove?.();
  assert.equal(listener, undefined);
});

test(
  'an external writer and the rotated native rollout agree on the latest turn and access',
  { skip: !['linux', 'darwin'].includes(process.platform), timeout: 10_000 },
  async (t) => {
    const { spawn } = await import('node:child_process');
    const home = await mkdtemp(join(tmpdir(), 'pier-external-writer-'));
    const dir = join(home, 'sessions');
    const locks = join(home, 'thread-writer-locks');
    await mkdir(dir);
    await mkdir(locks);
    const path = join(dir, 'rollout-today-one_01a23158-9d6c-7ec2-b4a5-6c61f6730298.jsonl');
    const thread: FullThread = {
      ...base,
      path,
      turns: [{ id: 't', status: 'interrupted', items: [] }],
    };
    const event = (at: Date, type: string, turnId: string) =>
      JSON.stringify({
        type: 'event_msg',
        timestamp: at.toISOString(),
        payload: { type, turn_id: turnId },
      }) + '\n';
    await writeFile(join(dir, 'rollout-old-one.jsonl'), event(new Date(), 'turn_aborted', 'older'));
    const write = (at: Date) =>
      writeFile(
        path,
        event(new Date(at.getTime() - 1000), 'task_complete', 'older') +
          event(at, 'task_started', 't') +
          event(new Date(at.getTime() + 1000), 'item_completed', 'older'),
      );
    await write(new Date());
    const lock = join(locks, 'one.lock');
    await writeFile(lock, '');
    const proc =
      process.platform === 'darwin'
        ? spawn(
            '/usr/bin/perl',
            [
              '-e',
              'use Fcntl qw(:flock); open my $file, "<", $ARGV[0] or die $!; flock($file, LOCK_EX) or die $!; $|=1; print "ready"; while (<STDIN>) {}',
              lock,
            ],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          )
        : spawn('flock', ['--exclusive', lock, 'sh', '-c', 'printf "ready"; cat >/dev/null'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
    const exit = once(proc, 'exit');
    t.after(async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.stdin.end();
        await exit;
      }
      await rm(home, { recursive: true, force: true });
    });
    await once(proc.stdout, 'data');
    const adapter = createCodexAdapter({
      home,
      rpc: {
        request: async (method, params) =>
          paginatedFixture(method, params, thread) ??
          (method === 'thread/list' ? { data: [thread] } : { thread }),
      },
    });
    const detail = await adapter.read('one');
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(detail.session.activity?.state, 'running');
    assert.equal(detail.turns?.[0].status, 'running');
    assert.ok(!detail.messages.some((m) => m.nativeType === 'turn/interrupted'));
    assert.equal((await adapter.list())[0].activity?.state, 'running');
    assert.equal((await adapter.lookup('one')).activity?.state, 'running');
    const earlier = await adapter.readHistory!('one', { turns: 1, before: 'one.t' });
    assert.equal(earlier.turns?.[0].status, 'running');
    assert.ok(!earlier.messages.some((m) => m.nativeType === 'turn/interrupted'));
    await writeFile(
      path,
      event(new Date(), 'task_started', 't') +
        event(new Date(), 'turn_aborted', 't') +
        event(new Date(), 'item_completed', 'older'),
    );
    assert.equal((await adapter.lookup('one')).activity?.state, 'interrupted');
    await write(new Date(Date.now() - 21 * 60_000));
    assert.equal((await adapter.lookup('one')).activity?.state, 'unknown');
    await write(new Date());
    proc.stdin.end();
    await exit;
    const released = await adapter.read('one');
    assert.equal(released.session.activity?.state, 'unknown');
    assert.equal(released.access.mode, 'reply');
    assert.equal(released.turns?.[0].status, 'interrupted');
  },
);

test('an observer registered before the native owner starts attaches on the next independent catalog read', async (t) => {
  const { WebSocketServer } = await import('ws');
  const { createServer } = await import('node:http');
  const { realpath } = await import('node:fs/promises');
  const home = await realpath(await mkdtemp(join(tmpdir(), 'pier-observe-')));
  const sock = join(home, 'owner.sock');
  const hints: NativeChange[] = [];
  const adapter = createCodexAdapter({ home, endpoint: 'unix://' + sock });
  const stop = await adapter.observe!((hint) => hints.push(hint));
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  t.after(async () => {
    stop();
    await adapter.close?.();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => http.close(() => r()));
    await rm(home, { recursive: true, force: true });
  });
  server.on('connection', (socket) =>
    socket.on('message', (frame) => {
      const req = JSON.parse(String(frame));
      if (req.method === 'initialize')
        socket.send(JSON.stringify({ id: req.id, result: { codexHome: home } }));
      if (req.method === 'thread/list') {
        socket.send(
          JSON.stringify({
            method: 'turn/started',
            params: { threadId: 'one', turn: { id: 't', status: 'inProgress' } },
          }),
        );
        socket.send(JSON.stringify({ id: req.id, result: { data: [] } }));
      }
    }),
  );
  http.listen(sock);
  await once(http, 'listening');
  await adapter.list();
  stop();
  await adapter.list();
  assert.deepEqual(hints, [
    { nativeId: 'one', scope: 'messages', transition: { type: 'turn.started', turnId: 't' } },
  ]);
});

test('imageView records the native Read call and retains its single original image attachment', () => {
  const thread: FullThread = {
    ...base,
    turns: [
      {
        id: 't',
        status: 'completed',
        items: [
          { type: 'imageView', id: 'v', path: 'file:///tmp/preview%20one.png' },
          { type: 'imageView', id: 'v2', path: '/tmp/preview one.png' },
        ],
      },
    ],
  };
  const messages = history(thread);
  assert.deepEqual(
    messages.map((m) => m.id),
    ['t/v/read', 't/v', 't/v2/read', 't/v2'],
  );
  const read = messages[0].presentation,
    preview = messages[1].presentation,
    duplicate = messages[3].presentation;
  assert.ok(read?.kind === 'tool');
  assert.deepEqual(
    [read.name, read.actionKind, read.callId, read.readPath, read.input, read.status],
    [
      'Read',
      'read',
      'v',
      '/tmp/preview one.png',
      { file_path: '/tmp/preview one.png' },
      'completed',
    ],
  );
  assert.ok(preview?.kind === 'attachment' && duplicate?.kind === 'attachment');
  assert.equal(preview.imageKey, duplicate.imageKey);
  assert.equal(preview.imageSource, 'viewed');
});

test('command titles decode the single native shell argument and retain its original representation', () => {
  const script = 'cat > joint-edit.py <<\'PY\'\nprint("$HOME `literal`")\nPY\nprintf \'%s\' "$1"';
  const quoted = script.replace(/["\\$`]/g, (ch) => '\\' + ch);
  const cases: [unknown, string][] = [
    ["/bin/bash -lc 'cat campaign.js'", 'cat campaign.js'],
    ['/bin/bash -lc "' + quoted + '"', script],
    [
      '/bin/bash -c "cat <<\'PY\'\n"' + '\'printf "%s" "$HOME"\nPY\'',
      'cat <<\'PY\'\nprintf "%s" "$HOME"\nPY',
    ],
    ["/bin/sh -c 'printf '\\''hello'\\'''", "printf 'hello'"],
    ['/usr/bin/zsh -lc "echo ${HOME} $1"', 'echo ${HOME} $1'],
    [['/bin/bash', '-lc', script], script],
    ["/bin/python -c 'print(42)'", "/bin/python -c 'print(42)'"],
    [['/bin/python', '-c', 'print(42)'], '/bin/python -c print(42)'],
    ["/bin/bash -c 'one' extra", "/bin/bash -c 'one' extra"],
    ['/bin/bash -c "unfinished', '/bin/bash -c "unfinished'],
  ];
  for (const [command, title] of cases) {
    const [entry] = history({
      ...base,
      turns: [
        {
          id: 't',
          status: 'completed',
          items: [{ id: 'cmd', type: 'commandExecution', status: 'completed', command }],
        },
      ],
    });
    assert.ok(entry.presentation?.kind === 'tool');
    assert.equal(entry.presentation.command?.text, title);
    assert.deepEqual((entry.presentation.input as { command: unknown }).command, command);
  }
});

const tinyPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==';
const tinyJpegBytes = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const tinyJpegBase64 = tinyJpegBytes.toString('base64');

test('legacy rollout custom_tool_call_output inline images resolve through readImage without 404', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-legacy-img-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'rollout-2026-12-16-one.jsonl');
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  await writeFile(
    path,
    [
      row('session_meta', { id: 'one' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: 'inspect screenshots' }),
      row('response_item', {
        type: 'custom_tool_call',
        call_id: 'call_exec_img',
        name: 'exec',
        input: 'tools.view_image(...)',
      }),
      row('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'call_exec_img',
        output: [
          { type: 'input_text', text: 'viewed 2 images' },
          { type: 'input_image', image_url: `data:image/jpeg;base64,${tinyJpegBase64}` },
          { type: 'input_image', image_url: `data:image/png;base64,${tinyPngBase64}` },
        ],
      }),
      row('event_msg', { type: 'agent_message', message: 'done' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n',
  );
  const thread: FullThread = {
    ...base,
    path,
    historyMode: 'legacy',
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          {
            id: 'item-1',
            type: 'userMessage',
            content: [{ type: 'text', text: 'inspect screenshots' }],
          },
          { id: 'item-2', type: 'agentMessage', text: 'done' },
        ],
      },
    ],
  };
  let fullReads = 0;
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/read' && params.includeTurns) fullReads++;
        return paginatedFixture(method, params, thread) ?? { thread };
      },
    },
  });
  const detail = await adapter.read('one');
  const recent = await adapter.read('one', { recentTurns: 1 });
  const keys = (messages: typeof detail.messages) =>
    messages
      .filter((m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey)
      .map((m) => (m.presentation?.kind === 'attachment' ? m.presentation.imageKey! : ''));
  const detailKeys = keys(detail.messages);
  assert.equal(detailKeys.length, 2);
  assert.deepEqual(keys(recent.messages), detailKeys);
  assert.doesNotMatch(JSON.stringify(detail.messages), new RegExp(tinyPngBase64.slice(0, 24)));
  fullReads = 0;
  const [jpeg, png] = await Promise.all(detailKeys.map((key) => adapter.readImage!('one', key)));
  assert.equal(fullReads, 1, 'simultaneous image reads deduplicate into one media snapshot');
  assert.deepEqual(Buffer.from(jpeg), tinyJpegBytes);
  assert.deepEqual(Buffer.from(png), Buffer.from(tinyPngBase64, 'base64'));
});

test('non-default proxy provider Codex sessions route readImage and readHtml via readRpcFor', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-proxy-img-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions');
  const vizDir = join(home, 'visualizations', '2026', '12', '16', 'proxy-thread');
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(vizDir, { recursive: true });
  const rolloutPath = join(sessionsDir, 'rollout-2026-12-16-proxy-thread.jsonl');
  const htmlPath = join(vizDir, 'chart.html');
  const htmlBody = '<main>proxy visualization</main>';
  await writeFile(htmlPath, htmlBody);
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  await writeFile(
    rolloutPath,
    [
      row('session_meta', { id: 'proxy-thread' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-p1' }),
      row('response_item', {
        type: 'custom_tool_call',
        call_id: 'call_proxy_img',
        name: 'exec',
        input: 'view',
      }),
      row('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'call_proxy_img',
        output: [{ type: 'input_image', image_url: `data:image/png;base64,${tinyPngBase64}` }],
      }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-p1' }),
    ].join('\n') + '\n',
  );
  const marker =
    '\uE200visualize\uE202' + JSON.stringify({ path: htmlPath, title: 'Proxy Chart' }) + '\uE201';
  const proxyThread: FullThread = {
    ...base,
    id: 'proxy-thread',
    cwd: process.cwd(),
    path: rolloutPath,
    historyMode: 'legacy',
    status: { type: 'idle' },
    turns: [
      {
        id: 'turn-p1',
        status: 'completed',
        items: [
          { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: 'start' }] },
          { id: 'item-2', type: 'agentMessage', text: marker },
        ],
      },
    ],
  };
  const defaultCalls: string[] = [];
  const proxyCalls: string[] = [];
  const defaultRpc: CodexRpc = {
    async request(method) {
      defaultCalls.push(method);
      throw new Error('default RPC must not be called for proxy-bound session: ' + method);
    },
  };
  const listeners = new Set<(frame: unknown) => void>();
  const proxyRpc: CodexRpc = {
    observe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async request(method, params) {
      proxyCalls.push(method);
      if (method === 'thread/start') return { thread: proxyThread };
      if (method === 'turn/start') {
        for (const fn of listeners) {
          fn({
            method: 'item/completed',
            params: {
              threadId: 'proxy-thread',
              turnId: 'turn-p1',
              item: { id: 'item-1', type: 'userMessage' },
            },
          });
        }
        return { turn: { id: 'turn-p1' } };
      }
      if (method === 'thread/loaded/list') return { data: ['proxy-thread'] };
      return paginatedFixture(method, params, proxyThread) ?? { thread: proxyThread };
    },
  };
  const assignments = new Map<string, string>();
  const providers: SessionProviderResolver = {
    list: () => [],
    resolve: async (providerId) => ({
      profile: {
        id: providerId ?? 'gateway',
        label: 'Gateway',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:4000/v1',
        defaultModel: 'gpt-5.4',
        hasCredentials: true,
      },
      apiKey: 'fixture-key',
    }),
    remember: (nativeId, providerId) => {
      assignments.set(nativeId, providerId);
    },
    assigned: (nativeId) => assignments.get(nativeId),
  };
  const adapter = createCodexAdapter({
    home,
    rpc: defaultRpc,
    proxyRpc: () => proxyRpc,
    providers,
  });
  t.after(() => adapter.close?.());
  await adapter.create!(process.cwd(), 'start', [], { provider: 'gateway' });
  const detail = await adapter.read('proxy-thread');
  const imageKey = detail.messages.find(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  )?.presentation;
  const htmlRef = detail.messages.find(
    (m) => m.presentation?.kind === 'visualization',
  )?.presentation;
  assert.ok(imageKey?.kind === 'attachment' && imageKey.imageKey);
  assert.ok(htmlRef?.kind === 'visualization' && htmlRef.htmlKey);
  assert.deepEqual(
    Buffer.from(await adapter.readImage!('proxy-thread', imageKey.imageKey)),
    Buffer.from(tinyPngBase64, 'base64'),
  );
  assert.equal(await adapter.readHtml!('proxy-thread', htmlRef.htmlKey), htmlBody);
  assert.deepEqual(defaultCalls, []);
  assert.ok(proxyCalls.length > 0);
});

test('inProgress and completed legacy turns keep 100% consistent image/HTML keys and serve live imageView items', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-live-img-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions');
  const vizDir = join(home, 'visualizations', '2026', '12', '16', 'one');
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(vizDir, { recursive: true });
  const rolloutPath = join(sessionsDir, 'rollout-2026-12-16-one.jsonl');
  const livePhotoPath = join(home, 'live-view.png');
  const htmlPath = join(vizDir, 'live.html');
  const htmlBody = '<section>live chart</section>';
  await writeFile(livePhotoPath, Buffer.from(tinyPngBase64, 'base64'));
  await writeFile(htmlPath, htmlBody);
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  const baseRollout = [
    row('session_meta', { id: 'one' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row('event_msg', { type: 'user_message', message: 'first' }),
    row('event_msg', { type: 'agent_message', message: 'ok' }),
    row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-2' }),
    row('event_msg', { type: 'user_message', message: 'second' }),
    row('response_item', {
      type: 'custom_tool_call',
      call_id: 'call_live_exec',
      name: 'exec',
      input: 'tools.view_image(...)',
    }),
    row('response_item', {
      type: 'custom_tool_call_output',
      call_id: 'call_live_exec',
      output: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${tinyJpegBase64}` }],
    }),
  ];
  await writeFile(rolloutPath, baseRollout.join('\n') + '\n');
  const marker =
    '\uE200visualize\uE202' + JSON.stringify({ path: htmlPath, title: 'Live Chart' }) + '\uE201';
  const turn1: FullThread['turns'][number] = {
    id: 'turn-1',
    status: 'completed',
    items: [
      { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: 'first' }] },
      { id: 'item-2', type: 'agentMessage', text: 'ok' },
    ],
  };
  let completed = false;
  const userContent = [
    { type: 'text', text: 'second' },
    { type: 'image', url: `data:image/png;base64,${tinyPngBase64}` },
  ];
  const makeThread = (view: 'read' | 'list'): FullThread => {
    if (!completed) {
      // Mirrors real Codex legacy app-server: thread/read uses global item-3/item-4 and omits
      // live in-memory imageView, while thread/turns/list uses per-turn item-1/item-2 and includes imageView.
      const turn2: FullThread['turns'][number] =
        view === 'read'
          ? {
              id: 'turn-2',
              status: 'inProgress',
              items: [
                { id: 'item-3', type: 'userMessage', content: userContent },
                { id: 'item-4', type: 'agentMessage', text: marker },
              ],
            }
          : {
              id: 'turn-2',
              status: 'inProgress',
              items: [
                { id: 'item-1', type: 'userMessage', content: userContent },
                { id: 'exec-live-view', type: 'imageView', path: livePhotoPath },
                { id: 'item-2', type: 'agentMessage', text: marker },
              ],
            };
      return {
        ...base,
        path: rolloutPath,
        historyMode: 'legacy',
        status: { type: 'active' },
        turns: [turn1, turn2],
      };
    }
    // After completion & unload, reasoning shifts synthetic agentMessage ID from item-4 to item-5
    // and ephemeral live imageView is no longer returned by Codex.
    const completedTurn2: FullThread['turns'][number] = {
      id: 'turn-2',
      status: 'completed',
      items: [
        { id: 'item-3', type: 'userMessage', content: userContent },
        { id: 'item-4', type: 'reasoning', summary: ['thinking'] },
        { id: 'item-5', type: 'agentMessage', text: marker },
      ],
    };
    return {
      ...base,
      path: rolloutPath,
      historyMode: 'legacy',
      status: { type: 'notLoaded' },
      turns: [turn1, completedTurn2],
    };
  };
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/loaded/list') return { data: completed ? [] : ['one'] };
        if (method === 'thread/turns/list')
          return paginatedFixture(method, params, makeThread('list'));
        if (method === 'thread/read') return { thread: makeThread('read') };
        throw new Error('unexpected RPC: ' + method);
      },
    },
  });
  const liveFull = await adapter.read('one');
  const liveRecent = await adapter.read('one', { recentTurns: 1 });
  const keyOf = (
    messages: typeof liveFull.messages,
    pred: (m: (typeof liveFull.messages)[number]) => boolean,
  ) => {
    const p = messages.find(pred)?.presentation;
    assert.ok(p?.kind === 'attachment' && p.imageKey);
    return p.imageKey;
  };
  const htmlKeyOf = (messages: typeof liveFull.messages) => {
    const p = messages.find((m) => m.presentation?.kind === 'visualization')?.presentation;
    assert.ok(p?.kind === 'visualization' && p.htmlKey);
    return p.htmlKey;
  };
  const liveUserImgFull = keyOf(
    liveFull.messages,
    (m) => m.nativeType === 'userMessage' && m.presentation?.kind === 'attachment',
  );
  const liveUserImgRecent = keyOf(
    liveRecent.messages,
    (m) => m.nativeType === 'userMessage' && m.presentation?.kind === 'attachment',
  );
  const liveToolImgFull = keyOf(
    liveFull.messages,
    (m) => m.nativeType === 'dynamicToolCall' && m.presentation?.kind === 'attachment',
  );
  const liveToolImgRecent = keyOf(
    liveRecent.messages,
    (m) => m.nativeType === 'dynamicToolCall' && m.presentation?.kind === 'attachment',
  );
  const liveViewImgRecent = keyOf(
    liveRecent.messages,
    (m) => m.nativeType === 'imageView' && m.presentation?.kind === 'attachment',
  );
  const liveHtmlFull = htmlKeyOf(liveFull.messages);
  const liveHtmlRecent = htmlKeyOf(liveRecent.messages);

  assert.equal(
    liveUserImgFull,
    liveUserImgRecent,
    'user inline image key matches across thread/read and thread/turns/list',
  );
  assert.equal(
    liveToolImgFull,
    liveToolImgRecent,
    'rollout tool image key matches across thread/read and thread/turns/list',
  );
  assert.equal(
    liveHtmlFull,
    liveHtmlRecent,
    'visualization htmlKey matches across thread/read and thread/turns/list',
  );

  assert.deepEqual(
    Buffer.from(await adapter.readImage!('one', liveUserImgRecent)),
    Buffer.from(tinyPngBase64, 'base64'),
  );
  assert.deepEqual(Buffer.from(await adapter.readImage!('one', liveToolImgRecent)), tinyJpegBytes);
  assert.deepEqual(
    Buffer.from(await adapter.readImage!('one', liveViewImgRecent)),
    Buffer.from(tinyPngBase64, 'base64'),
  );
  assert.equal(await adapter.readHtml!('one', liveHtmlRecent), htmlBody);

  // Transition turn-2 to completed + unloaded (shifted synthetic item IDs).
  completed = true;
  await writeFile(
    rolloutPath,
    [...baseRollout, row('event_msg', { type: 'task_complete', turn_id: 'turn-2' })].join('\n') +
      '\n',
  );
  const doneFull = await adapter.read('one');
  const doneRecent = await adapter.read('one', { recentTurns: 1 });
  const doneUserImg = keyOf(
    doneFull.messages,
    (m) => m.nativeType === 'userMessage' && m.presentation?.kind === 'attachment',
  );
  const doneToolImg = keyOf(
    doneFull.messages,
    (m) => m.nativeType === 'dynamicToolCall' && m.presentation?.kind === 'attachment',
  );
  const doneHtml = htmlKeyOf(doneFull.messages);

  assert.equal(
    doneUserImg,
    liveUserImgRecent,
    'user inline image key stays identical from inProgress to completed',
  );
  assert.equal(
    doneToolImg,
    liveToolImgRecent,
    'rollout tool image key stays identical from inProgress to completed',
  );
  assert.equal(
    doneHtml,
    liveHtmlRecent,
    'visualization htmlKey stays identical from inProgress to completed',
  );
  assert.equal(
    keyOf(
      doneRecent.messages,
      (m) => m.nativeType === 'userMessage' && m.presentation?.kind === 'attachment',
    ),
    doneUserImg,
  );
  assert.deepEqual(
    Buffer.from(await adapter.readImage!('one', liveUserImgRecent)),
    Buffer.from(tinyPngBase64, 'base64'),
  );
  assert.deepEqual(Buffer.from(await adapter.readImage!('one', liveToolImgRecent)), tinyJpegBytes);
  assert.equal(await adapter.readHtml!('one', liveHtmlRecent), htmlBody);
});

test('Codex aligns user text+image sourceMessageId, preserves explicit multi-final_answer phases, and derives fallback phases for legacy unphased turns', async (t) => {
  // 1. User text + 2 images share clientId / sourceMessageId and form ONE exchange.
  const explicitThread: FullThread = {
    ...base,
    turns: [
      {
        id: 't-explicit',
        status: 'completed',
        items: [
          {
            id: 'u-raw',
            clientId: 'req-user-1',
            type: 'userMessage',
            content: [
              { type: 'text', text: 'Check both images' },
              { type: 'image', url: `data:image/png;base64,${tinyPngBase64}` },
              { type: 'image', url: `data:image/png;base64,${tinyPngBase64}` },
            ],
          },
          { id: 'm1', type: 'agentMessage', phase: 'commentary', text: 'Checking first...' },
          { id: 'c1', type: 'commandExecution', status: 'completed', command: 'ls' },
          { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'Part 1 ready.' },
          { id: 'm3', type: 'agentMessage', phase: 'commentary', text: 'Checking second...' },
          { id: 'c2', type: 'commandExecution', status: 'completed', command: 'pwd' },
          { id: 'm4', type: 'agentMessage', phase: 'final_answer', text: 'Part 2 ready.' },
        ],
      },
    ],
  };
  const explicitMessages = history(explicitThread);
  const explicitUsers = explicitMessages.filter((m) => m.role === 'user');
  assert.deepEqual(
    explicitUsers.map((m) => m.sourceMessageId),
    ['req-user-1', 'req-user-1', 'req-user-1'],
  );
  const explicitExchanges = selectExchanges(explicitMessages);
  // User text + 2 images stay unified on explicitExchanges[0].prompt; 2 final_answer replies split into 2 exchanges.
  assert.equal(explicitExchanges.length, 2);
  assert.equal(explicitExchanges[0].prompt.length, 3);
  assert.equal(explicitExchanges[0].answer[0]?.text, 'Part 1 ready.');
  assert.equal(explicitExchanges[1].prompt.length, 0);
  assert.equal(explicitExchanges[1].answer[0]?.text, 'Part 2 ready.');
  assert.deepEqual(
    explicitMessages
      .filter((m) => m.role === 'assistant' && !m.presentation)
      .map((m) => [m.text, m.phase]),
    [
      ['Checking first...', 'commentary'],
      ['Part 1 ready.', 'final_answer'],
      ['Checking second...', 'commentary'],
      ['Part 2 ready.', 'final_answer'],
    ],
  );

  // 2. Legacy unphased history: derives commentary before tools and final_answer on completed closing reply;
  // handles steered turns, tool-ending turns, inProgress turns, and recovers explicit rollout phase when present.
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-phase-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir, { recursive: true });
  const rolloutPath = join(dir, 'rollout-2026-12-16-one.jsonl');
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
  await writeFile(
    rolloutPath,
    [
      row('session_meta', { id: 'one' }),
      // Turn 1: old legacy rollout with NO phase fields at all.
      row('event_msg', { type: 'task_started', turn_id: 'turn-unphased' }),
      row('event_msg', { type: 'user_message', message: 'Fix build' }),
      row('event_msg', { type: 'agent_message', message: 'Reading logs...' }),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-1',
        name: 'exec_command',
        arguments: '{"cmd":"cat log"}',
      }),
      row('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'err' }),
      row('event_msg', { type: 'agent_message', message: 'Patching file...' }),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-2',
        name: 'exec_command',
        arguments: '{"cmd":"npm test"}',
      }),
      row('response_item', { type: 'function_call_output', call_id: 'call-2', output: 'pass' }),
      row('event_msg', { type: 'agent_message', message: 'Build fixed.' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-unphased' }),
      // Turn 2: legacy rollout WITH explicit phase on rollout records (omitted on RPC items).
      row('event_msg', { type: 'task_started', turn_id: 'turn-rollout-phase' }),
      row('event_msg', { type: 'user_message', message: 'Two-step report' }),
      row('event_msg', {
        type: 'agent_message',
        message: 'Step 1 done.',
        phase: 'final_answer',
      }),
      row('response_item', {
        type: 'message',
        role: 'assistant',
        id: 'resp-1',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'Step 1 done.' }],
      }),
      row('event_msg', { type: 'agent_message', message: 'Running check...' }),
      row('response_item', {
        type: 'message',
        role: 'assistant',
        id: 'resp-2',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Running check...' }],
      }),
      row('event_msg', { type: 'agent_message', message: 'Step 2 done.' }),
      row('response_item', {
        type: 'message',
        role: 'assistant',
        id: 'resp-3',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'Step 2 done.' }],
      }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-rollout-phase' }),
    ].join('\n') + '\n',
  );

  const legacyThread: FullThread = {
    ...base,
    path: rolloutPath,
    historyMode: 'legacy',
    turns: [
      {
        id: 'turn-unphased',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Fix build' }] },
          { id: 'a1', type: 'agentMessage', text: 'Reading logs...' },
          { id: 'a2', type: 'agentMessage', text: 'Patching file...' },
          { id: 'a3', type: 'agentMessage', text: 'Build fixed.' },
        ],
      },
      {
        id: 'turn-rollout-phase',
        status: 'completed',
        items: [
          { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'Two-step report' }] },
          { id: 'b1', type: 'agentMessage', text: 'Step 1 done.' },
          { id: 'b2', type: 'agentMessage', text: 'Running check...' },
          { id: 'b3', type: 'agentMessage', text: 'Step 2 done.' },
        ],
      },
      {
        id: 'turn-steered-and-running',
        status: 'inProgress',
        items: [
          { id: 'u3', type: 'userMessage', content: [{ type: 'text', text: 'Task A' }] },
          { id: 's1', type: 'agentMessage', text: 'Checking A' },
          { id: 'sc1', type: 'commandExecution', status: 'completed', command: 'echo a' },
          { id: 'u4', type: 'userMessage', content: [{ type: 'text', text: 'Actually Task B' }] },
          { id: 's2', type: 'agentMessage', text: 'Working on B...' },
        ],
      },
    ],
  };

  const adapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) =>
        paginatedFixture(method, params, legacyThread) ?? { thread: legacyThread },
    },
  });
  const detail = await adapter.read('one');
  const assistantPhases = detail.messages
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => [m.turnId, m.text, m.phase]);
  assert.deepEqual(assistantPhases, [
    ['turn-unphased', 'Reading logs...', 'commentary'],
    ['turn-unphased', 'Patching file...', 'commentary'],
    ['turn-unphased', 'Build fixed.', 'final_answer'],
    ['turn-rollout-phase', 'Step 1 done.', 'final_answer'],
    ['turn-rollout-phase', 'Running check...', 'commentary'],
    ['turn-rollout-phase', 'Step 2 done.', 'final_answer'],
    ['turn-steered-and-running', 'Checking A', 'commentary'],
    ['turn-steered-and-running', 'Working on B...', undefined],
  ]);
  // turn-unphased (1) + turn-rollout-phase with 2 final_answer replies (2) + steered turn (2) = 5 exchanges.
  const legacyExchanges = selectExchanges(detail.messages);
  assert.equal(legacyExchanges.length, 5);
  assert.equal(legacyExchanges[1].answer[0]?.text, 'Step 1 done.');
  assert.equal(legacyExchanges[2].answer[0]?.text, 'Step 2 done.');
});

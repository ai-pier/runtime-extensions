import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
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
    const metadata =
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'one', originator: 'codex_cli_rs' },
      }) + '\n';
    const write = (at: Date) =>
      writeFile(
        path,
        metadata +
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
      metadata +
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
  const defaultSock = join(home, 'owner.sock');
  // Linux AF_UNIX sun_path is capped at 108 bytes; fall back to /tmp when TMPDIR is long.
  const sockDir =
    process.platform !== 'win32' && defaultSock.length >= 96
      ? await mkdtemp(join('/tmp', 'pier-obs-'))
      : undefined;
  const sock = sockDir ? join(sockDir, 'owner.sock') : defaultSock;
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
    if (sockDir) await rm(sockDir, { recursive: true, force: true });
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
  let mediaPages = 0;
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/read' && params.includeTurns) fullReads++;
        if (method === 'thread/turns/list' && params.itemsView === 'full') mediaPages++;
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
  mediaPages = 0;
  const [jpeg, png] = await Promise.all(detailKeys.map((key) => adapter.readImage!('one', key)));
  assert.equal(fullReads, 0, 'media must not request a bulk legacy frame');
  assert.equal(mediaPages, 1, 'simultaneous image reads deduplicate into one media snapshot');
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

test('Codex aligns user text+image sourceMessageId, preserves explicit multi-final_answer phases, and leaves legacy unphased turns unphased', async (t) => {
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
  assert.equal(explicitExchanges[0].answer.at(-1)?.text, 'Part 1 ready.');
  assert.equal(explicitExchanges[1].prompt.length, 0);
  assert.equal(explicitExchanges[1].answer.at(-1)?.text, 'Part 2 ready.');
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

  // 2. Missing phases remain unknown; recorded phases are recovered without guessing
  // from tools, the last reply, completion, or steer boundaries.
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
    ['turn-unphased', 'Reading logs...', undefined],
    ['turn-unphased', 'Patching file...', undefined],
    ['turn-unphased', 'Build fixed.', undefined],
    ['turn-rollout-phase', 'Step 1 done.', 'final_answer'],
    ['turn-rollout-phase', 'Running check...', 'commentary'],
    ['turn-rollout-phase', 'Step 2 done.', 'final_answer'],
    ['turn-steered-and-running', 'Checking A', undefined],
    ['turn-steered-and-running', 'Working on B...', undefined],
  ]);
  // turn-unphased (1) + turn-rollout-phase with 2 final_answer replies (2) + steered turn (2) = 5 exchanges.
  const legacyExchanges = selectExchanges(detail.messages);
  assert.equal(legacyExchanges.length, 5);
  assert.equal(legacyExchanges[1].answer[0]?.text, 'Step 1 done.');
  assert.equal(legacyExchanges[2].answer.at(-1)?.text, 'Step 2 done.');
});

test('Codex update_plan normalizes statuses, allows non-failed states, keeps empty text without explanation, and preserves plan docs', () => {
  const messages = history({
    ...base,
    turns: [
      {
        id: 't-plan',
        status: 'inProgress',
        items: [
          {
            type: 'dynamicToolCall',
            id: 'p-running',
            status: 'inProgress',
            tool: 'update_plan',
            arguments: {
              plan: [
                { step: 'Inspect', status: 'done' },
                { step: 'Patch', status: 'inProgress' },
                { step: 'Test', status: 'todo' },
                { step: 'Skip', status: 'skipped' },
                { step: 'Abort', status: 'canceled' },
                { step: 'Err', status: 'failed' },
              ],
            },
          },
          {
            type: 'dynamicToolCall',
            id: 'p-explained',
            tool: 'ns.update_plan',
            contentItems: 'Updated successfully',
            arguments: {
              explanation: '  Moving to verification  ',
              plan: [{ step: 'Verify', status: 'in_progress' }],
            },
          },
          {
            type: 'dynamicToolCall',
            id: 'p-failed',
            status: 'failed',
            tool: 'update_plan',
            arguments: { plan: [{ step: 'Broken', status: 'pending' }] },
            contentItems: 'Invalid plan',
          },
          {
            type: 'plan',
            id: 'p-doc',
            text: '# Architecture Plan\n\nDetailed markdown document.',
          },
        ],
      },
    ],
  });

  const running = messages.find((m) => m.id === 't-plan/p-running');
  assert.ok(running);
  assert.equal(running.role, 'assistant');
  assert.equal(running.text, '');
  assert.deepEqual(running.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'completed' },
      { text: 'Patch', status: 'in_progress' },
      { text: 'Test', status: 'pending' },
      { text: 'Skip', status: 'skipped' },
      { text: 'Abort', status: 'cancelled' },
      { text: 'Err', status: 'failed' },
    ],
  });

  const explained = messages.find((m) => m.id === 't-plan/p-explained');
  assert.ok(explained);
  assert.equal(explained.role, 'assistant');
  assert.equal(explained.text, 'Moving to verification');
  assert.deepEqual(explained.presentation, {
    kind: 'plan',
    steps: [{ text: 'Verify', status: 'in_progress' }],
  });

  const failed = messages.find((m) => m.id === 't-plan/p-failed');
  assert.ok(failed);
  assert.equal(failed.role, 'tool');
  assert.equal(failed.presentation?.kind, 'tool');
  if (failed.presentation?.kind === 'tool') {
    assert.equal(failed.presentation.status, 'failed');
  }

  const doc = messages.find((m) => m.id === 't-plan/p-doc');
  assert.ok(doc);
  assert.equal(doc.role, 'assistant');
  assert.equal(doc.text, '# Architecture Plan\n\nDetailed markdown document.');
  assert.deepEqual(doc.presentation, { kind: 'plan' });
});

test('Codex paginated and legacy modes project deduplicated rollout plans across cold restart without leaking non-plan tools', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-paginated-plan-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'rollout-2026-12-16-one.jsonl');
  const row = (ts: string, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: ts, type, payload });

  const t0 = '2026-12-16T04:00:00.000Z';
  const t1 = '2026-12-16T04:00:01.000Z';
  const t2 = '2026-12-16T04:00:02.000Z';
  const t3 = '2026-12-16T04:00:03.000Z';
  const t4 = '2026-12-16T04:00:04.000Z';
  const t5 = '2026-12-16T04:00:05.000Z';
  const t6 = '2026-12-16T04:00:06.000Z';
  const t7 = '2026-12-16T04:00:07.000Z';

  await writeFile(
    path,
    [
      row(t0, 'session_meta', { id: 'one' }),
      row(t0, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row(t0, 'event_msg', { type: 'user_message', message: 'Build feature' }),
      // Unrelated shell call in rollout must NOT be injected in paginated mode.
      row(t1, 'response_item', {
        type: 'function_call',
        call_id: 'call-exec',
        name: 'exec_command',
        arguments: '{"cmd":"ls"}',
      }),
      row(t1, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-exec',
        output: 'ok',
      }),
      // Duplicate function_call + plan_update for same update_plan call -> must produce ONE plan!
      row(t2, 'response_item', {
        type: 'function_call',
        call_id: 'call-plan-1',
        name: 'update_plan',
        arguments: JSON.stringify({
          explanation: 'Initial plan',
          plan: [
            { step: 'Read code', status: 'in_progress' },
            { step: 'Write tests', status: 'pending' },
          ],
        }),
      }),
      row(t2, 'event_msg', {
        type: 'plan_update',
        explanation: 'Initial plan',
        plan: [
          { step: 'Read code', status: 'in_progress' },
          { step: 'Write tests', status: 'pending' },
        ],
      }),
      row(t2, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-plan-1',
        output: 'Plan updated',
      }),
      // Already-present call_id in turn.items must not be duplicated.
      row(t3, 'response_item', {
        type: 'function_call',
        call_id: 'call-plan-existing',
        name: 'update_plan',
        arguments: JSON.stringify({
          plan: [{ step: 'Existing step', status: 'completed' }],
        }),
      }),
      row(t3, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-plan-existing',
        output: 'Plan updated',
      }),
      // Failed update_plan stays a failed tool (not deferred on-demand in paginated mode).
      row(t4, 'response_item', {
        type: 'function_call',
        call_id: 'call-plan-failed',
        name: 'update_plan',
        arguments: JSON.stringify({
          explanation: 'x'.repeat(1200),
          plan: [{ step: 'Will fail', status: 'pending' }],
        }),
      }),
      row(t4, 'response_item', {
        type: 'function_call_output',
        call_id: 'call-plan-failed',
        is_error: true,
        output: 'Error: schema validation failed',
      }),
      // Standalone event_msg plan_update without function_call.
      row(t5, 'event_msg', {
        type: 'plan_update',
        plan: [
          { step: 'Read code', status: 'completed' },
          { step: 'Write tests', status: 'inProgress' },
        ],
      }),
      row(t6, 'event_msg', { type: 'agent_message', message: 'Progressing.' }),
      // In-progress update_plan (no function_call_output yet) still projects as plan.
      row(t7, 'response_item', {
        type: 'function_call',
        call_id: 'call-plan-inflight',
        name: 'update_plan',
        arguments: JSON.stringify({
          plan: [
            { step: 'Read code', status: 'completed' },
            { step: 'Write tests', status: 'completed' },
          ],
        }),
      }),
      row(t7, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n',
  );

  const thread: FullThread = {
    ...base,
    path,
    historyMode: 'paginated',
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          {
            id: 'u1',
            type: 'userMessage',
            startedAtMs: Date.parse(t0),
            content: [{ type: 'text', text: 'Build feature' }],
          },
          {
            id: 'c1',
            type: 'commandExecution',
            status: 'completed',
            command: 'ls',
            startedAtMs: Date.parse(t1),
          },
          {
            id: 'call-plan-existing',
            type: 'dynamicToolCall',
            status: 'completed',
            tool: 'update_plan',
            startedAtMs: Date.parse(t3),
            arguments: { plan: [{ step: 'Existing step', status: 'completed' }] },
          },
          {
            id: 'c2',
            type: 'commandExecution',
            status: 'completed',
            command: 'npm test',
            startedAtMs: Date.parse(t5) + 500,
          },
          {
            id: 'a1',
            type: 'agentMessage',
            phase: 'final_answer',
            text: 'Progressing.',
            startedAtMs: Date.parse(t6),
          },
        ],
      },
    ],
  };

  // Cold-start adapter reads directly by nativeId without list() or observe().
  const adapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) => {
        if (method === 'thread/items/list') {
          const turn = thread.turns.find((v) => v.id === params.turnId);
          return {
            data: (turn?.items ?? []).map((it) => ({
              turnId: turn!.id,
              item: it,
              startedAtMs: typeof it.startedAtMs === 'number' ? it.startedAtMs : undefined,
            })),
            nextCursor: null,
          };
        }
        return paginatedFixture(method, params, thread) ?? { thread };
      },
    },
  });

  const detail = await adapter.read('one', { toolBodies: 'on-demand' });
  assert.deepEqual(
    detail.messages.map((m) => m.id),
    [
      'turn-1/u1',
      'turn-1/c1',
      'turn-1/call-plan-1',
      'turn-1/call-plan-existing',
      'turn-1/call-plan-failed',
      'turn-1/plan-update-0',
      'turn-1/c2',
      'turn-1/a1',
      'turn-1/call-plan-inflight',
    ],
  );
  // Unrelated rollout exec_command must not leak into paginated mode.
  assert.equal(
    detail.messages.some((m) => m.id.includes('call-exec')),
    false,
  );
  const plan1 = detail.messages.find((m) => m.id === 'turn-1/call-plan-1');
  assert.equal(plan1?.text, 'Initial plan');
  assert.equal(plan1?.at, t2);
  assert.deepEqual(plan1?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read code', status: 'in_progress' },
      { text: 'Write tests', status: 'pending' },
    ],
  });
  const planEvent = detail.messages.find((m) => m.id === 'turn-1/plan-update-0');
  assert.equal(planEvent?.text, '');
  assert.deepEqual(planEvent?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read code', status: 'completed' },
      { text: 'Write tests', status: 'in_progress' },
    ],
  });
  const failedPlan = detail.messages.find((m) => m.id === 'turn-1/call-plan-failed');
  assert.equal(failedPlan?.presentation?.kind, 'tool');
  if (failedPlan?.presentation?.kind === 'tool') {
    assert.equal(failedPlan.presentation.status, 'failed');
    assert.equal(failedPlan.presentation.bodyRef, undefined);
  }
  const inflight = detail.messages.find((m) => m.id === 'turn-1/call-plan-inflight');
  assert.equal(inflight?.text, '');
  assert.deepEqual(inflight?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read code', status: 'completed' },
      { text: 'Write tests', status: 'completed' },
    ],
  });

  // Legacy mode also deduplicates function_call + plan_update, keeps standalone plan_update and in-progress update_plan.
  const legacyThread: FullThread = {
    ...thread,
    historyMode: 'legacy',
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Build feature' }] },
          { id: 'a1', type: 'agentMessage', text: 'Progressing.' },
        ],
      },
    ],
  };
  const legacyAdapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) =>
        paginatedFixture(method, params, legacyThread) ?? { thread: legacyThread },
    },
  });
  const legacyDetail = await legacyAdapter.read('one');
  const legacyPlanIds = legacyDetail.messages
    .filter((m) => m.presentation?.kind === 'plan')
    .map((m) => m.id);
  assert.deepEqual(legacyPlanIds, [
    'turn-1/call-plan-1',
    'turn-1/call-plan-existing',
    'turn-1/plan-update-0',
    'turn-1/call-plan-inflight',
  ]);
});

test('Codex turn/plan/updated caches live plan for active turn, deduplicates once rollout syncs, and cleans up on turn end/close', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-live-plan-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'rollout-2026-12-16-one.jsonl');
  const row = (ts: string, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: ts, type, payload });
  const nowIso = () => new Date().toISOString();

  await writeFile(
    path,
    [
      row(nowIso(), 'session_meta', { id: 'one' }),
      row(nowIso(), 'event_msg', { type: 'task_started', turn_id: 'turn-live' }),
      row(nowIso(), 'event_msg', { type: 'user_message', message: 'Run plan' }),
    ].join('\n') + '\n',
  );

  const thread: FullThread = {
    ...base,
    path,
    historyMode: 'paginated',
    status: { type: 'active' },
    turns: [
      {
        id: 'turn-live',
        status: 'inProgress',
        items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Run plan' }] }],
      },
    ],
  };

  let emit!: (frame: unknown) => void;
  const adapter = createCodexAdapter({
    home,
    rpc: {
      observe(fn) {
        emit = fn;
        return () => {};
      },
      async request(method, params) {
        if (method === 'thread/loaded/list') return { data: ['one'] };
        return paginatedFixture(method, params, thread) ?? { thread };
      },
    },
  });
  t.after(() => adapter.close?.());

  const hints: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => hints.push(hint));
  t.after(stop);

  // 1. Live turn/plan/updated arrives before rollout flushes it.
  emit({
    method: 'turn/plan/updated',
    params: {
      threadId: 'one',
      turnId: 'turn-live',
      explanation: 'Step 1 active',
      plan: [
        { step: 'Audit code', status: 'inProgress' },
        { step: 'Apply patch', status: 'pending' },
      ],
    },
  });
  assert.ok(
    hints.some(
      (h) => h.nativeId === 'one' && h.scope === 'messages' && h.changedTurn === 'turn-live',
    ),
  );

  const liveRead1 = await adapter.read('one');
  const livePlans1 = liveRead1.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(livePlans1.length, 1);
  assert.equal(livePlans1[0].id, 'turn-live/live-plan');
  assert.equal(livePlans1[0].text, 'Step 1 active');
  assert.deepEqual(livePlans1[0].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Audit code', status: 'in_progress' },
      { text: 'Apply patch', status: 'pending' },
    ],
  });

  // 2. Second live update updates deterministic live-plan in place.
  emit({
    method: 'turn/plan/updated',
    params: {
      threadId: 'one',
      turnId: 'turn-live',
      explanation: null,
      plan: [
        { step: 'Audit code', status: 'completed' },
        { step: 'Apply patch', status: 'inProgress' },
      ],
    },
  });
  const liveRead2 = await adapter.read('one');
  const livePlans2 = liveRead2.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(livePlans2.length, 1);
  assert.equal(livePlans2[0].id, 'turn-live/live-plan');
  assert.equal(livePlans2[0].text, '');
  assert.deepEqual(livePlans2[0].presentation, {
    kind: 'plan',
    steps: [
      { text: 'Audit code', status: 'completed' },
      { text: 'Apply patch', status: 'in_progress' },
    ],
  });

  // 3. Once rollout flushes the exact update, read returns ONLY the rollout card (no duplicate!).
  await writeFile(
    path,
    [
      row(nowIso(), 'session_meta', { id: 'one' }),
      row(nowIso(), 'event_msg', { type: 'task_started', turn_id: 'turn-live' }),
      row(nowIso(), 'event_msg', { type: 'user_message', message: 'Run plan' }),
      row(nowIso(), 'response_item', {
        type: 'function_call',
        call_id: 'call-plan-synced',
        name: 'update_plan',
        arguments: JSON.stringify({
          plan: [
            { step: 'Audit code', status: 'completed' },
            { step: 'Apply patch', status: 'in_progress' },
          ],
        }),
      }),
      row(nowIso(), 'event_msg', {
        type: 'plan_update',
        plan: [
          { step: 'Audit code', status: 'completed' },
          { step: 'Apply patch', status: 'in_progress' },
        ],
      }),
      row(nowIso(), 'response_item', {
        type: 'function_call_output',
        call_id: 'call-plan-synced',
        output: 'Plan updated',
      }),
    ].join('\n') + '\n',
  );
  const syncedRead = await adapter.read('one');
  const syncedPlans = syncedRead.messages.filter((m) => m.presentation?.kind === 'plan');
  assert.equal(syncedPlans.length, 1);
  assert.equal(syncedPlans[0].id, 'turn-live/call-plan-synced');

  // 4. Turn ends + thread/closed clears live cache cleanly.
  emit({
    method: 'turn/completed',
    params: { threadId: 'one', turn: { id: 'turn-live', status: 'completed' } },
  });
  thread.turns[0].status = 'completed';
  thread.status = { type: 'idle' };
  const afterEnd = await adapter.read('one');
  assert.equal(afterEnd.messages.filter((m) => m.presentation?.kind === 'plan').length, 1);

  // If another live update arrives and thread/closed fires, live cache is evicted immediately.
  emit({
    method: 'turn/plan/updated',
    params: {
      threadId: 'one',
      turnId: 'turn-live',
      plan: [{ step: 'Transient', status: 'pending' }],
    },
  });
  emit({ method: 'thread/closed', params: { threadId: 'one' } });
  const afterClose = await adapter.read('one');
  assert.deepEqual(
    afterClose.messages.filter((m) => m.presentation?.kind === 'plan').map((m) => m.id),
    ['turn-live/call-plan-synced'],
  );
});

test('Codex live-plan without local rollout never occludes final_answer, paginated missing timestamps anchor by rollout order, and cancelled/legacy phase boundaries hold', async (t) => {
  // 1. Thread with NO local rollout receives turn/plan/updated -> final_answer -> turn/completed.
  const noRolloutThread: FullThread = {
    ...base,
    id: 'no-rollout',
    path: undefined,
    historyMode: 'paginated',
    status: { type: 'active' },
    turns: [
      {
        id: 't1',
        status: 'inProgress',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Summarize status' }] },
          { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Real final answer.' },
        ],
      },
    ],
  };
  let emit!: (frame: unknown) => void;
  const liveAdapter = createCodexAdapter({
    rpc: {
      observe(fn) {
        emit = fn;
        return () => {};
      },
      async request(method, params) {
        if (method === 'thread/loaded/list') return { data: ['no-rollout'] };
        return paginatedFixture(method, params, noRolloutThread) ?? { thread: noRolloutThread };
      },
    },
  });
  t.after(() => liveAdapter.close?.());
  const stop = await liveAdapter.observe!(() => {});
  t.after(stop);

  emit({
    method: 'turn/plan/updated',
    params: {
      threadId: 'no-rollout',
      turnId: 't1',
      plan: [{ step: 'Prepare summary', status: 'completed' }],
    },
  });
  // Even mid-turn when final_answer is already present, live-plan must precede final_answer so exchanges keep the reply.
  const midDetail = await liveAdapter.read('no-rollout');
  const midExchanges = selectExchanges(midDetail.messages);
  assert.equal(midExchanges.length, 1);
  assert.equal(midExchanges[0].answer[0]?.text, 'Real final answer.');

  // Once the turn completes without a rollout file, transient live-plan is cleared and never splits exchanges.
  emit({
    method: 'turn/completed',
    params: { threadId: 'no-rollout', turn: { id: 't1', status: 'completed' } },
  });
  noRolloutThread.turns[0].status = 'completed';
  noRolloutThread.status = { type: 'idle' };
  const doneDetail = await liveAdapter.read('no-rollout');
  const doneExchanges = selectExchanges(doneDetail.messages);
  assert.equal(doneExchanges.length, 1);
  assert.equal(doneExchanges[0].answer[0]?.text, 'Real final answer.');
  assert.equal(
    doneDetail.messages.some((m) => m.id === 't1/live-plan'),
    false,
  );

  // 2. Paginated items lacking startedAtMs still preserve rollout order relative to matched native plans.
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-anchor-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions');
  await mkdir(dir, { recursive: true });
  const rolloutPath = join(dir, 'rollout-2026-12-16-anchor.jsonl');
  const row = (ts: string, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: ts, type, payload });
  await writeFile(
    rolloutPath,
    [
      row('2026-12-16T05:00:00Z', 'session_meta', { id: 'anchor' }),
      row('2026-12-16T05:00:00Z', 'event_msg', { type: 'task_started', turn_id: 't-anchor' }),
      row('2026-12-16T05:00:00Z', 'event_msg', { type: 'user_message', message: 'Check order' }),
      row('2026-12-16T05:00:01Z', 'response_item', {
        type: 'function_call',
        call_id: 'call-old',
        name: 'update_plan',
        arguments: JSON.stringify({ plan: [{ step: 'A', status: 'pending' }] }),
      }),
      row('2026-12-16T05:00:02Z', 'response_item', {
        type: 'function_call',
        call_id: 'call-new',
        name: 'update_plan',
        arguments: JSON.stringify({ plan: [{ step: 'A', status: 'completed' }] }),
      }),
      row('2026-12-16T05:00:03Z', 'event_msg', { type: 'task_complete', turn_id: 't-anchor' }),
    ].join('\n') + '\n',
  );
  const anchorThread: FullThread = {
    ...base,
    id: 'anchor',
    path: rolloutPath,
    historyMode: 'paginated',
    turns: [
      {
        id: 't-anchor',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Check order' }] },
          // Native item already contains ONLY the newer call-new, without startedAtMs.
          {
            id: 'call-new',
            type: 'dynamicToolCall',
            status: 'completed',
            tool: 'update_plan',
            arguments: { plan: [{ step: 'A', status: 'completed' }] },
          },
        ],
      },
    ],
  };
  const anchorAdapter = createCodexAdapter({
    home,
    rpc: {
      request: async (method, params) =>
        paginatedFixture(method, params, anchorThread) ?? { thread: anchorThread },
    },
  });
  const anchored = await anchorAdapter.read('anchor');
  assert.deepEqual(
    anchored.messages.filter((m) => m.presentation?.kind === 'plan').map((m) => m.id),
    ['t-anchor/call-old', 't-anchor/call-new'],
  );

  // 3. Interrupted update_plan stays a tool; a plan does not assert a message phase.
  const legacyPhaseMsgs = history({
    ...base,
    historyMode: 'legacy',
    turns: [
      {
        id: 't-phase',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Do work' }] },
          { id: 'a-pre', type: 'agentMessage', text: 'Updating plan...' },
          {
            id: 'p-live',
            type: 'dynamicToolCall',
            tool: 'update_plan',
            arguments: { plan: [{ step: 'Step 1', status: 'in_progress' }] },
          },
          {
            id: 'p-cancelled',
            type: 'dynamicToolCall',
            status: 'interrupted',
            tool: 'update_plan',
            arguments: { plan: [{ step: 'Never ran', status: 'pending' }] },
          },
        ],
      },
    ],
  });
  assert.equal(legacyPhaseMsgs.find((m) => m.id === 't-phase/a-pre')?.phase, undefined);
  assert.equal(legacyPhaseMsgs.find((m) => m.id === 't-phase/p-live')?.presentation?.kind, 'plan');
  const cancelledPlan = legacyPhaseMsgs.find((m) => m.id === 't-phase/p-cancelled');
  assert.equal(cancelledPlan?.presentation?.kind, 'tool');
  if (cancelledPlan?.presentation?.kind === 'tool') {
    assert.equal(cancelledPlan.presentation.status, 'interrupted');
  }
});

test('Codex updatedAt converges across list, lookup, read, and readObserved via rollout mtime single source of truth', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-updated-at-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions');
  await mkdir(sessionsDir, { recursive: true });

  const rolloutPath = join(sessionsDir, 'rollout-2026-12-21-legacy-one.jsonl');
  const mtimeSec = 1_797_890_400;
  const staleReadSec = 1_797_886_800; // 1 hour earlier, matching app-server thread/read recency_at
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date(mtimeSec * 1000).toISOString(), type, payload });
  await writeFile(
    rolloutPath,
    [
      row('session_meta', { id: 'legacy-one' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: 'ping' }),
      row('event_msg', { type: 'agent_message', message: 'pong' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n',
  );
  await utimes(rolloutPath, mtimeSec, mtimeSec);

  const legacyThread: FullThread = {
    ...base,
    id: 'legacy-one',
    path: rolloutPath,
    historyMode: 'legacy',
    updatedAt: staleReadSec,
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: 'ping' }] },
          { id: 'item-2', type: 'agentMessage', text: 'pong' },
        ],
      },
    ],
  };
  const pathlessThread: FullThread = {
    ...base,
    id: 'paginated-no-file',
    path: undefined,
    historyMode: 'paginated',
    updatedAt: 1_797_800_000,
    turns: [],
  };

  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/list') {
          return {
            data: [
              // Real Codex app-server thread/list reports rollout mtime for legacy threads.
              { ...legacyThread, updatedAt: mtimeSec },
              pathlessThread,
            ],
            nextCursor: null,
          };
        }
        if (method === 'thread/read') {
          // Real Codex app-server thread/read reports stale created_at/recency_at.
          return {
            thread: params.threadId === legacyThread.id ? legacyThread : pathlessThread,
          };
        }
        const target = params.threadId === legacyThread.id ? legacyThread : pathlessThread;
        const page = paginatedFixture(method, params, target);
        if (page) return page;
        throw new Error(`unexpected RPC: ${method}`);
      },
    },
  });
  t.after(() => adapter.close?.());

  const expectedLegacyIso = new Date(mtimeSec * 1000).toISOString();
  const expectedPathlessIso = new Date(pathlessThread.updatedAt * 1000).toISOString();

  const listed = await adapter.list();
  const listedLegacy = listed.find((s) => s.nativeId === legacyThread.id);
  const listedPathless = listed.find((s) => s.nativeId === pathlessThread.id);
  assert.equal(listedLegacy?.updatedAt, expectedLegacyIso);
  assert.equal(listedPathless?.updatedAt, expectedPathlessIso);

  const lookedUp = await adapter.lookup(legacyThread.id);
  assert.equal(lookedUp.updatedAt, expectedLegacyIso);

  const readDetail = await adapter.read(legacyThread.id);
  assert.equal(readDetail.session.updatedAt, expectedLegacyIso);

  const observed = await adapter.readObserved!(legacyThread.id, {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(observed.detail.session.updatedAt, expectedLegacyIso);

  // Pathless paginated thread retains its exact thread.updatedAt without modification.
  assert.equal((await adapter.lookup(pathlessThread.id)).updatedAt, expectedPathlessIso);
  assert.equal((await adapter.read(pathlessThread.id)).session.updatedAt, expectedPathlessIso);
});

test('Codex legacy full read and readObserved paginate via thread/turns/list without bulk thread/read', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-legacy-pages-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions');
  await mkdir(sessionsDir, { recursive: true });

  const rolloutPath = join(sessionsDir, 'rollout-2026-12-21-large-legacy.jsonl');
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: '2026-12-21T10:00:00.000Z', type, payload });
  const rolloutRows = [row('session_meta', { id: 'large-legacy' })];
  const turns: FullThread['turns'] = [];
  for (let i = 0; i < 9; i++) {
    const turnId = `turn-${i}`;
    rolloutRows.push(
      row('event_msg', { type: 'task_started', turn_id: turnId }),
      row('event_msg', { type: 'user_message', message: `prompt ${i}` }),
    );
    if (i === 4) {
      rolloutRows.push(
        row('response_item', {
          type: 'function_call',
          call_id: 'call-mid',
          name: 'exec_command',
          arguments: '{"cmd":"pwd"}',
        }),
        row('response_item', {
          type: 'function_call_output',
          call_id: 'call-mid',
          output: '/workspace',
        }),
      );
    }
    rolloutRows.push(
      row('event_msg', { type: 'agent_message', message: `reply ${i}` }),
      row('event_msg', { type: 'task_complete', turn_id: turnId }),
    );
    turns.push({
      id: turnId,
      status: 'completed',
      items: [
        { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: `prompt ${i}` }] },
        { id: 'item-2', type: 'agentMessage', text: `reply ${i}` },
      ],
    });
  }
  await writeFile(rolloutPath, rolloutRows.join('\n') + '\n');

  const legacyThread: FullThread = {
    ...base,
    id: 'large-legacy',
    path: rolloutPath,
    historyMode: 'legacy',
    turns,
  };

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        calls.push({ method, params });
        if (method === 'thread/read') {
          assert.equal(
            params.includeTurns,
            false,
            'legacy full read/readObserved must never request bulk thread/read(includeTurns:true)',
          );
          const { turns: _omitted, ...header } = legacyThread;
          return { thread: header };
        }
        if (method === 'thread/turns/list') {
          assert.equal(params.itemsView, 'full');
          assert.equal(params.sortDirection, 'asc');
          assert.equal(params.limit, 4);
          return paginatedFixture(method, params, legacyThread);
        }
        throw new Error(`unexpected RPC: ${method}`);
      },
    },
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read('large-legacy');
  assert.equal(detail.turns?.length, 9);
  assert.ok(detail.messages.some((m) => m.id === 'turn-4/call-mid'));
  assert.equal(
    calls.filter((c) => c.method === 'thread/turns/list').length,
    3,
    '9 turns with limit=4 must take 3 bounded pages',
  );

  calls.length = 0;
  const observed = await adapter.readObserved!('large-legacy', {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(observed.history, undefined);
  assert.equal(observed.detail.turns?.length, 9);
  assert.ok(observed.detail.messages.some((m) => m.id === 'turn-4/call-mid'));
  assert.equal(calls.filter((c) => c.method === 'thread/turns/list').length, 3);
});

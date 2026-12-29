import assert from 'node:assert/strict';
import test from 'node:test';
import { imageFromRows } from '../src/images.ts';
import { convertMessages, latestOpenTurn, unfinishedTurns } from '../src/timeline.ts';
import { projectTurns } from '../src/turns.ts';
import { selectExchanges } from '@ai-pier/core/timeline';

const id = 'session-id';
function row(uuid: string, type: 'assistant' | 'user' | 'system', content: unknown) {
  return {
    uuid,
    type,
    session_id: id,
    message: { content },
    parent_tool_use_id: null,
    parent_agent_id: null,
  };
}

test('an unfinished native tool call does not promote progress text to a final answer', () => {
  const input = row('question', 'user', 'What is this?');
  const commentary = row('progress', 'assistant', [{ type: 'text', text: 'I will inspect it.' }]);
  const call = row('tool', 'assistant', [
    { type: 'tool_use', id: 'call', name: 'Agent', input: {} },
  ]);
  const tool = { ...call, message: { ...call.message, stop_reason: 'tool_use' } };
  const rows = [input, commentary, tool];
  assert.deepEqual(unfinishedTurns(rows), [{ id: 'question', latest: true }]);
  const exchange = selectExchanges(convertMessages(rows, id), {
    turns: [{ id: 'question', status: 'incomplete' }],
  })[0];
  assert.deepEqual(
    exchange.answer.map((message) => [message.text, message.phase]),
    [['I will inspect it.', 'commentary']],
  );
  assert.ok(!exchange.steps.some((message) => message.text === 'I will inspect it.'));
  assert.equal(exchange.turn?.status, 'incomplete');
  const reply = row('final', 'assistant', [{ type: 'text', text: 'It is a workspace.' }]);
  const final = { ...reply, message: { ...reply.message, stop_reason: 'end_turn' } };
  assert.deepEqual(unfinishedTurns([...rows, final]), []);
  assert.equal(
    selectExchanges(convertMessages([...rows, final], id))[0].answer.at(-1)?.text,
    'It is a workspace.',
  );
});

test('only top-level assistant stops close a prompt, and an API error wins over a normal stop', () => {
  const startedAt = '2026-01-01T00:00:00Z';
  const completedAt = '2026-01-01T00:00:05Z';
  const prompt = { ...row('first', 'user', 'inspect'), timestamp: startedAt };
  const answer = {
    ...row('answer', 'assistant', 'done'),
    message: { content: 'done', stop_reason: 'end_turn' },
    timestamp: completedAt,
  };
  const rows = [
    prompt,
    { ...answer, parent_agent_id: 'child' },
    { ...answer, is_meta: true },
    { ...answer, message: { content: 'partial', stop_reason: null } },
  ];
  assert.equal(projectTurns(rows).turns.get('first')?.status, 'running');
  const tool = { ...answer, message: { content: 'working', stop_reason: 'tool_use' } };
  const { turns } = projectTurns([
    ...rows,
    answer,
    tool,
    { ...prompt, uuid: 'second' },
    { ...answer, isApiErrorMessage: true },
  ]);
  assert.deepEqual(
    [...turns.values()],
    [
      { id: 'first', status: 'incomplete', startedAt },
      { id: 'second', status: 'failed', startedAt, completedAt },
    ],
  );
});

test('only native compaction records mark a context boundary', () => {
  const input = row('question', 'user', '上下文已压缩');
  for (const boundary of [
    { ...row('compact', 'user', 'summary'), isCompactSummary: true },
    row('block', 'assistant', [{ type: 'compaction', content: 'summary' }]),
  ]) {
    const messages = convertMessages([input, boundary], id);
    assert.equal(messages[0].contextCompacted, undefined);
    assert.equal(messages[1].contextCompacted, true);
    assert.equal(messages[1].turnId, 'question');
  }
});

test('an active native turn continues across the SDK compacted branch', () => {
  const compact = {
    ...row('compact', 'user', 'summary'),
    isCompactSummary: true,
    is_meta: true,
    timestamp: '2026-12-09T11:33:04.430Z',
  };
  const call = {
    ...row('tool', 'assistant', [{ type: 'tool_use', id: 'call', name: 'Read', input: {} }]),
    timestamp: '2026-12-09T11:33:14.001Z',
  };
  const answer = {
    ...row('answer', 'assistant', [{ type: 'text', text: 'done' }]),
    message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
    timestamp: '2026-12-09T11:33:20.001Z',
  };
  assert.equal(latestOpenTurn([compact]), undefined);
  assert.deepEqual(latestOpenTurn([compact, call]), {
    id: 'compact',
    startedAt: compact.timestamp,
    changedAt: call.timestamp,
    compacted: true,
  });
  assert.equal(latestOpenTurn([compact, call, answer]), undefined);
});

test('interleaved calls keep their original positions, actual result, edits and call identity', () => {
  const rows = [
    row('question', 'user', '检查文档'),
    row('a', 'assistant', [
      { type: 'text', text: '开始' },
      {
        type: 'tool_use',
        id: 'edit',
        name: 'Edit',
        input: { file_path: 'readme.md', old_string: 'before', new_string: 'after' },
      },
      { type: 'server_tool_use', id: 'search', name: 'web_search', input: { query: 'example' } },
      { type: 'text', text: '执行中' },
    ]),
    row('s', 'assistant', [
      {
        type: 'web_search_tool_result',
        tool_use_id: 'search',
        content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' },
      },
    ]),
    row('r', 'user', [{ type: 'tool_result', tool_use_id: 'edit', content: 'ok' }]),
    row('b', 'assistant', [
      {
        type: 'mcp_tool_use',
        id: 'call',
        name: 'read',
        server_name: 'documents',
        input: { key: 'a' },
      },
    ]),
    row('c', 'user', [
      {
        type: 'mcp_tool_result',
        tool_use_id: 'call',
        is_error: true,
        content: [{ type: 'text', text: 'denied' }],
      },
    ]),
    row('d', 'user', [{ type: 'tool_result', tool_use_id: 'old', content: 'prior result' }]),
    row('e', 'assistant', [
      { type: 'tool_use', id: 'open', name: 'Bash', input: { command: 'pwd' } },
    ]),
  ];
  const messages = convertMessages(rows, id);
  assert.deepEqual(
    messages.map((m) => m.id),
    ['question:0', 'a:0', 'a:1', 'a:2', 'a:3', 'b:0', 'd:0', 'e:0'],
  );
  assert.ok(messages.every((m) => m.turnId === 'question'));
  const tools = messages.map((m) => m.presentation).filter((p) => p?.kind === 'tool');
  assert.deepEqual(
    tools.map((t) => [t.name, t.callId, t.status]),
    [
      ['Edit', 'edit', 'completed'],
      ['web_search', 'search', 'failed'],
      ['documents/read', 'call', 'failed'],
      ['tool_result', 'old', 'completed'],
      ['Bash', 'open', 'unknown'],
    ],
  );
  assert.deepEqual(tools[0].changes, [
    { path: 'readme.md', kind: 'edit', before: 'before', after: 'after' },
  ]);
  assert.deepEqual(tools[1].output, {
    type: 'web_search_tool_result_error',
    error_code: 'too_many_requests',
  });
  assert.deepEqual(tools[2].output, ['denied']);
});

test('keeps native cancellation and exit codes, never marks a rejected or rewritten edit as applied', () => {
  const denied = [{ id: 'edit', non_execution_kind: 'interrupted' }];
  const rows = [
    row('a', 'assistant', [
      { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: 'a' } },
      { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: 'b' } },
    ]),
    {
      ...row('b', 'user', [{ type: 'tool_result', tool_use_id: 'edit', content: 'stopped' }]),
      tool_result_meta: denied,
    },
    {
      ...row('c', 'user', [{ type: 'tool_result', tool_use_id: 'write', content: 'ok' }]),
      tool_result_meta: [{ id: 'write', input_changed: true }],
    },
    row('d', 'assistant', [
      {
        type: 'bash_code_execution_tool_result',
        tool_use_id: 'bash',
        content: {
          type: 'bash_code_execution_result',
          return_code: 2,
          stderr: 'error',
          stdout: '',
        },
      },
    ]),
  ];
  const tools = convertMessages(rows, id)
    .map((m) => m.presentation)
    .filter((p) => p?.kind === 'tool');
  assert.equal(tools[0].status, 'interrupted');
  assert.deepEqual(tools[0].output, { content: 'stopped', reason: 'interrupted' });
  assert.equal(tools[0].changes, undefined);
  assert.equal(tools[1].changes, undefined);
  assert.equal(tools[2].exitCode, 2);
  assert.equal(tools[2].status, 'failed');
});

test('exposes visible reasoning, attachment metadata and known output fields while omitting opaque payloads', () => {
  const rows = [
    row('a', 'assistant', [
      { type: 'thinking', thinking: '可显示的摘要', signature: 'secret-signature' },
      { type: 'redacted_thinking', data: 'secret-redacted' },
      { type: 'thinking', display: 'omitted', thinking: 'secret-omitted' },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'secret-file' } },
      { type: 'unknown-future-block', payload: 'secret-extra' },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'detached',
        content: [
          {
            type: 'web_search_result',
            title: 'Title',
            url: 'https://example.org',
            encrypted_content: 'secret-index',
          },
        ],
      },
      {
        type: 'tool_result',
        tool_use_id: 'attachment',
        content: [
          {
            type: 'image',
            source: { type: 'base64', data: 'secret-image', media_type: 'image/png' },
          },
        ],
      },
    ]),
    { ...row('summary', 'user', 'secret-context'), isCompactSummary: true },
  ];
  const messages = convertMessages(rows, id);
  assert.equal(messages[0].text, '可显示的摘要');
  assert.deepEqual(messages[1].presentation, { kind: 'reasoning', redacted: true });
  assert.deepEqual(messages[2].presentation, { kind: 'reasoning', redacted: true });
  assert.equal(messages[3].presentation?.kind, 'attachment');
  assert.equal(messages.find((m) => m.id === 'summary:0')?.role, 'system');
  assert.ok(!JSON.stringify(messages).includes('secret-'));
  assert.ok(JSON.stringify(messages).includes('https://example.org'));
  assert.throws(() => convertMessages(rows, 'different-session'), {
    code: 'source_identity_mismatch',
  });
});

test('user and tool-result photos have different stable scoped refs and reveal no base64 in history', () => {
  const image = (data: string) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: Buffer.from(data).toString('base64') },
  });
  const rows = [
    row('user', 'user', [{ type: 'text', text: 'input' }, image('private-input-image')]),
    row('agent', 'assistant', [
      { type: 'tool_use', id: 'call', name: 'Read', input: { file_path: 'sample.png' } },
    ]),
    row('result', 'user', [
      { type: 'tool_result', tool_use_id: 'call', content: [image('private-tool-image')] },
    ]),
  ];
  const history = convertMessages(rows, id);
  const photos = history.flatMap((m) =>
    m.presentation?.kind === 'attachment' && m.presentation.imageKey
      ? [
          {
            id: m.id,
            role: m.role,
            source: m.presentation.imageSource,
            key: m.presentation.imageKey,
          },
        ]
      : [],
  );
  assert.deepEqual(
    photos.map((p) => [p.id, p.role, p.source]),
    [
      ['user:1', 'user', 'input'],
      ['result:0/image/0', 'tool', 'viewed'],
    ],
  );
  assert.equal(
    Buffer.from(imageFromRows(rows, id, photos[0].key)).toString(),
    'private-input-image',
  );
  assert.equal(
    Buffer.from(imageFromRows(rows, id, photos[1].key)).toString(),
    'private-tool-image',
  );
  assert.doesNotMatch(JSON.stringify(history), /cHJpdmF0Z/);
  assert.throws(() => imageFromRows(rows, id, 'f'.repeat(64)), { code: 'image_unavailable' });
  assert.throws(() => imageFromRows(rows, 'other', photos[0].key), {
    code: 'source_identity_mismatch',
  });
});

test('Claude file and notebook reads expose their native target, and namespaced MCP calls keep their own semantics', () => {
  const history = convertMessages(
    [
      row('assistant', 'assistant', [
        { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/project/a.md' } },
        {
          type: 'tool_use',
          id: 'b',
          name: 'NotebookRead',
          input: { notebook_path: '/project/a.ipynb' },
        },
        {
          type: 'mcp_tool_use',
          id: 'c',
          name: 'Read',
          server_name: 'foreign',
          input: { file_path: '/ignored' },
        },
      ]),
    ],
    id,
  );
  assert.deepEqual(
    history.map((m) =>
      m.presentation?.kind === 'tool' ? [m.presentation.actionKind, m.presentation.readPath] : null,
    ),
    [
      ['read', '/project/a.md'],
      ['read', '/project/a.ipynb'],
      [undefined, undefined],
    ],
  );
});

test('derives commentary vs final_answer phase from Claude tool calls, stop_reason, and split message groups without tagging non-assistant/meta rows', () => {
  const image = (data: string) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: Buffer.from(data).toString('base64') },
  });
  const rows = [
    // User text + 2 images must share sourceMessageId and stay in ONE exchange.
    row('u-1', 'user', [
      { type: 'text', text: 'Inspect both shots' },
      image('img-a'),
      image('img-b'),
    ]),
    // Split per-block provider response sharing message.id (thinking -> text -> tool_use).
    {
      ...row('a-think', 'assistant', [{ type: 'thinking', thinking: 'Planning' }]),
      message: {
        id: 'msg_1',
        content: [{ type: 'thinking', thinking: 'Planning' }],
        stop_reason: null,
      },
    },
    {
      ...row('a-split-text', 'assistant', [{ type: 'text', text: 'Checking files first.' }]),
      message: {
        id: 'msg_1',
        content: [{ type: 'text', text: 'Checking files first.' }],
        stop_reason: null,
      },
    },
    {
      ...row('a-split-tool', 'assistant', [
        { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a.ts' } },
      ]),
      message: {
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a.ts' } }],
        stop_reason: 'tool_use',
      },
    },
    row('r-1', 'user', [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }]),
    // Combined row with text + mcp_tool_use -> commentary.
    {
      ...row('a-combined', 'assistant', [
        { type: 'text', text: 'Querying MCP...' },
        { type: 'mcp_tool_use', id: 'c2', name: 'lookup', server_name: 'docs', input: {} },
      ]),
      message: {
        id: 'msg_2',
        content: [
          { type: 'text', text: 'Querying MCP...' },
          { type: 'mcp_tool_use', id: 'c2', name: 'lookup', server_name: 'docs', input: {} },
        ],
        stop_reason: 'tool_use',
      },
    },
    row('r-2', 'user', [{ type: 'mcp_tool_result', tool_use_id: 'c2', content: 'found' }]),
    // Pure text row with explicit stop_reason='tool_use' -> commentary.
    {
      ...row('a-stop-tool', 'assistant', [{ type: 'text', text: 'Preparing next call...' }]),
      message: {
        id: 'msg_3',
        content: [{ type: 'text', text: 'Preparing next call...' }],
        stop_reason: 'tool_use',
      },
    },
    // First final answer in turn (end_turn).
    {
      ...row('a-final-1', 'assistant', [{ type: 'text', text: 'Phase 1 complete.' }]),
      message: {
        id: 'msg_4',
        content: [{ type: 'text', text: 'Phase 1 complete.' }],
        stop_reason: 'end_turn',
      },
    },
    // Meta and system rows must never receive phase.
    { ...row('meta-1', 'assistant', [{ type: 'text', text: 'Meta note' }]), is_meta: true },
    row('sys-1', 'system', [{ type: 'text', text: 'System notice' }]),
    // Second final answer in same turn (max_tokens / stop_sequence).
    {
      ...row('a-final-2', 'assistant', [{ type: 'text', text: 'Phase 2 complete.' }]),
      message: {
        id: 'msg_5',
        content: [{ type: 'text', text: 'Phase 2 complete.' }],
        stop_reason: 'max_tokens',
      },
    },
  ];

  const messages = convertMessages(rows, id);
  const byId = (msgId: string) => messages.find((m) => m.id === msgId);

  // User text + 2 images share sourceMessageId 'u-1' and stay in 1 exchange.
  const userMsgs = messages.filter((m) => m.role === 'user');
  assert.equal(userMsgs.length, 3);
  assert.deepEqual(
    userMsgs.map((m) => m.sourceMessageId),
    ['u-1', 'u-1', 'u-1'],
  );
  const exchanges = selectExchanges(messages);
  // User text + 2 images stay unified on exchanges[0].prompt; 2 final_answer replies split into 2 exchanges.
  assert.equal(exchanges.length, 2);
  assert.equal(exchanges[0].prompt.length, 3);
  assert.equal(exchanges[0].answer.at(-1)?.id, 'a-final-1:0');
  assert.equal(exchanges[1].prompt.length, 0);
  assert.equal(exchanges[1].answer[0]?.id, 'a-final-2:0');

  // Phase assertions across commentary, multi-final_answer, reasoning, tool, meta, system, user.
  assert.equal(byId('u-1:0')?.phase, undefined);
  assert.equal(byId('a-think:0')?.phase, undefined);
  assert.equal(byId('a-split-text:0')?.phase, 'commentary');
  assert.equal(byId('a-split-tool:0')?.phase, undefined);
  assert.equal(byId('a-combined:0')?.phase, 'commentary');
  assert.equal(byId('a-stop-tool:0')?.phase, 'commentary');
  assert.equal(byId('a-final-1:0')?.phase, 'final_answer');
  assert.equal(byId('meta-1:0')?.role, 'system');
  assert.equal(byId('meta-1:0')?.phase, undefined);
  assert.equal(byId('sys-1:0')?.phase, undefined);
  assert.equal(byId('a-final-2:0')?.phase, 'final_answer');
});

test('Claude TodoWrite projects optimistic plan, respects newTodos, reverts on failure, and ignores empty or MCP calls', () => {
  const rows = [
    row('u1', 'user', 'Track todos'),
    row('a1', 'assistant', [
      {
        type: 'tool_use',
        id: 'todo-ok',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Draft spec', status: 'done', activeForm: 'Drafting spec' },
            { content: '', activeForm: 'Coding patch', status: 'inProgress' },
            { content: 'Run tests', status: 'todo' },
          ],
        },
      },
      {
        type: 'tool_use',
        id: 'todo-fail',
        name: 'TodoWrite',
        input: { todos: [{ content: 'Should revert', status: 'pending' }] },
      },
      {
        type: 'tool_use',
        id: 'todo-denied',
        name: 'TodoWrite',
        input: { todos: [{ content: 'Denied todo', status: 'pending' }] },
      },
      {
        type: 'tool_use',
        id: 'todo-empty',
        name: 'TodoWrite',
        input: { todos: [] },
      },
      {
        type: 'mcp_tool_use',
        id: 'todo-mcp',
        name: 'TodoWrite',
        server_name: 'foreign',
        input: { todos: [{ content: 'External tool', status: 'pending' }] },
      },
      {
        type: 'tool_use',
        id: 'todo-inflight',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Live step', status: 'in_progress' },
            { content: 'Skipped step', status: 'skipped' },
            { content: 'Canceled step', status: 'canceled' },
          ],
        },
      },
    ]),
    {
      ...row('r1', 'user', [
        { type: 'tool_result', tool_use_id: 'todo-ok', content: 'Todos modified' },
      ]),
      toolUseResult: {
        newTodos: [
          { content: 'Draft spec', status: 'completed', activeForm: 'Drafting spec' },
          { content: 'Code patch (server adjusted)', status: 'in_progress', activeForm: 'Coding' },
          { content: 'Run tests', status: 'pending', activeForm: 'Running tests' },
        ],
      },
    },
    row('r2', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'todo-fail',
        is_error: true,
        content: 'Invalid todo payload',
      },
    ]),
    {
      ...row('r3', 'user', [
        { type: 'tool_result', tool_use_id: 'todo-denied', content: 'Rejected by user' },
      ]),
      tool_result_meta: [{ id: 'todo-denied', non_execution_kind: 'denied' }],
    },
    row('r4', 'user', [{ type: 'tool_result', tool_use_id: 'todo-empty', content: 'Cleared' }]),
  ];

  const messages = convertMessages(rows, id);
  const byId = (msgId: string) => messages.find((m) => m.id === msgId);

  const ok = byId('a1:0');
  assert.ok(ok);
  assert.equal(ok.role, 'assistant');
  assert.equal(ok.nativeType, 'plan');
  assert.equal(ok.text, '');
  assert.deepEqual(ok.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Draft spec', status: 'completed' },
      { text: 'Code patch (server adjusted)', status: 'in_progress' },
      { text: 'Run tests', status: 'pending' },
    ],
  });

  const failed = byId('a1:1');
  assert.ok(failed);
  assert.equal(failed.role, 'tool');
  assert.equal(failed.nativeType, 'tool_use');
  assert.equal(failed.presentation?.kind, 'tool');
  if (failed.presentation?.kind === 'tool') {
    assert.equal(failed.presentation.status, 'failed');
    assert.equal(failed.presentation.output, 'Invalid todo payload');
  }

  const denied = byId('a1:2');
  assert.ok(denied);
  assert.equal(denied.role, 'tool');
  assert.equal(denied.presentation?.kind, 'tool');
  if (denied.presentation?.kind === 'tool') {
    assert.equal(denied.presentation.status, 'failed');
  }

  // Empty todos and foreign MCP TodoWrite remain normal tools.
  assert.equal(byId('a1:3')?.presentation?.kind, 'tool');
  assert.equal(byId('a1:4')?.presentation?.kind, 'tool');

  // In-flight TodoWrite without tool_result yet is optimistically rendered as plan.
  const inflight = byId('a1:5');
  assert.ok(inflight);
  assert.equal(inflight.role, 'assistant');
  assert.equal(inflight.nativeType, 'plan');
  assert.equal(inflight.text, '');
  assert.deepEqual(inflight.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Live step', status: 'in_progress' },
      { text: 'Skipped step', status: 'skipped' },
      { text: 'Canceled step', status: 'cancelled' },
    ],
  });
});

test('Claude TaskCreate, TaskUpdate, TaskList accumulate ordered snapshots, roll back failures, skip empty deleted plans, and reset on history_gap', () => {
  const rows = [
    row('u1', 'user', 'Build incrementally'),
    // 1. TaskCreate returning structured object { task: { id, subject } }
    row('a1', 'assistant', [
      {
        type: 'tool_use',
        id: 'tc-1',
        name: 'TaskCreate',
        input: { subject: 'Read docs', description: 'Inspect specification' },
      },
    ]),
    row('r1', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'tc-1',
        content: JSON.stringify({ task: { id: 'task-10', subject: 'Read docs' } }),
      },
    ]),
    // 2. TaskCreate falling back to description and binding ID from plain text "Task #11 created..."
    row('a2', 'assistant', [
      {
        type: 'tool_use',
        id: 'tc-2',
        name: 'TaskCreate',
        input: { description: 'Write implementation' },
      },
    ]),
    row('r2', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'tc-2',
        content: 'Task #11 created successfully: Write implementation',
      },
    ]),
    // 3. Failed TaskCreate must revoke addition and revert to failed tool.
    row('a3', 'assistant', [
      {
        type: 'tool_use',
        id: 'tc-bad',
        name: 'TaskCreate',
        input: { subject: 'Should vanish' },
      },
    ]),
    row('r3', 'user', [
      { type: 'tool_result', tool_use_id: 'tc-bad', is_error: true, content: 'Quota exceeded' },
    ]),
    // 4. TaskUpdate status + subject
    row('a4', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-1',
        name: 'TaskUpdate',
        input: { taskId: 'task-10', status: 'in_progress', subject: 'Read core docs' },
      },
    ]),
    row('r4', 'user', [
      { type: 'tool_result', tool_use_id: 'tu-1', content: 'Updated task #task-10' },
    ]),
    // 5. Failed TaskUpdate (via structured success: false) must roll back state and revert to failed tool!
    row('a5', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-fail',
        name: 'TaskUpdate',
        input: { taskId: 'task-10', status: 'completed' },
      },
    ]),
    row('r5', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'tu-fail',
        content: JSON.stringify({ success: false, taskId: 'task-10', error: 'Locked' }),
      },
    ]),
    // 6. TaskUpdate deleting task 11 -> task-10 stays in_progress (rolled back from step 5!).
    row('a6', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-del-1',
        name: 'TaskUpdate',
        input: { taskId: '11', status: 'deleted' },
      },
    ]),
    row('r6', 'user', [{ type: 'tool_result', tool_use_id: 'tu-del-1', content: 'Deleted' }]),
    // 7. Deleting the last remaining task must NOT output an empty plan, and if it fails, restores task-10!
    row('a7', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-del-last-fail',
        name: 'TaskUpdate',
        input: { taskId: 'task-10', status: 'deleted' },
      },
    ]),
    row('r7', 'user', [
      { type: 'tool_result', tool_use_id: 'tu-del-last-fail', is_error: true, content: 'Denied' },
    ]),
    // 8. Now actually delete task-10 -> empty snapshot stays lightweight completed tool (no empty plan).
    row('a8', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-del-last-ok',
        name: 'TaskUpdate',
        input: { taskId: 'task-10', status: 'deleted' },
      },
    ]),
    row('r8', 'user', [{ type: 'tool_result', tool_use_id: 'tu-del-last-ok', content: 'Deleted' }]),
    // 9. TaskList backfills missing tasks without altering TaskList's own tool presentation.
    row('a9', 'assistant', [{ type: 'tool_use', id: 'tl-1', name: 'TaskList', input: {} }]),
    row('r9', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'tl-1',
        content: JSON.stringify({
          tasks: [
            { id: '20', subject: 'Backfilled A', status: 'completed' },
            { id: '21', subject: 'Backfilled B', status: 'pending' },
          ],
        }),
      },
    ]),
    row('a10', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-after-list',
        name: 'TaskUpdate',
        input: { taskId: '21', status: 'in_progress' },
      },
    ]),
    row('r10', 'user', [{ type: 'tool_result', tool_use_id: 'tu-after-list', content: 'Updated' }]),
    // 10. history_gap clears the task table cleanly.
    { ...row('gap', 'system', ''), history_gap: true },
    row('a11', 'assistant', [
      {
        type: 'tool_use',
        id: 'tc-after-gap',
        name: 'TaskCreate',
        input: { subject: 'Fresh post-gap task' },
      },
    ]),
  ];

  const messages = convertMessages(rows, id);
  const byId = (msgId: string) => messages.find((m) => m.id === msgId);

  assert.deepEqual(byId('a1:0')?.presentation, {
    kind: 'plan',
    steps: [{ text: 'Read docs', status: 'pending' }],
  });
  assert.deepEqual(byId('a2:0')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read docs', status: 'pending' },
      { text: 'Write implementation', status: 'pending' },
    ],
  });
  const a3 = byId('a3:0');
  assert.equal(a3?.role, 'tool');
  assert.equal(a3?.presentation?.kind, 'tool');
  if (a3?.presentation?.kind === 'tool') {
    assert.equal(a3.presentation.status, 'failed');
  }
  assert.deepEqual(byId('a4:0')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read core docs', status: 'in_progress' },
      { text: 'Write implementation', status: 'pending' },
    ],
  });
  const a5 = byId('a5:0');
  assert.equal(a5?.role, 'tool');
  assert.equal(a5?.presentation?.kind, 'tool');
  if (a5?.presentation?.kind === 'tool') {
    assert.equal(a5.presentation.status, 'failed');
  }
  // Because step 5 failed and rolled back, task-10 is STILL in_progress when step 6 deletes task 11!
  assert.deepEqual(byId('a6:0')?.presentation, {
    kind: 'plan',
    steps: [{ text: 'Read core docs', status: 'in_progress' }],
  });
  // Step 7 failed to delete last task -> failed tool, and task-10 was restored so step 8 could delete it.
  const a7 = byId('a7:0');
  assert.equal(a7?.presentation?.kind, 'tool');
  if (a7?.presentation?.kind === 'tool') {
    assert.equal(a7.presentation.status, 'failed');
  }
  // Step 8 deleted the last task -> empty snapshot stays a completed tool (no empty plan).
  const a8 = byId('a8:0');
  assert.equal(a8?.presentation?.kind, 'tool');
  if (a8?.presentation?.kind === 'tool') {
    assert.equal(a8.presentation.status, 'completed');
  }
  // Step 9 TaskList stays tool, but backfills tasks 20 & 21 for step 10 TaskUpdate!
  assert.equal(byId('a9:0')?.presentation?.kind, 'tool');
  assert.deepEqual(byId('a10:0')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Backfilled A', status: 'completed' },
      { text: 'Backfilled B', status: 'in_progress' },
    ],
  });
  // After history_gap, previous tasks are cleared; in-flight TaskCreate starts fresh.
  assert.deepEqual(byId('a11:0')?.presentation, {
    kind: 'plan',
    steps: [{ text: 'Fresh post-gap task', status: 'pending' }],
  });
});

test('Claude parallel TaskUpdate rollback recomputes subsequent snapshots accurately and TaskList refreshes known task state', () => {
  const rows = [
    row('u1', 'user', 'Run parallel updates'),
    row('c1', 'assistant', [
      { type: 'tool_use', id: 'tc-a', name: 'TaskCreate', input: { subject: 'Task A' } },
      { type: 'tool_use', id: 'tc-b', name: 'TaskCreate', input: { subject: 'Task B' } },
    ]),
    row('cr1', 'user', [
      { type: 'tool_result', tool_use_id: 'tc-a', content: 'Task #1 created' },
      { type: 'tool_result', tool_use_id: 'tc-b', content: 'Task #2 created' },
    ]),
    // Parallel batch: A -> completed (will FAIL) + B -> in_progress (will SUCCEED, even settling out-of-order first!).
    row('u-par', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-a-fail',
        name: 'TaskUpdate',
        input: { taskId: '1', status: 'completed', subject: 'Task A renamed' },
      },
      {
        type: 'tool_use',
        id: 'tu-b-ok',
        name: 'TaskUpdate',
        input: { taskId: '2', status: 'in_progress' },
      },
    ]),
    row('ur-b', 'user', [{ type: 'tool_result', tool_use_id: 'tu-b-ok', content: 'Updated #2' }]),
    row('ur-a', 'user', [
      { type: 'tool_result', tool_use_id: 'tu-a-fail', is_error: true, content: 'Update failed' },
    ]),
    // TaskList explicitly reports refreshed subject/status for existing Task #1 and adds Task #3.
    row('tl', 'assistant', [{ type: 'tool_use', id: 'tl-sync', name: 'TaskList', input: {} }]),
    row('tlr', 'user', [
      {
        type: 'tool_result',
        tool_use_id: 'tl-sync',
        content: JSON.stringify({
          tasks: [
            { id: '1', subject: 'Task A synced', status: 'completed' },
            { id: '3', subject: 'Task C', status: 'pending' },
          ],
        }),
      },
    ]),
    row('u-after-tl', 'assistant', [
      {
        type: 'tool_use',
        id: 'tu-c',
        name: 'TaskUpdate',
        input: { taskId: '3', status: 'in_progress' },
      },
    ]),
    row('ur-c', 'user', [{ type: 'tool_result', tool_use_id: 'tu-c', content: 'Updated #3' }]),
  ];

  const messages = convertMessages(rows, id);
  const byId = (msgId: string) => messages.find((m) => m.id === msgId);

  // Failed TaskUpdate A reverted to failed tool, and sibling TaskUpdate B's snapshot dropped A's failed rename & status!
  const failedA = byId('u-par:0');
  assert.equal(failedA?.role, 'tool');
  assert.equal(failedA?.presentation?.kind, 'tool');
  if (failedA?.presentation?.kind === 'tool') {
    assert.equal(failedA.presentation.status, 'failed');
  }
  assert.deepEqual(byId('u-par:1')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Task A', status: 'pending' },
      { text: 'Task B', status: 'in_progress' },
    ],
  });

  // Historical snapshots before the parallel batch remain intact.
  assert.deepEqual(byId('c1:1')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Task A', status: 'pending' },
      { text: 'Task B', status: 'pending' },
    ],
  });

  // After TaskList synced Task #1 and added Task #3, TaskUpdate #3 shows Task #1's updated subject/status.
  assert.deepEqual(byId('u-after-tl:0')?.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Task A synced', status: 'completed' },
      { text: 'Task B', status: 'in_progress' },
      { text: 'Task C', status: 'in_progress' },
    ],
  });
});

test('AskUserQuestion upgrades the paired native call using structured answers before text', () => {
  const questions = [
    {
      question: 'Cities?',
      multiSelect: true,
      options: [{ label: 'Paris, TX' }, { label: 'London' }],
    },
    { question: 'When?', options: [{ label: 'Today' }] },
  ];
  const call = row('ask', 'assistant', [
    { type: 'tool_use', name: 'AskUserQuestion', id: 'q', input: { questions } },
  ]);
  const result = (content: string, is_error = false) =>
    row('answer', 'user', [{ type: 'tool_result', tool_use_id: 'q', content, is_error }]);
  const text =
    'User has answered your questions: "Cities?"="London", "When?"="Today". You can now continue.';
  const answers = { 'Cities?': 'Paris, TX, London', 'When?': 'Tomorrow' };
  const messages = convertMessages([call, { ...result(text), toolUseResult: { answers } }], id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 'ask:0');
  assert.match(messages[0].text, /Tomorrow/);
  assert.deepEqual(messages[0].presentation, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Cities?', answers: ['Paris, TX', 'London'] },
      { question: 'When?', answers: ['Tomorrow'], writeIn: true },
    ],
  });
  assert.deepEqual(convertMessages([call, result(text)], id)[0].presentation, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Cities?', answers: ['London'] },
      { question: 'When?', answers: ['Today'] },
    ],
  });
  for (const rows of [[call], [call, result('unrecognized')], [call, result(text, true)]]) {
    assert.equal(convertMessages(rows, id)[0].presentation?.kind, 'tool');
  }
});

function answeredQuestions(questions: unknown[], toolUseResult: unknown, content = 'Result') {
  const call = row('ask', 'assistant', [
    { type: 'tool_use', name: 'AskUserQuestion', id: 'q', input: { questions } },
  ]);
  const result = row('answer', 'user', [{ type: 'tool_result', tool_use_id: 'q', content }]);
  return convertMessages([call, { ...result, toolUseResult }], id)[0].presentation;
}

test('AskUserQuestion treats native no-preference and unanswered annotations as skips', () => {
  const questions = ['One?', 'Two?'].map((question) => ({ question, options: [{ label: 'A' }] }));
  for (const unanswered of ['skipped', 'replied_in_chat', 'dismissed']) {
    const result = {
      answers: { 'One?': '[No preference]', 'Two?': 'A' },
      annotations: { 'Two?': { unanswered } },
    };
    assert.deepEqual(answeredQuestions(questions, result), {
      kind: 'questions',
      status: 'skipped',
      items: questions.map(({ question }) => ({ question, answers: [], skipped: true })),
    });
  }
  assert.deepEqual(
    answeredQuestions(questions, {
      answers: { 'One?': '[No preference]', 'Two?': 'A' },
      annotations: { 'Two?': { unanswered: 'unknown' } },
    }),
    {
      kind: 'questions',
      status: 'answered',
      items: [
        { question: 'One?', answers: [], skipped: true },
        { question: 'Two?', answers: ['A'] },
      ],
    },
  );
});

test('AskUserQuestion preserves free responses without guessing between multiple questions', () => {
  const question = { question: 'Where?' };
  const result = { answers: {}, response: '  Near the lake\nby the park  ' };
  assert.deepEqual(answeredQuestions([question], result), {
    kind: 'questions',
    status: 'answered',
    items: [{ question: 'Where?', answers: ['Near the lake\nby the park'], writeIn: true }],
  });
  const ambiguous = answeredQuestions([question, { question: 'When?' }], result);
  assert.ok(ambiguous?.kind === 'tool');
  assert.match(JSON.stringify(ambiguous.output), /Near the lake/);
});

test('AskUserQuestion requires complete quoted pairs and prefers a complete multi-select match', () => {
  const questions = [
    {
      question: 'Cities?',
      multiSelect: true,
      options: ['Paris', 'Paris, TX', 'TX, USA'].map((label) => ({ label })),
    },
    { question: 'Notes?' },
  ];
  const parse = (text: string) =>
    answeredQuestions(questions, undefined, 'User has answered your questions: ' + text);
  assert.deepEqual(
    parse(
      '"Cities?"="Paris, TX, USA", "Notes?"="say \\"hi\\"". You can now continue with the user\'s answers in mind.',
    ),
    {
      kind: 'questions',
      status: 'answered',
      items: [
        { question: 'Cities?', answers: ['Paris', 'TX, USA'] },
        { question: 'Notes?', answers: ['say "hi"'] },
      ],
    },
  );
  for (const malformed of [
    '"Cities?"="Paris", "Notes?"="unfinished',
    '"Cities?"="Paris", "Cities?"="Paris, TX"',
    '"Cities?"="Paris",',
    '"Cities?"="Paris" trailing text',
    'bad "Cities?"="Paris"',
  ])
    assert.equal(parse(malformed)?.kind, 'tool', malformed);
});

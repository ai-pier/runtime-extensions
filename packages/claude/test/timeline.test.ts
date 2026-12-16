import assert from 'node:assert/strict';
import test from 'node:test';
import { imageFromRows } from '../src/images.ts';
import { convertMessages, latestOpenTurn, unfinishedTurns } from '../src/timeline.ts';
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
  assert.deepEqual(exchange.answer, []);
  assert.ok(exchange.steps.some((message) => message.text === 'I will inspect it.'));
  assert.equal(exchange.turn?.status, 'incomplete');
  const reply = row('final', 'assistant', [{ type: 'text', text: 'It is a workspace.' }]);
  const final = { ...reply, message: { ...reply.message, stop_reason: 'end_turn' } };
  assert.deepEqual(unfinishedTurns([...rows, final]), []);
  assert.equal(
    selectExchanges(convertMessages([...rows, final], id))[0].answer[0].text,
    'It is a workspace.',
  );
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
  assert.equal(exchanges[0].answer[0]?.id, 'a-final-1:0');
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

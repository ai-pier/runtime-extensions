import assert from 'node:assert/strict';
import test from 'node:test';
import { selectExchanges } from '@ai-pier/core/timeline';
import {
  assignTurnInputSourceMessageId,
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
} from '../src/store.ts';
import { parseModelsFromAcp, parseModelsFromCli, resolveAcpSelection } from '../src/protocol.ts';

test('ACP replay updates and model parsers normalize protocol structures', () => {
  const snap = buildSnapshotFromAcpUpdates('sess-1', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Write ' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'file' } },
    {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'step-1',
      content: { type: 'text', text: 'Planning edit...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      name: 'write_file',
      kind: 'edit',
      title: 'File a.txt',
      status: 'in_progress',
      rawInput: { Path: '/tmp/a.txt', Content: 'hello' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'diff', path: '/tmp/a.txt', oldText: '', newText: 'hello' }],
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'step-3',
      content: { type: 'text', text: 'Wrote a.txt' },
    },
  ]);

  assert.equal(snap.ranges.length, 1);
  assert.equal(snap.messages[0].text, 'Write file');
  assert.equal(snap.messages[1].presentation?.kind, 'reasoning');
  assert.equal(snap.messages[2].presentation?.kind, 'tool');
  if (snap.messages[2].presentation?.kind === 'tool') {
    assert.equal(snap.messages[2].presentation.status, 'completed');
    assert.equal(snap.messages[2].presentation.changes?.[0].after, 'hello');
  }
  assert.equal(snap.messages[3].text, 'Wrote a.txt');
  assert.equal(snap.messages[3].sourceMessageId, 'step-3');

  const cliModels = parseModelsFromCli(
    [
      'Fetching available models...',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    ].join('\n'),
    'gemini-4-neon-xhigh',
  );
  assert.equal(cliModels.models.length, 2);
  assert.equal(cliModels.models[0].id, 'gemini-4-neon');
  assert.deepEqual(
    cliModels.models[0].efforts.map((e) => e.id),
    ['low', 'high', 'xhigh'],
  );
  assert.deepEqual(cliModels.current, { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(cliModels.models[1].efforts.length, 0);

  const acpModels = parseModelsFromAcp({
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      ],
    },
    modes: { currentModeId: 'accept-edits', availableModes: [] },
    configOptions: [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      {
        id: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  });
  assert.deepEqual(acpModels.current, {
    model: 'gemini-4-neon',
    effort: 'high',
    permissionMode: 'accept-edits',
  });
  assert.deepEqual(resolveAcpSelection(acpModels, { model: 'gemini-4-neon-low' }), {
    model: 'gemini-4-neon',
    effort: 'low',
  });
});

test('buildSnapshotFromRows aligns sourceMessageId across user text and uploaded images, supports reqId rewrite, and preserves multi-final_answer phases', () => {
  const snapshot = buildSnapshotFromRows(
    'sess-align',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:00:00Z',
        content:
          '<USER_REQUEST>\nCompare both screenshots\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- /tmp/a.png\n- /tmp/b.png\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:01Z',
        content: 'Inspecting first...',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.png' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T01:00:02Z',
        content: 'ok',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:03Z',
        content: 'First finding complete.',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:04Z',
        content: 'Double-checking second image...',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/b.png' } }],
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T01:00:05Z',
        content: 'ok',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:06Z',
        content: 'Final summary complete.',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:01:00Z',
        content:
          '<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- /tmp/c.png\n- /tmp/d.png\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:01:02Z',
        content: 'Got both images.',
      },
    ],
    'rev-align',
    512,
  );

  // Turn 0 user text + 2 uploaded images all share sourceMessageId 'step-0' and form ONE exchange.
  const turn0Users = snapshot.messages.filter((m) => m.turnId === 'turn-0' && m.role === 'user');
  assert.equal(turn0Users.length, 3);
  assert.deepEqual(
    turn0Users.map((m) => m.sourceMessageId),
    ['step-0', 'step-0', 'step-0'],
  );

  // Turn 7 image-only with 2 images share 'step-7' and also stay in ONE exchange.
  const turn7Users = snapshot.messages.filter((m) => m.turnId === 'turn-7' && m.role === 'user');
  assert.equal(turn7Users.length, 2);
  assert.deepEqual(
    turn7Users.map((m) => m.sourceMessageId),
    ['step-7', 'step-7'],
  );

  const exchanges = selectExchanges(snapshot.messages);
  // Turn 0 has 2 final_answer replies so v0.11 timeline splits it into 2 exchanges
  // (prompt stays unified on exchanges[0] with all 3 user items; exchanges[1] carries the second final answer);
  // Turn 7 forms exchanges[2] with both uploaded images unified in its prompt.
  assert.equal(exchanges.length, 3);
  assert.equal(exchanges[0].prompt.length, 3);
  assert.equal(exchanges[0].answer.at(-1)?.text, 'First finding complete.');
  assert.equal(exchanges[1].prompt.length, 0);
  assert.equal(exchanges[1].answer.at(-1)?.text, 'Final summary complete.');
  assert.equal(exchanges[2].prompt.length, 2);
  assert.equal(exchanges[2].answer[0]?.text, 'Got both images.');

  // Assistant phases in turn 0 distinguish pre-tool commentary from multi-segment final answers.
  const turn0Assistants = snapshot.messages.filter(
    (m) => m.turnId === 'turn-0' && m.role === 'assistant' && !m.presentation,
  );
  assert.deepEqual(
    turn0Assistants.map((m) => [m.text, m.phase]),
    [
      ['Inspecting first...', 'commentary'],
      ['First finding complete.', 'final_answer'],
      ['Double-checking second image...', 'commentary'],
      ['Final summary complete.', 'final_answer'],
    ],
  );

  // assignTurnInputSourceMessageId rewrites all contiguous initial input blocks without touching a steered user entry.
  const rewritten = [...snapshot.messages];
  const steered = {
    id: 'turn-0/steered',
    turnId: 'turn-0',
    sourceMessageId: 'step-99',
    nativeType: 'userMessage',
    role: 'user' as const,
    text: 'Steer right after images',
  };
  rewritten.splice(3, 0, steered);
  assignTurnInputSourceMessageId(rewritten, { start: 0, end: 5 }, 'req-123');
  assert.deepEqual(
    rewritten.slice(0, 4).map((m) => m.sourceMessageId),
    ['req-123', 'req-123', 'req-123', 'step-99'],
  );
  assert.equal(selectExchanges(rewritten.slice(0, 4)).length, 2);
  assert.equal(selectExchanges(rewritten.slice(0, 3)).length, 1);
});

test('buildSnapshotFromAcpUpdates distinguishes pre-tool commentary from final_answer and aligns user text+image sourceMessageId', () => {
  const pngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const snap = buildSnapshotFromAcpUpdates('sess-acp-phase', [
    // Turn 0: user text + image, two commentary steps before tools (with thought between), final answer, plus late tool_call_update.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Inspect repo' } },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: pngB64 },
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Checking package.json first.' },
    },
    {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 't1',
      content: { type: 'text', text: 'Reading file...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      name: 'read_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: { Path: '/tmp/package.json' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      rawOutput: '{}',
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'Now running tests.' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c2',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'npm test' },
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm3',
      content: { type: 'text', text: 'Everything passed.' },
    },
    // Late status update for earlier tool call c2 must not downgrade m3.
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c2',
      status: 'completed',
      rawOutput: 'ok',
    },
    // Turn 1: pure text answer (no tool calls) -> final_answer.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Thanks!' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm4',
      content: { type: 'text', text: 'You are welcome!' },
    },
    // Turn 2: commentary followed by tool call with no closing text -> remains commentary.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run deploy' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm5',
      content: { type: 'text', text: 'Starting deploy...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c3',
      name: 'run_command',
      kind: 'execute',
      status: 'cancelled',
      rawInput: { CommandLine: 'deploy' },
    },
  ]);

  assert.equal(snap.ranges.length, 3);
  const turn0Users = snap.messages.filter((m) => m.turnId === 'turn-0' && m.role === 'user');
  assert.deepEqual(
    turn0Users.map((m) => m.sourceMessageId),
    ['turn-0-user', 'turn-0-user'],
  );

  const exchanges = selectExchanges(snap.messages);
  assert.equal(exchanges.length, 3);
  assert.equal(exchanges[0].prompt.length, 2);
  assert.deepEqual(
    exchanges[0].answer.map((message) => message.text),
    ['Checking package.json first.', 'Now running tests.', 'Everything passed.'],
  );

  const assistantPhases = snap.messages
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => [m.turnId, m.text, m.phase]);
  assert.deepEqual(assistantPhases, [
    ['turn-0', 'Checking package.json first.', 'commentary'],
    ['turn-0', 'Now running tests.', 'commentary'],
    ['turn-0', 'Everything passed.', 'final_answer'],
    ['turn-1', 'You are welcome!', 'final_answer'],
    ['turn-2', 'Starting deploy...', 'commentary'],
  ]);
});

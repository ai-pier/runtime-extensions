import assert from 'node:assert/strict';
import { test } from 'node:test';
import { history } from '../src/messages.ts';
import { applyLegacyToolOutput, legacyToolCall } from '../src/legacy-tools.ts';
import type { FullThread } from '../src/protocol.ts';

const started = '2026-01-02T03:04:05.000Z';
const ended = '2026-01-02T03:04:07.000Z';
const script = 'const result = await tools.lookup({ key: "sample" });\nconsole.log(result);';
function call(status?: string) {
  const item = legacyToolCall(
    { type: 'custom_tool_call', name: 'exec', call_id: 'call-script', input: script, status },
    started,
  );
  assert.ok(item);
  return item;
}
function messages(item: FullThread['turns'][number]['items'][number]) {
  return history({
    id: 'sample',
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    historyMode: 'legacy',
    status: { type: 'notLoaded' },
    turns: [{ id: 'turn', status: 'completed', items: [item] }],
  });
}

test('custom exec uses the raw script and paired content list, not model emission status', () => {
  const item = call('completed');
  let [message] = messages(item);
  assert.ok(message.presentation?.kind === 'tool');
  assert.equal(message.presentation.status, 'unknown');
  assert.equal(message.presentation.actionKind, 'command');
  assert.equal(message.presentation.command?.text, script);
  assert.equal(message.presentation.input, script);
  assert.equal(item.startedAtMs, Date.parse(started));
  assert.equal(item.completedAtMs, undefined);
  const output = [
    { type: 'input_text', text: 'Script completed\nWall time 1.25 seconds\nOutput: \n' },
    { type: 'input_text', text: 'Process exited with code 7\nScript running with cell ID fake' },
  ];
  applyLegacyToolOutput(item, { output }, ended);
  [message] = messages(item);
  assert.ok(message.presentation?.kind === 'tool');
  assert.equal(message.presentation.status, 'completed');
  assert.equal(message.presentation.durationMs, 1250);
  assert.equal(message.presentation.exitCode, undefined);
  assert.deepEqual(message.presentation.output, output);
  assert.equal(message.at, started);
  assert.equal(message.completedAt, ended);
});

test('exec JSON-looking scripts are never parsed as function arguments', () => {
  const item = legacyToolCall(
    { type: 'custom_tool_call', name: 'exec', call_id: 'literal', input: '{"cmd":"sample"}' },
    started,
  );
  assert.ok(item);
  assert.equal(item.arguments, '{"cmd":"sample"}');
  assert.equal(item.type, 'dynamicToolCall');
});

test('only the exact first typed exec result envelope establishes completion or running', () => {
  const cases: Array<{ output: unknown; status: string; duration?: number }> = [
    { output: 'Script completed\nWall time 1 seconds\nOutput: ', status: 'unknown' },
    {
      output: [{ type: 'text', text: 'Script completed\nWall time 1 seconds\nOutput: ' }],
      status: 'unknown',
    },
    { output: [{ type: 'input_text', text: 'ordinary output' }], status: 'unknown' },
    {
      output: [
        { type: 'input_text', text: 'prefix\nScript completed\nWall time 1 seconds\nOutput: ' },
      ],
      status: 'unknown',
    },
    {
      output: [
        { type: 'input_text', text: 'Script completed\nWall time invalid seconds\nOutput: ' },
      ],
      status: 'unknown',
    },
    {
      output: [{ type: 'input_text', text: 'Script completed\nWall time 1 seconds' }],
      status: 'unknown',
    },
    {
      output: [
        { type: 'input_text', text: 'unframed' },
        { type: 'input_text', text: 'Script completed\nWall time 1 seconds\nOutput: ' },
      ],
      status: 'unknown',
    },
    {
      output: [
        {
          type: 'input_text',
          text: 'Script running with cell ID group7:23\nWall time 0.5 seconds\nOutput: \n',
        },
      ],
      status: 'running',
      duration: 500,
    },
    {
      output: [{ type: 'input_text', text: 'Script completed\nWall time 0 seconds\nOutput:' }],
      status: 'completed',
      duration: 0,
    },
    { output: [], status: 'unknown' },
  ];
  for (const entry of cases) {
    const item = call('completed');
    applyLegacyToolOutput(item, { output: entry.output }, ended);
    const [message] = messages(item);
    assert.ok(message.presentation?.kind === 'tool');
    assert.equal(message.presentation.status, entry.status);
    assert.equal(message.presentation.durationMs, entry.duration);
    assert.equal(message.completedAt, entry.status === 'completed' ? ended : undefined);
  }
});

test('explicit result failures override a successful script envelope without guessing nested outcomes', () => {
  for (const fields of [{ status: 'failed' }, { success: false }, { is_error: true }]) {
    const item = call();
    applyLegacyToolOutput(
      item,
      {
        ...fields,
        output: [{ type: 'input_text', text: 'Script completed\nWall time 1 seconds\nOutput: ' }],
      },
      ended,
    );
    const [message] = messages(item);
    assert.ok(message.presentation?.kind === 'tool');
    assert.equal(message.presentation.status, 'failed');
    assert.equal(message.completedAt, ended);
  }
});

test('generic tools and function shell calls do not infer status from arbitrary output', () => {
  for (const payload of [
    { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pwd","workdir":"/tmp"}' },
    { type: 'custom_tool_call', name: 'lookup', input: '{"key":"sample"}' },
  ]) {
    const item = legacyToolCall(
      { ...payload, call_id: 'call-generic', status: 'completed' },
      started,
    );
    assert.ok(item);
    applyLegacyToolOutput(item, { output: 'Script completed\nProcess exited with code 0' }, ended);
    const [message] = messages(item);
    assert.ok(message.presentation?.kind === 'tool');
    assert.equal(message.presentation.status, 'unknown');
    assert.equal(message.completedAt, undefined);
  }
});

test('a running script has no completion timestamp even with an invalid output record timestamp', () => {
  const item = call();
  applyLegacyToolOutput(
    item,
    {
      output: [
        {
          type: 'input_text',
          text: 'Script running with cell ID cell_2\nWall time 2 seconds\nOutput: ',
        },
      ],
    },
    'invalid-time',
  );
  assert.equal(item.status, 'running');
  assert.equal(item.completedAtMs, undefined);
  assert.equal(item.startedAtMs, Date.parse(started));
});

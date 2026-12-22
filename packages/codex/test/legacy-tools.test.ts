import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { history } from '../src/messages.ts';
import { applyLegacyToolOutput, legacyToolCall } from '../src/legacy-tools.ts';
import type { FullThread } from '../src/protocol.ts';
import { paginatedFixture } from './pagination-fixture.ts';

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

test('legacy rollout tools defer only when rollout body matches merged body and never drop RPC-only fields', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-merged-body-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessionsDir = join(home, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, 'rollout-2026-12-21-merged-one.jsonl');
  const largeOutput = 'output-line\n'.repeat(200);
  const rpcOnlyOutput = 'rpc-only-output\n'.repeat(200);
  const row = (type: string, payload: unknown) =>
    JSON.stringify({ timestamp: started, type, payload });
  const makeRollout = (output: string) =>
    [
      row('session_meta', { id: 'merged-one' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: 'inspect logs' }),
      // 1. Standard rollout-identical merged command (RPC only adds summary status/exitCode/durationMs).
      row('response_item', {
        type: 'function_call',
        call_id: 'call_identical_cmd',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'cat build.log', workdir: '/tmp' }),
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'call_identical_cmd',
        output,
      }),
      // 2. Merged command where RPC adds extra commandActions/source/scriptPath absent from rollout.
      row('response_item', {
        type: 'function_call',
        call_id: 'call_rpc_enriched_cmd',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'cat extra.log', workdir: '/tmp' }),
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'call_rpc_enriched_cmd',
        output,
      }),
      // 3. Merged command where rollout lacks workdir and output while RPC carries cwd & aggregatedOutput.
      row('response_item', {
        type: 'function_call',
        call_id: 'call_rpc_output_only',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'tail -n 200 app.log' }),
      }),
      // 4. Pure rollout tool absent from RPC items.
      row('response_item', {
        type: 'function_call',
        call_id: 'call_pure_rollout',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'cat pure.log', workdir: '/tmp' }),
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'call_pure_rollout',
        output,
      }),
      row('event_msg', { type: 'agent_message', message: 'done' }),
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n';
  await writeFile(rolloutPath, makeRollout(largeOutput));

  const legacyThread: FullThread = {
    id: 'merged-one',
    cwd: '/tmp',
    updatedAt: 1_797_890_400,
    preview: 'inspect logs',
    path: rolloutPath,
    historyMode: 'legacy',
    status: { type: 'notLoaded' },
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: 'inspect logs' }] },
          {
            id: 'call_identical_cmd',
            type: 'commandExecution',
            command: "bash -lc 'cat build.log'",
            cwd: '/tmp',
            status: 'completed',
            exitCode: 0,
            durationMs: 42,
            aggregatedOutput: largeOutput,
          },
          {
            id: 'call_rpc_enriched_cmd',
            type: 'commandExecution',
            command: "bash -lc 'cat extra.log'",
            cwd: '/tmp',
            status: 'completed',
            exitCode: 0,
            durationMs: 55,
            commandActions: [{ type: 'read', path: 'extra.log' }],
            source: 'agent',
            scriptPath: '/tmp/run.sh',
            aggregatedOutput: largeOutput,
          },
          {
            id: 'call_rpc_output_only',
            type: 'commandExecution',
            command: 'tail -n 200 app.log',
            cwd: '/workspace/rpc-only',
            status: 'completed',
            exitCode: 0,
            aggregatedOutput: rpcOnlyOutput,
          },
          { id: 'item-2', type: 'agentMessage', text: 'done' },
        ],
      },
    ],
  };

  const adapter = createCodexAdapter({
    home,
    rpc: {
      async request(method, params) {
        if (method === 'thread/read') {
          const { turns: _omitted, ...header } = legacyThread;
          return { thread: header };
        }
        const page = paginatedFixture(method, params, legacyThread);
        if (page) return page;
        throw new Error(`unexpected RPC: ${method}`);
      },
    },
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read('merged-one', { toolBodies: 'on-demand' });

  // 1 & 4. Rollout-identical merged tool and pure rollout tool defer cleanly and expand with 0 409.
  for (const callId of ['call_identical_cmd', 'call_pure_rollout']) {
    const toolMsg = detail.messages.find((m) => m.id === `turn-1/${callId}`);
    assert.ok(toolMsg?.presentation?.kind === 'tool' && toolMsg.presentation.bodyRef);
    assert.equal(toolMsg.presentation.output, undefined);
    const loaded = await adapter.readToolBody!('merged-one', toolMsg.presentation.bodyRef);
    assert.equal(loaded.body.output, largeOutput);
  }

  // 2. RPC-enriched merged tool stays inline so commandActions/source/scriptPath are never lost.
  const enrichedMsg = detail.messages.find((m) => m.id === 'turn-1/call_rpc_enriched_cmd');
  assert.ok(enrichedMsg?.presentation?.kind === 'tool');
  assert.equal(enrichedMsg.presentation.bodyRef, undefined);
  assert.equal(enrichedMsg.presentation.output, largeOutput);
  assert.deepEqual(enrichedMsg.presentation.input, {
    command: 'cat extra.log',
    cwd: '/tmp',
    actions: [{ type: 'read', path: 'extra.log' }],
    source: 'agent',
    scriptPath: '/tmp/run.sh',
  });

  // 3. Merged tool with RPC-only cwd & output absent from rollout stays inline with zero data loss.
  const rpcOnlyMsg = detail.messages.find((m) => m.id === 'turn-1/call_rpc_output_only');
  assert.ok(rpcOnlyMsg?.presentation?.kind === 'tool');
  assert.equal(rpcOnlyMsg.presentation.bodyRef, undefined);
  assert.equal(rpcOnlyMsg.presentation.output, rpcOnlyOutput);
  assert.deepEqual(rpcOnlyMsg.presentation.input, {
    command: 'tail -n 200 app.log',
    cwd: '/workspace/rpc-only',
    actions: undefined,
    source: undefined,
    scriptPath: undefined,
  });

  // Genuine rollout change still surfaces 409 tool_body_changed for deferred rollout bodies.
  const deferredRef = detail.messages.find(
    (m) => m.id === 'turn-1/call_identical_cmd',
  )?.presentation;
  assert.ok(deferredRef?.kind === 'tool' && deferredRef.bodyRef);
  await writeFile(rolloutPath, makeRollout(largeOutput + 'extra-line\n'));
  await assert.rejects(adapter.readToolBody!('merged-one', deferredRef.bodyRef), (err: unknown) => {
    assert.ok(err instanceof PierError);
    assert.equal(err.code, 'tool_body_changed');
    assert.equal(err.status, 409);
    return true;
  });
});

test('legacy thread/turns/list rejects duplicate turn IDs and unloaded itemsView responses', async (t) => {
  const header = {
    id: 'bad-legacy',
    cwd: '/tmp',
    updatedAt: 1_797_890_400,
    preview: 'test',
    historyMode: 'legacy' as const,
    status: { type: 'notLoaded' as const },
  };

  // 1. Duplicate turn ID across pages throws 502 codex_protocol.
  const dupAdapter = createCodexAdapter({
    rpc: {
      async request(method, params) {
        if (method === 'thread/read') return { thread: header };
        if (method === 'thread/turns/list') {
          return params.cursor
            ? {
                data: [{ id: 'turn-1', status: 'completed', items: [], itemsView: 'full' }],
                nextCursor: null,
              }
            : {
                data: [{ id: 'turn-1', status: 'completed', items: [], itemsView: 'full' }],
                nextCursor: 'p2',
              };
        }
        throw new Error(`unexpected RPC: ${method}`);
      },
    },
  });
  t.after(() => dupAdapter.close?.());
  await assert.rejects(dupAdapter.read('bad-legacy'), (err: unknown) => {
    assert.ok(err instanceof PierError);
    assert.equal(err.code, 'codex_protocol');
    assert.equal(err.status, 502);
    return true;
  });

  // 2. itemsView: 'notLoaded' or 'summary' when itemsView: 'full' was requested throws 502 codex_protocol.
  for (const badView of ['notLoaded', 'summary'] as const) {
    const partialAdapter = createCodexAdapter({
      rpc: {
        async request(method) {
          if (method === 'thread/read') return { thread: header };
          if (method === 'thread/turns/list') {
            return {
              data: [{ id: 'turn-1', status: 'completed', items: [], itemsView: badView }],
              nextCursor: null,
            };
          }
          throw new Error(`unexpected RPC: ${method}`);
        },
      },
    });
    t.after(() => partialAdapter.close?.());
    await assert.rejects(partialAdapter.read('bad-legacy'), (err: unknown) => {
      assert.ok(err instanceof PierError);
      assert.equal(err.code, 'codex_protocol');
      assert.equal(err.status, 502);
      return true;
    });
  }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeCompatibleAdapter } from '../src/index.ts';
import { scanClaudeWaitTail, scanClaudeWaits } from '../src/wait-tracker.ts';
import type { ClaudeWaitRow } from '../src/wait-tracker.ts';

const at = '2026-12-18T10:00:00.000Z';
const later = '2026-12-18T10:01:00.000Z';

function assistantToolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
  timestamp = at,
): ClaudeWaitRow {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }],
    },
  };
}

function toolResult(
  toolUseId: string,
  content: unknown,
  timestamp = later,
  extra?: { isError?: boolean; toolUseResult?: unknown },
): ClaudeWaitRow {
  return {
    type: 'user',
    timestamp,
    ...(extra?.toolUseResult !== undefined ? { toolUseResult: extra.toolUseResult } : {}),
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          ...(extra?.isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

test('background_tasks_changed replaces the live set and excludes ambient watchers', () => {
  const waits = scanClaudeWaits([
    {
      type: 'system',
      subtype: 'background_tasks_changed',
      timestamp: at,
      tasks: [
        {
          task_id: 'task-agent-1',
          task_type: 'local_agent',
          description: 'Review the patch',
          subagent_type: 'general-purpose',
          ambient: false,
        },
        { task_id: 'task-bash-1', task_type: 'local_bash', description: 'Run tests' },
        { task_id: 'monitor-1', task_type: 'monitor', description: 'Watch logs', ambient: true },
      ],
    },
    {
      type: 'system',
      subtype: 'background_tasks_changed',
      timestamp: later,
      tasks: [
        { task_id: 'task-agent-1', task_type: 'local_agent', description: 'Review the patch' },
      ],
    },
  ]);
  assert.deepEqual(waits, [
    { kind: 'subagent', id: 'task-agent-1', label: 'Review the patch', since: later },
  ]);
});

test('task edges pair stable ids and clear on terminal notification', () => {
  const open = scanClaudeWaits([
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: 'agent-42',
      tool_use_id: 'toolu_42',
      task_type: 'local_agent',
      description: 'Check the implementation',
      is_backgrounded: true,
    },
    {
      type: 'system',
      subtype: 'task_progress',
      timestamp: later,
      task_id: 'agent-42',
      description: 'Check the implementation',
    },
  ]);
  assert.equal(open.length, 1);
  assert.equal(open[0]?.id, 'agent-42');
  assert.equal(open[0]?.kind, 'subagent');
  assert.equal(open[0]?.since, at);

  const closed = scanClaudeWaits([
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: 'agent-42',
      task_type: 'local_agent',
      description: 'Check the implementation',
    },
    {
      type: 'system',
      subtype: 'task_notification',
      timestamp: later,
      task_id: 'agent-42',
      status: 'completed',
    },
  ]);
  assert.deepEqual(closed, []);
});

test('tool calls provide legacy identity and direct XML notifications close background work', () => {
  const notification = `<task-notification>
    <task-id>job123</task-id>
    <tool-use-id>toolu_bg</tool-use-id>
    <status>failed</status>
    <summary>Background command "Check projects" failed</summary>
    <result><summary>spoofed nested status</summary></result>
  </task-notification>`;
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_bg', 'Bash', {
      command: 'npm test',
      description: 'Run targeted tests',
      run_in_background: true,
    }),
    toolResult('toolu_bg', 'running in background'),
    {
      type: 'user',
      timestamp: later,
      message: { role: 'user', content: [{ type: 'text', text: notification }] },
    },
  ];
  assert.deepEqual(scanClaudeWaits(rows), []);

  const open = scanClaudeWaits(rows.slice(0, 2));
  assert.deepEqual(open, [
    { kind: 'task', id: 'toolu_bg', label: 'Run targeted tests', since: at },
  ]);
});

test('Agent omitting run_in_background waits while running and closes on synchronous tool result', () => {
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_agent', 'Agent', {
      description: 'Research alternatives',
      subagent_type: 'researcher',
    }),
    toolResult('toolu_agent', 'Research finished.', later, {
      toolUseResult: { status: 'completed', agentId: 'a65d9d4aae68abdfa' },
    }),
  ];
  assert.deepEqual(scanClaudeWaits(rows.slice(0, 1)), [
    { kind: 'subagent', id: 'toolu_agent', label: 'Research alternatives', since: at },
  ]);
  assert.deepEqual(scanClaudeWaits(rows), []);
});

test('Agent promoted to async_launched stays open, rekeys to agentId, and closes on queued task-notification', () => {
  const notification = `<task-notification>
    <task-id>afcebdf9c77f56424</task-id>
    <tool-use-id>toolu_async_agent</tool-use-id>
    <status>completed</status>
  </task-notification>`;
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_async_agent', 'Agent', {
      description: 'Gather evidence in background',
      subagent_type: 'general-purpose',
    }),
    toolResult('toolu_async_agent', 'Async agent launched', later, {
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'afcebdf9c77f56424' },
    }),
    {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-12-18T10:02:00.000Z',
      content: notification,
    },
  ];
  assert.deepEqual(scanClaudeWaits(rows.slice(0, 2)), [
    {
      kind: 'subagent',
      id: 'afcebdf9c77f56424',
      label: 'Gather evidence in background',
      since: at,
    },
  ]);
  assert.deepEqual(scanClaudeWaits(rows), []);
});

test('background Bash binds backgroundTaskId and closes on TaskStop or error tool result', () => {
  const stoppedRows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_bg_bash', 'Bash', {
      command: 'sleep 600',
      description: 'Long running check',
      run_in_background: true,
    }),
    toolResult('toolu_bg_bash', 'Command running in background with ID: buysxg3xl', later, {
      toolUseResult: { backgroundTaskId: 'buysxg3xl' },
    }),
    assistantToolUse(
      'toolu_stop',
      'TaskStop',
      { task_id: 'buysxg3xl' },
      '2026-12-18T10:02:00.000Z',
    ),
    toolResult('toolu_stop', 'Successfully stopped task: buysxg3xl', '2026-12-18T10:02:01.000Z', {
      toolUseResult: { task_id: 'buysxg3xl' },
    }),
  ];
  assert.deepEqual(scanClaudeWaits(stoppedRows.slice(0, 2)), [
    { kind: 'task', id: 'buysxg3xl', label: 'Long running check', since: at },
  ]);
  assert.deepEqual(scanClaudeWaits(stoppedRows), []);

  const erroredRows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_bg_err', 'Agent', {
      description: 'Denied background agent',
      run_in_background: true,
    }),
    toolResult('toolu_bg_err', 'Permission denied', later, { isError: true }),
  ];
  assert.deepEqual(scanClaudeWaits(erroredRows), []);
});

test('CronCreate pairs structured toolUseResult id when tool result text is plain prose', () => {
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_cron_meta', 'CronCreate', {
      cron: '25 21 9 12 *',
      prompt: 'Check status',
    }),
    toolResult('toolu_cron_meta', 'Scheduled one-shot task 9dacfbd4 (25 21 9 12 *).', later, {
      toolUseResult: { id: '9dacfbd4', recurring: false },
    }),
    assistantToolUse(
      'toolu_cron_del',
      'CronDelete',
      { id: '9dacfbd4' },
      '2026-12-18T10:02:00.000Z',
    ),
  ];
  assert.deepEqual(scanClaudeWaits(rows.slice(0, 2)), [
    { kind: 'timer', id: '9dacfbd4', label: 'Check status', since: at },
  ]);
  assert.deepEqual(scanClaudeWaits(rows), []);
});

test('foreground Agent remains a wait until its tool result returns', () => {
  const rows = [
    assistantToolUse('toolu_block', 'Task', { description: 'Review', run_in_background: false }),
    toolResult('toolu_block', 'done'),
  ];
  assert.deepEqual(scanClaudeWaits(rows), []);
  assert.equal(scanClaudeWaits(rows.slice(0, 1)).length, 1);
});

test('Monitor and ambient task_started records are excluded', () => {
  const waits = scanClaudeWaits([
    assistantToolUse('toolu_monitor', 'Monitor', { description: 'Watch CI', timeout_ms: 60_000 }),
    {
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: 'watcher',
      task_type: 'monitor',
      description: 'Watch CI',
      ambient: true,
    },
  ]);
  assert.deepEqual(waits, []);
});

test('CronCreate pairs the native job id and CronDelete clears it', () => {
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_cron', 'CronCreate', {
      cron: '30 9 * * *',
      prompt: 'Summarize overnight work',
    }),
    toolResult('toolu_cron', JSON.stringify({ id: 'cron_7', humanSchedule: '9:30 daily' })),
  ];
  const open = scanClaudeWaits(rows);
  assert.deepEqual(open, [
    { kind: 'timer', id: 'cron_7', label: 'Summarize overnight work', since: at },
  ]);
  const deleted = scanClaudeWaits([
    ...rows,
    assistantToolUse('toolu_del', 'CronDelete', { id: 'cron_7' }, '2026-12-18T10:02:00.000Z'),
  ]);
  assert.deepEqual(deleted, []);
});

test('ScheduleWakeup timers expire at their duration', () => {
  const rows = [
    assistantToolUse('toolu_wake', 'ScheduleWakeup', {
      delaySeconds: 60,
      reason: 'Check deployment',
    }),
  ];
  assert.equal(scanClaudeWaits(rows, Date.parse(at) + 30_000).length, 1);
  assert.deepEqual(scanClaudeWaits(rows, Date.parse(at) + 61_000), []);
});

test('background Bash converges at its declared timeout after an orphan/reboot with no receipt', () => {
  // Desensitized replay of the observed multi-day orphan: the last transcript
  // row is a background Bash tool_use carrying an explicit `timeout`; the host
  // rebooted before any tool_result/task-notification was flushed. The native
  // runtime treats timeout as a hard background execution bound, so the
  // projection must converge at that deadline plus the flush grace.
  const started = '2026-12-18T07:19:10.458Z';
  const timeoutMs = 1_000_000;
  const graceMs = 60_000;
  const rows: ClaudeWaitRow[] = [
    assistantToolUse(
      'call_orphan_bg',
      'Bash',
      {
        command: 'python3 -u publish_demo_link.py',
        description: 'Publish the demo link atomically',
        run_in_background: true,
        timeout: timeoutMs,
      },
      started,
    ),
  ];
  const startedMs = Date.parse(started);

  assert.deepEqual(scanClaudeWaits(rows, startedMs + 30_000), [
    {
      kind: 'task',
      id: 'call_orphan_bg',
      label: 'Publish the demo link atomically',
      since: started,
    },
  ]);
  assert.equal(
    scanClaudeWaits(rows, startedMs + timeoutMs + graceMs - 1).length,
    1,
    'still open just before the timeout-plus-grace deadline',
  );
  assert.deepEqual(scanClaudeWaits(rows, startedMs + timeoutMs + graceMs + 1), []);
  // A replay many days later must stay converged.
  assert.deepEqual(scanClaudeWaits(rows, Date.parse('2026-12-25T12:00:00Z')), []);
});

test('background Bash without an explicit timeout is never aged out', () => {
  // A timeout-less background command may be a genuinely persistent server;
  // only a terminal receipt or the authoritative replace-set may close it.
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_server', 'Bash', {
      command: 'node server.js',
      description: 'Run the local demo server',
      run_in_background: true,
    }),
  ];
  const items = scanClaudeWaits(rows, Date.parse('2027-01-18T10:00:00Z'));
  assert.deepEqual(items, [
    { kind: 'task', id: 'toolu_server', label: 'Run the local demo server', since: at },
  ]);
});

test('a terminal notification closes a timeout-bearing background Bash before its deadline', () => {
  const notification = `<task-notification>
    <task-id>bg-timeout-1</task-id>
    <tool-use-id>toolu_bg_timeout</tool-use-id>
    <status>completed</status>
  </task-notification>`;
  const rows: ClaudeWaitRow[] = [
    assistantToolUse('toolu_bg_timeout', 'Bash', {
      command: 'npm run demo',
      description: 'Run the demo',
      run_in_background: true,
      timeout: 600_000,
    }),
    {
      type: 'user',
      timestamp: later,
      message: { role: 'user', content: [{ type: 'text', text: notification }] },
    },
  ];
  assert.deepEqual(scanClaudeWaits(rows, Date.parse(at) + 10_000), []);
});

test('tail scanning ignores a partial final JSON line', () => {
  const raw = [
    JSON.stringify({
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: 'tail-1',
      task_type: 'local_bash',
      description: 'Tail task',
    }),
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{',
  ].join('\n');
  assert.deepEqual(scanClaudeWaitTail(raw), [
    { kind: 'task', id: 'tail-1', label: 'Tail task', since: at },
  ]);
});

test('Claude adapter projects idle parent plus background waits in list, lookup and detail', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-claude-wait-'));
  const profile = join(root, 'profile');
  const work = join(root, 'work');
  await mkdir(join(profile, 'projects'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(() => {
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfigDir;
  });

  const nativeId = randomUUID();
  const project = join(profile, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  const rows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Review the patch in the background' },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_adapter_agent',
            name: 'Agent',
            input: { description: 'Review the patch', run_in_background: true },
          },
        ],
      },
    },
  ];
  await writeFile(
    join(project, nativeId + '.jsonl'),
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: 'claude',
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
  });

  const listed = await adapter.list();
  const row = listed.find((session) => session.nativeId === nativeId);
  assert.ok(row);
  assert.equal(row?.activity?.state, 'idle');
  assert.deepEqual(row?.activity?.waiting, [
    { kind: 'subagent', count: 1, id: 'toolu_adapter_agent', label: 'Review the patch', since: at },
  ]);

  const lookup = await adapter.lookup(nativeId);
  assert.equal(lookup.activity?.state, 'idle');
  assert.equal(lookup.activity?.waiting?.[0]?.id, 'toolu_adapter_agent');

  const detail = await adapter.read(nativeId);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.session.activity?.waiting?.[0]?.label, 'Review the patch');
});

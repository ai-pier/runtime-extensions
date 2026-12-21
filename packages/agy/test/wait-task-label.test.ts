import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseBetterTaskLabel,
  extractToolCallTaskHint,
  isBoilerplateTaskLabel,
  parseContextSummaryTasks,
  parseTaskListDetails,
  summarizeCommandLine,
} from '../src/wait-task-label.ts';
import { scanTranscriptWaits, type WaitTranscriptRow } from '../src/wait-tracker.ts';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION = '22222222-2222-4222-8222-222222222222';
const taskId = (session: string, n: number) => `${session}/task-${n}`;

test('summarizeCommandLine skips shell boilerplate, joins continuations, and compacts UUIDs and long tokens', () => {
  const script = [
    '',
    '#!/usr/bin/env bash',
    '# Build and publish release artifacts',
    'set -euo pipefail',
    'shopt -s nullglob',
    'export CI=true NODE_ENV="production"',
    'LOCAL_VAR=42',
    'cd /workspace/demo-project',
    'NODE_OPTIONS=--max-old-space-size=4096 npm run verify:packages -- --serial',
  ].join('\n');
  assert.equal(summarizeCommandLine(script), 'npm run verify:packages -- --serial');

  const chained = 'set -euo pipefail && cd /tmp/work && export FOO=1; pnpm test --filter agy';
  assert.equal(summarizeCommandLine(chained), 'pnpm test --filter agy');

  const continuedWithUuid = [
    'set -euo pipefail',
    'pier matter memory a1b2c3d4-e5f6-4789-8abc-def012345678 \\',
    '  --key release-gate --value passed',
  ].join('\n');
  assert.equal(
    summarizeCommandLine(continuedWithUuid),
    'pier matter memory a1b2c3d4… --key release-gate --value passed',
  );

  // Truncated receipt ending on a dangling backslash continuation
  assert.equal(
    summarizeCommandLine('pier matter memory a1b2c3d4-e5f6-4789-8abc-def012345678 \\'),
    'pier matter memory a1b2c3d4…',
  );

  // Long path and long opaque argument are compacted instead of eating the whole 120-char budget
  const longCmd =
    'node /very/deep/nested/workspace/directory/structure/packages/runtime/scripts/run-check.mjs ' +
    '--token=' +
    'a'.repeat(80) +
    ' --strict';
  const summary = summarizeCommandLine(longCmd);
  assert.ok(summary);
  assert.ok(summary.length <= 120);
  assert.ok(summary.includes('…/scripts/run-check.mjs'));
  assert.ok(summary.includes('--strict'));

  // Pure boilerplate returns undefined
  assert.equal(
    summarizeCommandLine('set -euo pipefail\nexport FOO=1\ncd /tmp\n# only comments'),
    undefined,
  );
});

test('chooseBetterTaskLabel upgrades empty or boilerplate labels and preserves human summaries', () => {
  assert.equal(isBoilerplateTaskLabel(undefined), true);
  assert.equal(isBoilerplateTaskLabel('set -euo pipefail'), true);
  assert.equal(isBoilerplateTaskLabel('export CI=1'), true);
  assert.equal(isBoilerplateTaskLabel('Watch release CI'), false);

  assert.equal(chooseBetterTaskLabel('set -euo pipefail', 'Watch release CI'), 'Watch release CI');
  assert.equal(chooseBetterTaskLabel(undefined, 'Watch release CI'), 'Watch release CI');
  assert.equal(chooseBetterTaskLabel('Watch release CI', 'set -euo pipefail'), 'Watch release CI');
  assert.equal(
    chooseBetterTaskLabel('npm run build', 'Build workspace packages', {
      existingIsSummary: false,
      candidateIsSummary: true,
    }),
    'Build workspace packages',
  );
  assert.equal(
    chooseBetterTaskLabel('Build workspace packages', 'npm run build', {
      existingIsSummary: true,
      candidateIsSummary: false,
    }),
    'Build workspace packages',
  );
});

test('extractToolCallTaskHint handles run_command, run_workflow, and schedule', () => {
  const cmdHint = extractToolCallTaskHint({
    name: 'run_command',
    args: {
      CommandLine: 'set -euo pipefail\nnpm run build',
      toolSummary: 'Build release packages',
    },
  });
  assert.equal(cmdHint?.toolName, 'run_command');
  assert.equal(cmdHint?.toolSummary, 'Build release packages');
  assert.equal(cmdHint?.fallbackLabel, 'npm run build');

  const wfHint = extractToolCallTaskHint({
    name: 'run_workflow',
    args: {
      Description: 'Fan out package verification',
      ScriptPath: '/workspace/scripts/check.py',
    },
  });
  assert.equal(wfHint?.toolName, 'run_workflow');
  assert.equal(wfHint?.toolSummary, 'Fan out package verification');

  const schedHint = extractToolCallTaskHint({
    name: 'schedule',
    args: {
      CronExpression: '*/5 * * * *',
      Prompt: 'Check CI pipeline status',
    },
  });
  assert.equal(schedHint?.toolName, 'schedule');
  assert.equal(schedHint?.toolSummary, 'Check CI pipeline status');
});

test('scanTranscriptWaits prefers run_command toolSummary over multiline set -euo pipefail Task Description', () => {
  const id = taskId(SESSION, 10);
  const script = 'set -euo pipefail\ncd /workspace/repo\nnpm run release:gate';
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T09:50:00Z',
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: script,
            toolSummary: 'Watch release CI and gate tarballs',
          },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-21T09:50:02Z',
      content: [
        'Created At: 2026-12-21T09:50:02Z',
        `Tool is running as a background task with task id: ${id}`,
        `Task Description: ${script}`,
        'Task logs are available at: file:///tmp/task-10.log',
      ].join('\n'),
    },
  ];

  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, id);
  assert.equal(items[0].label, 'Watch release CI and gate tarballs');
});

test('scanTranscriptWaits pairs parallel run_command calls accurately even with out-of-order RUNNING receipts', () => {
  const idBuild = taskId(SESSION, 21);
  const idTest = taskId(SESSION, 22);
  const cmdBuild = 'set -euo pipefail\nnpm run build --workspaces';
  const cmdTest = 'set -euo pipefail\nnpm run test:integration -- --serial';
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T09:51:00Z',
      tool_calls: [
        {
          name: 'run_command',
          args: { CommandLine: 'git status --short', toolSummary: 'Quick git status check' },
        },
        {
          name: 'run_command',
          args: { CommandLine: cmdBuild, toolSummary: 'Build all workspace packages' },
        },
        {
          name: 'run_command',
          args: { CommandLine: cmdTest, toolSummary: 'Run integration test suite' },
        },
      ],
    },
    // First command finishes synchronously
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-21T09:51:01Z',
      content: 'M packages/agy/src/wait-tracker.ts',
    },
    // Second and third arrive out of order as background tasks
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-21T09:51:03Z',
      content: `Tool is running as a background task with task id: ${idTest}\nTask Description: ${cmdTest}\nTask logs are available at: file:///tmp/task-22.log`,
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-21T09:51:04Z',
      content: `Tool is running as a background task with task id: ${idBuild}\nTask Description: ${cmdBuild}\nTask logs are available at: file:///tmp/task-21.log`,
    },
  ];

  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  const byId = new Map(items.map((item) => [item.id, item.label]));
  assert.equal(byId.get(idTest), 'Run integration test suite');
  assert.equal(byId.get(idBuild), 'Build all workspace packages');
  assert.equal(items.length, 2);
});

test('scanTranscriptWaits falls back to cleaned command line when run_command omits toolSummary', () => {
  const id = taskId(SESSION, 30);
  const script = [
    'set -euo pipefail',
    'export DEBUG=1',
    'cd /workspace/app',
    'pier matter memory a1b2c3d4-e5f6-4789-8abc-def012345678 \\',
    '  --key progress --value green',
  ].join('\n');
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: script } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${id}\nTask Description: set -euo pipefail`,
    },
  ];

  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  assert.equal(items.length, 1);
  assert.equal(items[0].label, 'pier matter memory a1b2c3d4… --key progress --value green');
});

test('scanTranscriptWaits pairs run_workflow Description with its RUNNING receipt', () => {
  const id = taskId(SESSION, 35);
  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'run_workflow',
          args: { Description: 'Audit adapter tests in parallel', Script: 'print("ok")' },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${id}\nTask Description: Background workflow`,
    },
  ];

  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  assert.equal(items.length, 1);
  assert.equal(items[0].label, 'Audit adapter tests in parallel');
});

test('parseTaskListDetails and manage_task list snapshot refresh task labels while pruning dead tasks', () => {
  const dead = taskId(SESSION, 40);
  const live = taskId(SESSION, 41);
  const withGoodSummary = taskId(SESSION, 42);

  const listOutput =
    'Created At: 2026-12-21T09:55:00Z\n' +
    'You have 2 background task(s) currently running:\n' +
    JSON.stringify([
      {
        taskId: live,
        toolName: 'run_command',
        toolSummary: 'Publish workspace tarballs',
        description: 'set -euo pipefail\nnpm publish dist/pkg.tgz',
      },
      {
        taskId: withGoodSummary,
        toolName: 'run_command',
        description: 'set -euo pipefail\nnpm run lint',
      },
    ]);

  const parsed = parseTaskListDetails(listOutput);
  assert.ok(parsed);
  assert.equal(parsed.empty, false);
  assert.deepEqual(parsed.ids, [live, withGoodSummary]);
  assert.equal(parsed.entries[0].toolSummary, 'Publish workspace tarballs');
  assert.equal(parsed.entries[1].label, 'npm run lint');

  const rows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${dead}\nTask Description: old job`,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${live}\nTask Description: set -euo pipefail`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: 'set -euo pipefail\nnpm run lint',
            toolSummary: 'Lint all packages',
          },
        },
      ],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${withGoodSummary}\nTask Description: set -euo pipefail\nnpm run lint`,
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'list' } }],
    },
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      content: listOutput,
    },
  ];

  const items = scanTranscriptWaits(rows, NOW, { sessionId: SESSION });
  const byId = new Map(items.map((item) => [item.id, item.label]));
  assert.equal(byId.has(dead), false);
  assert.equal(byId.get(live), 'Publish workspace tarballs');
  // Existing explicit toolSummary is not downgraded to raw command description.
  assert.equal(byId.get(withGoodSummary), 'Lint all packages');
});

test('CONTEXT_SUMMARY and CHECKPOINT Running Background Tasks refresh tracked task labels without creating ghosts', () => {
  const live = taskId(SESSION, 50);
  const ghost = taskId(SESSION, 51);
  const foreign = taskId(OTHER_SESSION, 52);

  const checkpointBody = [
    '# Running Background Tasks',
    'The following background tasks were running at the time this checkpoint was created.',
    '',
    JSON.stringify(
      {
        taskId: live,
        toolName: 'run_command',
        toolSummary: 'Watch CI release workflow',
        description: 'set -euo pipefail\ngh run watch 12345',
      },
      null,
      2,
    ),
    '',
    JSON.stringify(
      {
        taskId: ghost,
        toolName: 'run_command',
        toolSummary: 'Unopened ghost task',
        description: 'sleep 60',
      },
      null,
      2,
    ),
    '',
    JSON.stringify(
      {
        taskId: foreign,
        toolName: 'run_command',
        toolSummary: 'Foreign session task',
        description: 'sleep 60',
      },
      null,
      2,
    ),
    '',
    '# Conversation Logs',
    'Compact transcript footer',
  ].join('\n');

  const extracted = parseContextSummaryTasks(checkpointBody);
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].toolSummary, 'Watch CI release workflow');

  const checkpointRows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${live}\nTask Description: set -euo pipefail`,
    },
    {
      step_index: 2,
      type: 'CHECKPOINT',
      status: 'DONE',
      content: checkpointBody,
    },
  ];
  const fromCheckpoint = scanTranscriptWaits(checkpointRows, NOW, { sessionId: SESSION });
  assert.deepEqual(
    fromCheckpoint.map((item) => ({ id: item.id, label: item.label })),
    [{ id: live, label: 'Watch CI release workflow' }],
  );

  const contextSummaryRows: WaitTranscriptRow[] = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${live}\nTask Description: set -euo pipefail\ngh run watch 12345`,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: `<CONTEXT_SUMMARY>\n${checkpointBody}\n</CONTEXT_SUMMARY>`,
    },
  ];
  const fromSummary = scanTranscriptWaits(contextSummaryRows, NOW, { sessionId: SESSION });
  assert.deepEqual(
    fromSummary.map((item) => ({ id: item.id, label: item.label })),
    [{ id: live, label: 'Watch CI release workflow' }],
  );
});

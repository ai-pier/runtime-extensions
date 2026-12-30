import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import type { NativeChange, NativeTransition } from '@ai-pier/core';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { errorMessageStepType } from '../src/native-errors.ts';
import { readTranscriptSnapshot } from '../src/transcript-reader.ts';
import { seedAppDb } from './app-fixture.ts';

function rowLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj) + '\n';
}

function userRow(stepIndex: number, text: string, createdAt: string): string {
  return rowLine({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function plannerRow(
  stepIndex: number,
  createdAt: string,
  extra: Record<string, unknown> = {},
): string {
  return rowLine({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: createdAt,
    model: 'gemini-4-neon-high',
    ...extra,
  });
}

function genericRow(
  stepIndex: number,
  createdAt: string,
  content: string,
  status = 'DONE',
): string {
  return rowLine({
    step_index: stepIndex,
    type: 'GENERIC',
    status,
    created_at: createdAt,
    content,
  });
}

function systemRow(stepIndex: number, createdAt: string, content: string): string {
  return rowLine({
    step_index: stepIndex,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    created_at: createdAt,
    content,
  });
}

function encodeNativeErrorStep(message: string, code = 500): Uint8Array {
  const details = new BinaryWriter();
  details.tag(1, WireType.LengthDelimited).string(message);
  details.tag(4, WireType.Varint).bool(false);
  details.tag(7, WireType.Varint).int32(code);
  const errorStep = new BinaryWriter();
  errorStep.tag(3, WireType.LengthDelimited).bytes(details.finish());
  const outer = new BinaryWriter();
  outer.tag(1, WireType.Varint).int32(errorMessageStepType);
  outer.tag(24, WireType.LengthDelimited).bytes(errorStep.finish());
  return outer.finish();
}

function seedConversationErrorDb(profile: string, nativeId: string, stepIndex: number): void {
  const dir = join(profile, 'conversations');
  const dbPath = join(dir, `${nativeId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      step_payload BLOB NOT NULL
    );
  `);
  db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(
    stepIndex,
    errorMessageStepType,
    encodeNativeErrorStep('Native step error'),
  );
  db.close();
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  return predicate();
}

async function setupSessionEnv(t: test.TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, profile, work, nativeId, filePath };
}

test('E2E-01: final reply with active timer completes immediately before wakeup, then SYSTEM_MESSAGE splits into independent system turn (plus 107-step scale)', async (t) => {
  for (const bgSteps of [10, 107]) {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, `agy-e2e01-${bgSteps}-`);
    const nowIso = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Availability Check',
        updatedAt: nowIso,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
      },
    ]);

    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());

    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change: NativeChange) => {
      if (change.nativeId === nativeId && change.transition) {
        transitions.push(change.transition);
      }
    });
    t.after(() => stop());

    // Step 459..462: user asks, planner schedules background timer, then sends final reply while DB is IDLE + not_fully_idle=1.
    const t0 = new Date().toISOString();
    await writeFile(
      filePath,
      [
        userRow(459, 'Are you available?', t0),
        plannerRow(460, t0, {
          tool_calls: [
            { name: 'schedule', args: { DurationSeconds: 10, Prompt: 'Run diagnostics' } },
          ],
        }),
        genericRow(461, t0, 'Scheduled timer task-461', 'RUNNING'),
        plannerRow(462, t0, { content: 'Yes, I am available.' }),
      ].join(''),
      'utf8',
    );
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Availability Check',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ]);

    // BEFORE step 463 is ever written: turn-459 MUST complete immediately, and activity MUST be idle + timer waiting.
    const obsBeforeWakeup = await adapter.readObserved!(nativeId, {
      changedTurns: [],
      rewritten: false,
    });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-459'],
        ['turn.completed', 'turn-459'],
      ],
    );
    assert.equal(obsBeforeWakeup.detail.session.activity?.state, 'idle');
    assert.ok(
      obsBeforeWakeup.detail.session.activity?.waiting?.some((w) => w.kind === 'timer'),
      'expected timer waiting item on idle main turn',
    );
    const snapBefore = await readTranscriptSnapshot(profile, nativeId);
    const turn459Before = snapBefore?.ranges.find((range) => range.id === 'turn-459');
    assert.ok(turn459Before);
    const turn459RevisionBefore = turn459Before.revision;

    // Now append 463 SYSTEM_MESSAGE + bgSteps tool pairs + final diagnostics report.
    const t1 = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Availability Check',
        updatedAt: t1,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
      },
    ]);
    const wakeupLines: string[] = [systemRow(463, t1, 'Scheduled wakeup fired: Run diagnostics')];
    let step = 464;
    for (let i = 0; i < bgSteps; i++) {
      wakeupLines.push(
        plannerRow(step++, t1, {
          tool_calls: [{ name: 'run_command', args: { CommandLine: `echo check-${i}` } }],
        }),
      );
      wakeupLines.push(genericRow(step++, t1, `check-${i}`, 'DONE'));
    }
    const finalStep = step;
    wakeupLines.push(plannerRow(finalStep, t1, { content: 'Background diagnostics completed.' }));
    await appendFile(filePath, wakeupLines.join(''), 'utf8');

    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Availability Check',
        updatedAt: t1,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
      },
    ]);

    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 4), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-459'],
        ['turn.completed', 'turn-459'],
        ['turn.started', 'turn-463'],
        ['turn.completed', 'turn-463'],
      ],
    );

    // Verify turn-459 content & revision stayed completely immutable, and turn-463 starts with systemWakeup.
    const snapAfter = await readTranscriptSnapshot(profile, nativeId);
    const turn459RangeAfter = snapAfter?.ranges.find((range) => range.id === 'turn-459');
    const turn463RangeAfter = snapAfter?.ranges.find((range) => range.id === 'turn-463');
    assert.ok(turn459RangeAfter && turn463RangeAfter);
    assert.equal(turn459RangeAfter.revision, turn459RevisionBefore);
    const fullDetail = await adapter.read(nativeId);
    const turn459Assistants = fullDetail.messages.filter(
      (m) => m.turnId === 'turn-459' && m.role === 'assistant',
    );
    assert.deepEqual(
      turn459Assistants.map((m) => m.text),
      ['Yes, I am available.'],
    );
    const turn463Messages = fullDetail.messages.filter((m) => m.turnId === 'turn-463');
    assert.equal(turn463Messages[0]?.nativeType, 'systemWakeup');
    assert.equal(turn463Messages[0]?.role, 'system');
    assert.equal(turn463Messages[0]?.presentation?.kind, 'notice');
    assert.equal(turn463Messages.at(-1)?.text, 'Background diagnostics completed.');

    // Verify read({recentTurns:1}) + readHistory({before, turns:1}) pagination accuracy.
    const page1 = await adapter.read(nativeId, { recentTurns: 1 });
    assert.deepEqual(
      (page1.turns ?? []).map((turn) => turn.id),
      ['turn-463'],
    );
    assert.ok(page1.history?.before);
    const page0 = await adapter.readHistory!(nativeId, { before: page1.history!.before, turns: 1 });
    assert.deepEqual(
      (page0.turns ?? []).map((turn) => turn.id),
      ['turn-459'],
    );
    assert.equal(page0.history?.before, undefined);
  }
});

test('E2E-02: 300s timer, background task, and active child subagent complete immediately without stalling, spinning, or replaying on restart', async (t) => {
  for (const kind of ['timer', 'task', 'subagent'] as const) {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, `agy-e2e02-${kind}-`);
    const childId = randomUUID();
    const nowIso = new Date().toISOString();

    const dbRows: Parameters<typeof seedAppDb>[1] = [
      {
        id: nativeId,
        cwd: work,
        title: `Background ${kind}`,
        updatedAt: nowIso,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ];
    if (kind === 'subagent') {
      dbRows.push({
        id: childId,
        cwd: work,
        title: 'Child worker',
        updatedAt: nowIso,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        parentId: nativeId,
        agentName: 'research',
        notFullyIdle: 1,
      });
    }
    seedAppDb(profile, dbRows);

    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());

    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change: NativeChange) => {
      if (change.nativeId === nativeId && change.transition) {
        transitions.push(change.transition);
      }
    });
    t.after(() => stop());

    const toolRows =
      kind === 'timer'
        ? [
            plannerRow(101, nowIso, {
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: 300, Prompt: 'Later' } }],
            }),
            genericRow(102, nowIso, 'Scheduled timer task-102', 'RUNNING'),
          ]
        : kind === 'task'
          ? [
              plannerRow(101, nowIso, {
                tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
              }),
              genericRow(
                102,
                nowIso,
                `Tool is running as a background task with task id: ${nativeId}/task-102`,
                'RUNNING',
              ),
            ]
          : [
              plannerRow(101, nowIso, {
                tool_calls: [
                  { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Helper' } },
                ],
              }),
              genericRow(102, nowIso, `Started subagent ${childId}`, 'RUNNING'),
            ];

    await writeFile(
      filePath,
      [
        userRow(100, `Start ${kind}`, nowIso),
        ...toolRows,
        plannerRow(103, nowIso, { content: `Main reply done while ${kind} runs.` }),
      ].join(''),
      'utf8',
    );

    // Must immediately emit S100 -> C100 with no SYSTEM_MESSAGE ever written.
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-100'],
        ['turn.completed', 'turn-100'],
      ],
    );

    // Repeated readObserved() calls produce zero duplicates and no spin.
    for (let i = 0; i < 4; i++) {
      await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    }
    assert.equal(transitions.length, 2);

    // Restart with a brand-new adapter: cold-start observe() must produce zero historical replays.
    const restarted = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => restarted.close?.());
    const replayTransitions: NativeTransition[] = [];
    const stopRestarted = await restarted.observe!((change: NativeChange) => {
      if (change.nativeId === nativeId && change.transition) {
        replayTransitions.push(change.transition);
      }
    });
    t.after(() => stopRestarted());
    await restarted.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    await delay(50);
    assert.deepEqual(replayTransitions, []);
  }
});

test('E2E-03: mid-turn SYSTEM_MESSAGE between tool steps never splits turn, emits no systemWakeup notice, and never completes prematurely', async (t) => {
  const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-e2e03-midturn-');
  const t0 = new Date().toISOString();
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Mid-turn System Message',
      updatedAt: t0,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
    },
  ]);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change: NativeChange) => {
    if (change.nativeId === nativeId && change.transition) {
      transitions.push(change.transition);
    }
  });
  t.after(() => stop());

  await writeFile(
    filePath,
    [
      userRow(200, 'Investigate issue', t0),
      plannerRow(201, t0, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      }),
      genericRow(202, t0, 'file-a.ts', 'DONE'),
      systemRow(203, t0, 'mid-turn background update'),
      plannerRow(204, t0, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat file-a.ts' } }],
      }),
      genericRow(205, t0, 'export const ok = true;', 'DONE'),
    ].join(''),
    'utf8',
  );

  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(await waitFor(() => transitions.length >= 1), true);
  assert.deepEqual(
    transitions.map((tr) => [tr.type, tr.turnId]),
    [['turn.started', 'turn-200']],
  );

  // Now complete turn-200 with final response.
  await appendFile(filePath, plannerRow(206, t0, { content: 'Final response.' }), 'utf8');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Mid-turn System Message',
      updatedAt: t0,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  const obs = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(await waitFor(() => transitions.length >= 2), true);
  assert.deepEqual(
    transitions.map((tr) => [tr.type, tr.turnId]),
    [
      ['turn.started', 'turn-200'],
      ['turn.completed', 'turn-200'],
    ],
  );
  assert.deepEqual(
    (obs.detail.turns ?? []).map((turn) => turn.id),
    ['turn-200'],
  );
  assert.equal(
    obs.detail.messages.some((m) => m.nativeType === 'systemWakeup'),
    false,
  );
});

test('E2E-04: ambiguous notFullyIdle and unsettled states strictly block turn.completed, then emit once when real completion lands', async (t) => {
  // 4a: IDLE + notFullyIdle=1 with NO waiting must block even with DONE final answer.
  {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-e2e04-nowait-');
    const t0 = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Ambiguous NotFullyIdle',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ]);
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());
    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change) => {
      if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
    });
    t.after(() => stop());

    await writeFile(
      filePath,
      [userRow(300, 'Do work', t0), plannerRow(301, t0, { content: 'Intermediate done' })].join(''),
      'utf8',
    );
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 1), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [['turn.started', 'turn-300']],
    );

    // Flip notFullyIdle=0 -> now completes once.
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Ambiguous NotFullyIdle',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
      },
    ]);
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-300'],
        ['turn.completed', 'turn-300'],
      ],
    );
  }

  // 4b-4d: Active timer waiting, but trailing turn has only tool / commentary / empty content -> must block.
  for (const variant of ['tool-only', 'commentary-only', 'empty-final'] as const) {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, `agy-e2e04-${variant}-`);
    const t0 = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: variant,
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ]);
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());
    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change) => {
      if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
    });
    t.after(() => stop());

    const rows = [
      userRow(310, 'Start', t0),
      plannerRow(311, t0, {
        ...(variant === 'commentary-only' ? { content: 'Scheduling now...' } : {}),
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Check' } }],
      }),
      genericRow(312, t0, 'Scheduled timer', 'RUNNING'),
      ...(variant === 'empty-final' ? [plannerRow(313, t0, { content: '   ' })] : []),
    ];
    await writeFile(filePath, rows.join(''), 'utf8');
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 1), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [['turn.started', 'turn-310']],
    );

    // Append real settled final_answer -> completes once.
    await appendFile(filePath, plannerRow(314, t0, { content: 'Now settled.' }), 'utf8');
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-310'],
        ['turn.completed', 'turn-310'],
      ],
    );
  }

  // 4e: Fresh re-check flips DB to RUNNING during checkWriters({fresh:true}) -> must block!
  {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-e2e04-fresh-');
    const t0 = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Fresh Flip',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ]);
    let writerChecks = 0;
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => {
        writerChecks += 1;
        // On the second check (fresh re-verification), flip DB to RUNNING before returning.
        if (writerChecks === 2) {
          seedAppDb(profile, [
            {
              id: nativeId,
              cwd: work,
              title: 'Fresh Flip',
              updatedAt: t0,
              status: 'CASCADE_RUN_STATUS_RUNNING',
              notFullyIdle: 1,
            },
          ]);
        }
        return new Set([nativeId]);
      },
    });
    t.after(() => adapter.close?.());
    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change) => {
      if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
    });
    t.after(() => stop());

    await writeFile(
      filePath,
      [
        userRow(320, 'Run', t0),
        plannerRow(321, t0, {
          tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Wait' } }],
        }),
        genericRow(322, t0, 'Scheduled', 'RUNNING'),
        plannerRow(323, t0, { content: 'Settled answer.' }),
      ].join(''),
      'utf8',
    );
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 1), true);
    // Must NOT emit turn.completed because fresh re-check saw RUNNING.
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [['turn.started', 'turn-320']],
    );

    // Return DB to IDLE + notFullyIdle=1 -> now completes cleanly once.
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Fresh Flip',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 1,
      },
    ]);
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-320'],
        ['turn.completed', 'turn-320'],
      ],
    );
  }
});

test('R1, R5, R6, R7: coalesced final+SYSTEM_MESSAGE, cold-start running system turn, consecutive wakeups, and adjacent ERROR_MESSAGE attribution', async (t) => {
  // R1 + R6: final and two consecutive SYSTEM_MESSAGE rows land in one append (missing intermediate IDLE).
  {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-r1-r6-');
    const t0 = new Date().toISOString();
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Coalesced Wakeup',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
      },
    ]);
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());
    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change) => {
      if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
    });
    t.after(() => stop());

    // First write user turn while running
    await writeFile(filePath, userRow(459, 'Check', t0), 'utf8');
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 1), true);

    // Append final reply + TWO consecutive SYSTEM_MESSAGE rows at once while DB stays RUNNING.
    await appendFile(
      filePath,
      [
        plannerRow(462, t0, { content: 'Done initial.' }),
        systemRow(463, t0, 'wakeup 1'),
        systemRow(464, t0, 'wakeup 2'),
      ].join(''),
      'utf8',
    );
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 3), true);
    // turn-459 completes, ONLY ONE system turn (turn-463) starts, and wakeup-only turn-463 does NOT complete!
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-459'],
        ['turn.completed', 'turn-459'],
        ['turn.started', 'turn-463'],
      ],
    );

    // Even if DB flips IDLE while turn-463 only has systemWakeup notice, it MUST NOT emit turn.completed!
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Coalesced Wakeup',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
      },
    ]);
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    await delay(50);
    assert.equal(transitions.length, 3);
  }

  // R5: Cold start while a system-wakeup turn is actively running -> emits S463 -> C463 on finish without replaying turn-459.
  {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-r5-cold-running-');
    const t0 = new Date().toISOString();
    await writeFile(
      filePath,
      [
        userRow(459, 'Monitor', t0),
        plannerRow(462, t0, { content: 'Monitoring started.' }),
        systemRow(463, t0, 'wakeup fired'),
        plannerRow(464, t0, {
          status: 'RUNNING',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'check' } }],
        }),
      ].join(''),
      'utf8',
    );
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Cold Running Wakeup',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
      },
    ]);
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set([nativeId]),
    });
    t.after(() => adapter.close?.());
    const transitions: NativeTransition[] = [];
    const stop = await adapter.observe!((change) => {
      if (change.nativeId === nativeId && change.transition) transitions.push(change.transition);
    });
    t.after(() => stop());

    // Finish turn-463
    await appendFile(
      filePath,
      [genericRow(465, t0, 'ok', 'DONE'), plannerRow(466, t0, { content: 'Monitor report.' })].join(
        '',
      ),
      'utf8',
    );
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Cold Running Wakeup',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
      },
    ]);
    await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
    assert.equal(await waitFor(() => transitions.length >= 2), true);
    assert.deepEqual(
      transitions.map((tr) => [tr.type, tr.turnId]),
      [
        ['turn.started', 'turn-463'],
        ['turn.completed', 'turn-463'],
      ],
    );
  }

  // R7: Native ERROR_MESSAGE attribution on both sides of a SYSTEM_MESSAGE boundary.
  {
    const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-r7-error-');
    const t0 = new Date().toISOString();
    await writeFile(
      filePath,
      [
        userRow(10, 'Hello', t0),
        plannerRow(11, t0, { content: 'Initial answer.' }),
        // Error at step 12 belongs to turn-10 (before step 15 wakeup).
        systemRow(15, t0, 'wakeup'),
        // Error at step 16 belongs to turn-15 (after step 15 wakeup).
      ].join(''),
      'utf8',
    );
    seedConversationErrorDb(profile, nativeId, 12);
    seedConversationErrorDb(profile, nativeId, 16);
    seedAppDb(profile, [
      {
        id: nativeId,
        cwd: work,
        title: 'Error Attribution',
        updatedAt: t0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        notFullyIdle: 0,
      },
    ]);
    const adapter = createAgyAppAdapter({
      profile,
      watchFiles: false,
      checkWriters: async () => new Set(),
    });
    t.after(() => adapter.close?.());
    const detail = await adapter.read(nativeId);
    const err12 = detail.messages.find((m) => m.id.includes('step-12'));
    const err16 = detail.messages.find((m) => m.id.includes('step-16'));
    assert.equal(err12?.turnId, 'turn-10');
    assert.equal(err16?.turnId, 'turn-15');
    assert.equal((detail.turns ?? []).find((turn) => turn.id === 'turn-10')?.status, 'failed');
    assert.equal((detail.turns ?? []).find((turn) => turn.id === 'turn-15')?.status, 'failed');
  }
});

test('R8/R9/R10: pending turn, image-only turn, and duplicate text across system wakeup never misconsume or lose requestId', async (t) => {
  const { profile, work, nativeId, filePath } = await setupSessionEnv(t, 'agy-r8-r10-pending-');
  const t0 = new Date().toISOString();
  await writeFile(
    filePath,
    [userRow(10, 'Ping', t0), plannerRow(11, t0, { content: 'Pong' })].join(''),
    'utf8',
  );
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Pending Across Wakeup',
      updatedAt: t0,
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: true };
    },
    async send(input) {
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: nativeId };
    },
  };

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  // Send a duplicate-text prompt ("Ping") that has NOT flushed to disk yet.
  await adapter.send!(nativeId, 'Ping', undefined, undefined, { requestId: 'req-dup-1' });

  // Before the user turn flushes, a SYSTEM_MESSAGE wakeup + reply lands on disk.
  await appendFile(
    filePath,
    [
      systemRow(12, t0, 'background wakeup'),
      plannerRow(13, t0, { content: 'Background note' }),
    ].join(''),
    'utf8',
  );

  // Pending turn MUST NOT be consumed by turn-10 (historical "Ping") or turn-12 (systemWakeup)!
  const midDetail = await adapter.read(nativeId);
  assert.ok(
    (midDetail.turns ?? []).some((turn) => turn.id.startsWith('pending-')),
    'pending turn must remain active until matching new user turn flushes',
  );

  // Now the real user turn-14 ("Ping") flushes to disk -> consumes pending and keeps requestId!
  await appendFile(
    filePath,
    [userRow(14, 'Ping', t0), plannerRow(15, t0, { content: 'Second pong' })].join(''),
    'utf8',
  );
  const finalDetail = await adapter.read(nativeId);
  assert.equal(
    (finalDetail.turns ?? []).some((turn) => turn.id.startsWith('pending-')),
    false,
  );
  const turn14User = finalDetail.messages.find((m) => m.turnId === 'turn-14' && m.role === 'user');
  assert.equal(turn14User?.sourceMessageId, 'req-dup-1');
  const turn10User = finalDetail.messages.find((m) => m.turnId === 'turn-10' && m.role === 'user');
  assert.equal(turn10User?.sourceMessageId, 'step-10');

  // Image-only pending turn across a system wakeup also stays unmatched until its real user turn flushes.
  const imgBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
    'base64',
  );
  let uploadedImagePath = '';
  const imgBridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: true };
    },
    async send(input) {
      const match = /^-\s+(\/.+)$/m.exec(input.text);
      if (match) uploadedImagePath = match[1].trim();
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: nativeId };
    },
  };
  const imgAdapter = createAgyAppAdapter({
    profile,
    bridge: imgBridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => imgAdapter.close?.());
  await imgAdapter.send!(nativeId, '', [{ mediaType: 'image/png', data: imgBase64 }], undefined, {
    requestId: 'req-img-only',
  });
  assert.ok(uploadedImagePath.endsWith('.png'));

  await appendFile(
    filePath,
    [systemRow(16, t0, 'another wakeup'), plannerRow(17, t0, { content: 'Wakeup note' })].join(''),
    'utf8',
  );
  const midImg = await imgAdapter.read(nativeId);
  assert.ok((midImg.turns ?? []).some((turn) => turn.id.startsWith('pending-')));

  await appendFile(
    filePath,
    [
      rowLine({
        step_index: 18,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: t0,
        content: `<USER_REQUEST>\n[Attached images — please call read_file on each path to inspect them:]\n- ${uploadedImagePath}\n</USER_REQUEST>`,
      }),
      plannerRow(19, t0, { content: 'Image received' }),
    ].join(''),
    'utf8',
  );
  const doneImg = await imgAdapter.read(nativeId);
  assert.equal(
    (doneImg.turns ?? []).some((turn) => turn.id.startsWith('pending-')),
    false,
  );
  const turn18Img = doneImg.messages.find((m) => m.turnId === 'turn-18' && m.role === 'user');
  assert.equal(turn18Img?.sourceMessageId, 'req-img-only');
});

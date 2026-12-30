import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '@ai-pier/core';
import type { TurnRange } from '@ai-pier/adapter-acp/core';
import {
  hasRangeSettledFinalAnswer,
  hasRangeTerminalEvidence,
  hasTrailingSettledFinalAnswer,
  isSessionBlockingTerminal,
} from '../src/app-turn-evidence.ts';
import type { RawTranscriptRow } from '../src/transcript.ts';
import {
  advanceTurnBoundary,
  findProvedTurnBoundaries,
  INITIAL_TURN_BOUNDARY_STATE,
  type TurnBoundaryState,
} from '../src/transcript-turn-boundary.ts';

test('advanceTurnBoundary enforces all 8 state transition rules strictly', () => {
  // 1. USER_INPUT and USER_EXPLICIT always start a user turn and reset afterFinal.
  assert.deepEqual(
    advanceTurnBoundary({ afterFinal: true }, { type: 'USER_INPUT', content: 'hi' }),
    { boundary: 'user', next: { afterFinal: false } },
  );
  assert.deepEqual(
    advanceTurnBoundary({ afterFinal: false }, { source: 'USER_EXPLICIT', content: 'hi' }),
    { boundary: 'user', next: { afterFinal: false } },
  );

  // 2. PLANNER_RESPONSE with non-empty tool_calls resets afterFinal to false.
  assert.deepEqual(
    advanceTurnBoundary(
      { afterFinal: true },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'running tool',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      },
    ),
    { next: { afterFinal: false } },
  );

  // 3. PLANNER_RESPONSE without tool_calls, terminal completed status, and non-empty text sets afterFinal = true.
  for (const status of ['DONE', 'COMPLETED', 'SUCCESS', 'done']) {
    assert.deepEqual(
      advanceTurnBoundary(
        { afterFinal: false },
        { type: 'PLANNER_RESPONSE', status, content: 'Final reply', tool_calls: [] },
      ),
      { next: { afterFinal: true } },
    );
  }

  // 4. Non-terminal / failed / cancelled / empty / thinking-only PLANNER_RESPONSE resets afterFinal to false.
  for (const row of [
    { type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'streaming...' },
    { type: 'PLANNER_RESPONSE', status: 'GENERATING', content: 'streaming...' },
    { type: 'PLANNER_RESPONSE', status: 'FAILED', content: 'err' },
    { type: 'PLANNER_RESPONSE', status: 'CANCELLED', content: 'cancelled' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', content: '   ', thinking: 'only thought' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'only thought' },
    { type: 'PLANNER_RESPONSE', content: 'missing status' },
  ] satisfies RawTranscriptRow[]) {
    assert.deepEqual(advanceTurnBoundary({ afterFinal: true }, row), {
      next: { afterFinal: false },
    });
  }

  // 5. GENERIC always resets afterFinal to false.
  assert.deepEqual(
    advanceTurnBoundary({ afterFinal: true }, { type: 'GENERIC', status: 'DONE', content: 'ok' }),
    { next: { afterFinal: false } },
  );

  // 6 & 7. SYSTEM_MESSAGE splits ONLY when afterFinal === true, and strictly matches row.type.
  assert.deepEqual(
    advanceTurnBoundary(
      { afterFinal: true },
      { type: 'SYSTEM_MESSAGE', content: 'scheduled wakeup fired' },
    ),
    { boundary: 'system-wakeup', next: { afterFinal: false } },
  );
  assert.deepEqual(
    advanceTurnBoundary(
      { afterFinal: false },
      { type: 'SYSTEM_MESSAGE', content: 'mid-turn wakeup' },
    ),
    { next: { afterFinal: false } },
  );

  // Text containing <SYSTEM_MESSAGE> inside USER_INPUT or metadata must never trigger system-wakeup.
  assert.deepEqual(
    advanceTurnBoundary(
      { afterFinal: true },
      { type: 'USER_INPUT', content: '<SYSTEM_MESSAGE>hello</SYSTEM_MESSAGE>' },
    ),
    { boundary: 'user', next: { afterFinal: false } },
  );
  assert.deepEqual(
    advanceTurnBoundary(
      { afterFinal: true },
      { type: 'CONTEXT_SUMMARY', content: '<SYSTEM_MESSAGE>ignore</SYSTEM_MESSAGE>' },
    ),
    { next: { afterFinal: true } },
  );

  // 8. Metadata rows preserve afterFinal state unchanged.
  const trueState: TurnBoundaryState = { afterFinal: true };
  const falseState: TurnBoundaryState = { afterFinal: false };
  assert.deepEqual(advanceTurnBoundary(trueState, { type: 'CONTEXT_SUMMARY' }), {
    next: trueState,
  });
  assert.deepEqual(advanceTurnBoundary(falseState, { type: 'CONTEXT_SUMMARY' }), {
    next: falseState,
  });
});

test('consecutive SYSTEM_MESSAGE rows after a final answer open only one system-wakeup turn', () => {
  const rows: RawTranscriptRow[] = [
    { step_index: 1, type: 'USER_INPUT', content: 'start' },
    { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' },
    { step_index: 3, type: 'SYSTEM_MESSAGE', content: 'first wakeup' },
    { step_index: 4, type: 'SYSTEM_MESSAGE', content: 'second wakeup' },
  ];
  const boundaries = findProvedTurnBoundaries(rows, true);
  assert.deepEqual(boundaries, [
    { lineIndex: 0, kind: 'user', beforeState: INITIAL_TURN_BOUNDARY_STATE },
    { lineIndex: 2, kind: 'system-wakeup', beforeState: { afterFinal: true } },
  ]);
});

test('findProvedTurnBoundaries ignores unproven leading SYSTEM_MESSAGE in truncated windows', () => {
  const truncatedRows: RawTranscriptRow[] = [
    { step_index: 10, type: 'SYSTEM_MESSAGE', content: 'unproven leading wakeup' },
    { step_index: 11, type: 'CONTEXT_SUMMARY', content: 'meta' },
    { step_index: 12, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'anchor final' },
    { step_index: 13, type: 'SYSTEM_MESSAGE', content: 'proven wakeup' },
    { step_index: 14, type: 'USER_INPUT', content: 'next user' },
  ];
  const boundaries = findProvedTurnBoundaries(truncatedRows, false);
  assert.deepEqual(boundaries, [
    { lineIndex: 3, kind: 'system-wakeup', beforeState: { afterFinal: true } },
    { lineIndex: 4, kind: 'user', beforeState: { afterFinal: false } },
  ]);
});

test('hasRangeSettledFinalAnswer, hasRangeTerminalEvidence, and isSessionBlockingTerminal enforce strict evidence rules', () => {
  const baseRange: TurnRange = {
    id: 'turn-10',
    start: 0,
    end: 2,
    status: 'completed',
    revision: 'r1',
    previousRevision: '',
  };

  // Provisional final_answer must never count as settled.
  const provisionalMsgs: Message[] = [
    { id: 'u1', turnId: 'turn-10', role: 'user', text: 'hi' },
    {
      id: 'a1',
      turnId: 'turn-10',
      role: 'assistant',
      phase: 'final_answer',
      text: 'draft answer',
      provisional: true,
    },
  ];
  assert.equal(hasRangeSettledFinalAnswer(baseRange, provisionalMsgs), false);
  assert.equal(
    hasTrailingSettledFinalAnswer({ messages: provisionalMsgs, ranges: [baseRange] }),
    false,
  );

  // Settled final_answer followed by a tool call is no longer settled.
  const trailingToolMsgs: Message[] = [
    { id: 'u1', turnId: 'turn-10', role: 'user', text: 'hi' },
    { id: 'a1', turnId: 'turn-10', role: 'assistant', phase: 'final_answer', text: 'done' },
    {
      id: 't1',
      turnId: 'turn-10',
      role: 'tool',
      text: 'running',
      presentation: { kind: 'tool', name: 'run_command', status: 'running' },
    },
  ];
  assert.equal(hasRangeSettledFinalAnswer({ ...baseRange, end: 3 }, trailingToolMsgs), false);

  // A systemWakeup notice alone never counts as completed terminal evidence.
  const wakeupOnlyRange: TurnRange = {
    id: 'turn-20',
    start: 0,
    end: 1,
    status: 'completed',
    revision: 'r2',
    previousRevision: 'r1',
  };
  const wakeupOnlyMsgs: Message[] = [
    {
      id: 'turn-20/step-20',
      turnId: 'turn-20',
      sourceMessageId: 'step-20',
      nativeType: 'systemWakeup',
      role: 'system',
      text: '',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
    },
  ];
  assert.equal(hasRangeTerminalEvidence(wakeupOnlyRange, wakeupOnlyMsgs, 'turn.completed'), false);
  assert.equal(hasRangeSettledFinalAnswer(wakeupOnlyRange, wakeupOnlyMsgs), false);

  // Background-only IDLE + notFullyIdle + waiting + settled final answer unblocks terminal.
  const idleSession = {
    nativeId: 's1',
    nativeStatus: 'CASCADE_RUN_STATUS_IDLE',
    notFullyIdle: true,
  };
  const waitingActivity = {
    state: 'idle' as const,
    waiting: [{ id: 'timer-1', kind: 'timer' as const, label: 'scheduled wakeup' }],
  };
  assert.equal(
    isSessionBlockingTerminal({
      session: idleSession,
      writers: new Set(['s1']),
      activity: waitingActivity,
      hasPendingTurn: false,
      hasSettledFinalAnswer: true,
    }),
    false,
  );
  // Missing settled final answer or missing waiting blocks terminal.
  assert.equal(
    isSessionBlockingTerminal({
      session: idleSession,
      writers: new Set(['s1']),
      activity: waitingActivity,
      hasPendingTurn: false,
      hasSettledFinalAnswer: false,
    }),
    true,
  );
  assert.equal(
    isSessionBlockingTerminal({
      session: idleSession,
      writers: new Set(['s1']),
      activity: { state: 'idle' },
      hasPendingTurn: false,
      hasSettledFinalAnswer: true,
    }),
    true,
  );
});

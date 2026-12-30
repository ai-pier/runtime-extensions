import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeChange } from '@ai-pier/core';
import {
  disconnectAllLiveSessions,
  enqueuePermissionRequest,
  settlePromptError,
  settlePromptSuccess,
} from '../src/live-controls.ts';
import type { LiveSessionState, LiveTurnState } from '../src/live-projection.ts';
import { applyLiveSessionUpdate, buildApprovalCard } from '../src/live-updates.ts';

function createActiveSession(nativeId = 'dsh-throttle-1'): {
  session: LiveSessionState;
  turn: LiveTurnState;
} {
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  const turn: LiveTurnState = {
    turnId: 'turn-1',
    turnNumber: 1,
    localAttemptId: 'attempt-1',
    startedAt: '2026-12-30T00:00:00.000Z',
    userText: 'hello',
    coldTurnIndexBeforeStart: 0,
    status: 'running',
    cancelling: false,
    textSegmentIndex: 0,
    entries: [],
    toolByCallId: new Map(),
    assistantByKey: new Map(),
    approvals: new Map(),
    completion,
    resolveCompletion,
  };
  const session: LiveSessionState = {
    nativeId,
    cwd: '/tmp',
    title: 'Throttle Test',
    updatedAt: '2026-12-30T00:00:00.000Z',
    recencyAt: '2026-12-30T00:00:00.000Z',
    activatedOnClient: true,
    busy: true,
    consumedColdTurnCount: 0,
    activeTurn: turn,
    completedTurns: [],
  };
  return { session, turn };
}

test('DSH agent_message_chunk throttles 4,000 burst chunks by > 40x and flushes cleanly before turn completion', () => {
  const { session, turn } = createActiveSession();
  const events: NativeChange[] = [];
  const publish = (change: NativeChange) => events.push(change);

  for (let i = 0; i < 4000; i++) {
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-1',
          content: { type: 'text', text: 'abcde' },
        },
      },
      'obs-1',
      publish,
      () => {},
    );
  }

  // Before settle: leading edge emitted only 1 frame (instead of 4,000).
  const liveBeforeSettle = events.filter((e) => e.liveText);
  assert.ok(
    liveBeforeSettle.length <= 2,
    `expected <=2 publishes during burst, got ${liveBeforeSettle.length}`,
  );

  // Settling the turn flushes the full 20,000-char text BEFORE turn.completed.
  settlePromptSuccess(session, turn, 'end_turn', publish);

  const liveEvents = events.filter((e) => e.liveText);
  assert.ok(
    liveEvents.length <= 100,
    `expected >40x reduction from 4000 chunks, got ${liveEvents.length}`,
  );
  const lastLiveIdx = events.findLastIndex((e) => Boolean(e.liveText));
  const completedIdx = events.findIndex((e) => e.transition?.type === 'turn.completed');
  assert.ok(
    lastLiveIdx >= 0 && completedIdx > lastLiveIdx,
    'final liveText must precede turn.completed',
  );
  assert.equal(events[lastLiveIdx].liveText?.text.length, 20_000, 'zero characters dropped');
});

test('DSH flushes buffered liveText immediately before tool_call, approval card, error, and disconnect', () => {
  // 1. Flush before tool_call
  {
    const { session, turn } = createActiveSession('dsh-tool-flush');
    const events: NativeChange[] = [];
    const publish = (change: NativeChange) => events.push(change);
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Part 1 ' },
        },
      },
      'obs-1',
      publish,
      () => {},
    );
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2' } },
      },
      'obs-1',
      publish,
      () => {},
    );
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash' },
      },
      'obs-1',
      publish,
      () => {},
    );
    const toolIdx = events.findIndex((e) => e.transition?.type === 'item.started');
    assert.ok(toolIdx > 0);
    assert.equal(events[toolIdx - 1].liveText?.text, 'Part 1 Part 2');
    settlePromptSuccess(session, turn, 'end_turn', publish);
  }

  // 2. Flush before approval card
  {
    const { session, turn } = createActiveSession('dsh-approval-flush');
    const events: NativeChange[] = [];
    const publish = (change: NativeChange) => events.push(change);
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
      },
      'obs-1',
      publish,
      () => {},
    );
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'B' } },
      },
      'obs-1',
      publish,
      () => {},
    );
    buildApprovalCard(
      {
        sessionId: session.nativeId,
        toolCall: { toolCallId: 'c2', name: 'bash' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
      '/tmp',
      undefined,
      session,
    );
    assert.equal(events.at(-1)?.liveText?.text, 'AB');
    settlePromptError(session, turn, new Error('boom'), publish);
  }

  // 3. Flush before disconnect
  {
    const { session } = createActiveSession('dsh-disconnect-flush');
    const events: NativeChange[] = [];
    const publish = (change: NativeChange) => events.push(change);
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
      },
      'obs-1',
      publish,
      () => {},
    );
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'World' } },
      },
      'obs-1',
      publish,
      () => {},
    );
    disconnectAllLiveSessions([session], publish);
    const failIdx = events.findIndex((e) => e.transition?.type === 'turn.failed');
    assert.ok(failIdx > 0);
    assert.equal(events[failIdx - 1].liveText?.text, 'Hello World');
  }
});

test('P2-2: two independent LiveSessionState instances with the same sessionId never cross-flush or collide', () => {
  const sharedId = 'dsh-shared-session-id';
  const a = createActiveSession(sharedId);
  const b = createActiveSession(sharedId);
  const eventsA: NativeChange[] = [];
  const eventsB: NativeChange[] = [];

  // Both instances emit a leading chunk + a buffered second chunk.
  for (const [inst, sink, prefix] of [
    [a, eventsA, 'A'],
    [b, eventsB, 'B'],
  ] as const) {
    applyLiveSessionUpdate(
      inst.session,
      {
        sessionId: sharedId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${prefix}1` },
        },
      },
      `obs-${prefix}`,
      (c) => sink.push(c),
      () => {},
    );
    applyLiveSessionUpdate(
      inst.session,
      {
        sessionId: sharedId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${prefix}2` },
        },
      },
      `obs-${prefix}`,
      (c) => sink.push(c),
      () => {},
    );
  }

  assert.equal(eventsA.filter((e) => e.liveText).length, 1);
  assert.equal(eventsB.filter((e) => e.liveText).length, 1);

  // Trigger approval card & settle on instance B: must flush B ONLY, never touching A's buffered chunk.
  buildApprovalCard(
    {
      sessionId: sharedId,
      toolCall: { toolCallId: 'tool-b', name: 'bash' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
    '/tmp',
    undefined,
    b.session,
  );
  assert.equal(eventsB.at(-1)?.liveText?.text, 'B1B2');
  assert.equal(
    eventsA.filter((e) => e.liveText).length,
    1,
    'instance B approval must not cross-flush A',
  );

  settlePromptSuccess(b.session, b.turn, 'end_turn', (c) => eventsB.push(c));
  assert.equal(
    eventsA.filter((e) => e.liveText).length,
    1,
    'instance B settle must not cross-flush A',
  );

  // Now settle instance A -> A flushes its own buffered text cleanly.
  settlePromptSuccess(a.session, a.turn, 'end_turn', (c) => eventsA.push(c));
  const lastLiveA = eventsA.findLast((e) => Boolean(e.liveText));
  assert.equal(lastLiveA?.liveText?.text, 'A1A2');
});

test('P2-2 production enqueuePermissionRequest (3-arg buildApprovalCard) flushes B1 -> B1B2 -> approval strictly without touching same-ID instance A', () => {
  const sharedId = 'dsh-prod-approval-shared';
  const a = createActiveSession(sharedId);
  const b = createActiveSession(sharedId);
  const eventsA: NativeChange[] = [];
  const eventsB: NativeChange[] = [];
  const publishA = (c: NativeChange) => eventsA.push(c);
  const publishB = (c: NativeChange) => eventsB.push(c);

  for (const [inst, publish, prefix] of [
    [a, publishA, 'A'],
    [b, publishB, 'B'],
  ] as const) {
    applyLiveSessionUpdate(
      inst.session,
      {
        sessionId: sharedId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${prefix}1` },
        },
      },
      `obs-${prefix}`,
      publish,
      () => {},
    );
    applyLiveSessionUpdate(
      inst.session,
      {
        sessionId: sharedId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${prefix}2` },
        },
      },
      `obs-${prefix}`,
      publish,
      () => {},
    );
  }

  // Exercise the unmodified production enqueuePermissionRequest() path (calls 3-arg buildApprovalCard).
  void enqueuePermissionRequest(
    b.session,
    {
      sessionId: sharedId,
      toolCall: { toolCallId: 'call-prod-1', name: 'bash' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
    publishB,
  );

  // Strict ordering on B: B1 -> B1B2 -> approval session notification!
  assert.equal(eventsB.length, 3, 'expected B1, flushed B1B2, then session approval notification');
  assert.equal(eventsB[0].liveText?.text, 'B1');
  assert.equal(eventsB[1].liveText?.text, 'B1B2');
  assert.equal(eventsB[2].scope, 'session');

  // Instance A (identical sessionId & cwd) must remain completely untouched!
  assert.equal(eventsA.length, 1);
  assert.equal(eventsA[0].liveText?.text, 'A1');

  // Settle both cleanly (zero leaked timers / pending approval promises).
  settlePromptSuccess(b.session, b.turn, 'end_turn', publishB);
  settlePromptSuccess(a.session, a.turn, 'end_turn', publishA);
  assert.equal(eventsA.findLast((e) => Boolean(e.liveText))?.liveText?.text, 'A1A2');
});

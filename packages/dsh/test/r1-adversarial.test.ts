import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import type { LiveMessage, NativeChange } from '@ai-pier/core';
import { liveHistory, projectLiveTranscript } from '@ai-pier/core/live';
import { createDshAdapter } from '../src/index.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (v: T) => boolean,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

async function writeZstdSession(
  dshHome: string,
  sessionId: string,
  cwd: string,
  events: readonly Record<string, unknown>[],
  createdAt = Date.UTC(2026, 11, 29, 10, 0, 0),
): Promise<void> {
  const sessionDir = join(dshHome, 'sessions', 'proj-r1', sessionId);
  await mkdir(sessionDir, { recursive: true });
  const lines = [
    JSON.stringify({ version: 4, id: sessionId, createdAt, cwd }),
    ...events.map((ev) => JSON.stringify(ev)),
  ];
  await writeFile(
    join(sessionDir, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')),
  );
}

function buildThreePersistedTurns(baseTime: number): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  let seq = 0;
  for (let turn = 1; turn <= 3; turn++) {
    const t = baseTime + turn * 1_000;
    events.push({ seq: seq++, type: 'turn/start', time: t, data: { turn } });
    events.push({
      seq: seq++,
      type: 'user/message',
      time: t + 10,
      surfaceOp: 'append',
      data: {
        id: `u-${turn}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `Persisted user ${turn}` }],
      },
    });
    events.push({
      seq: seq++,
      type: 'assistant/message',
      time: t + 20,
      surfaceOp: 'append',
      data: {
        turn,
        step: 1,
        message: {
          id: `a-${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          content: [{ type: 'text', text: `Persisted reply ${turn}` }],
        },
        stream: [],
      },
    });
    events.push({
      seq: seq++,
      type: 'turn/end',
      time: t + 30,
      data: { turn, reason: { kind: 'completed' } },
    });
  }
  return events;
}

function collectLiveRow(liveRows: Map<string, LiveMessage>, change: NativeChange): void {
  const sample = change.liveText;
  if (!sample) return;
  const key = `${sample.turnId}:${sample.itemId}`;
  const existing = liveRows.get(key);
  liveRows.set(key, {
    id: `live:${sample.turnId}:${sample.itemId}`,
    turnId: sample.turnId,
    anchor: 'turn',
    sourceMessageId: sample.itemId,
    ...(sample.inputId && { inputId: sample.inputId }),
    at: existing?.at ?? new Date().toISOString(),
    text: sample.text,
    ...(sample.phase && { phase: sample.phase }),
  });
}

test('P1-01: trailing empty persisted turn-4 (blocked and completed) advances next send to turn-5 with 0 pendingOutputs', async () => {
  for (const emptyReasonKind of ['blocked', 'completed'] as const) {
    const root = await mkdtemp(join(tmpdir(), `pier-dsh-p101-${emptyReasonKind}-`));
    const workDir = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    await mkdir(workDir, { recursive: true });
    await mkdir(dshHome, { recursive: true });

    const sessionId = `dsh-empty-turn-${emptyReasonKind}`;
    const t0 = Date.UTC(2026, 11, 29, 10, 0, 0);
    const events = buildThreePersistedTurns(t0);
    // Append an empty turn-4 (only turn/start + turn/end, zero user/assistant messages).
    events.push({ seq: events.length, type: 'turn/start', time: t0 + 4_000, data: { turn: 4 } });
    events.push({
      seq: events.length,
      type: 'turn/end',
      time: t0 + 4_050,
      data: { turn: 4, reason: { kind: emptyReasonKind } },
    });
    await writeZstdSession(dshHome, sessionId, workDir, events, t0);

    const adapter = createDshAdapter({
      executable: process.execPath,
      args: [mockScript],
      profile: dshHome,
    });
    const liveRows = new Map<string, LiveMessage>();
    const stopObserve = await adapter.observe!((change) => collectLiveRow(liveRows, change));

    try {
      const receipt = await adapter.send(sessionId, 'Continue after empty turn', [], undefined, {
        requestId: `req-p101-${emptyReasonKind}`,
      });
      assert.equal(
        receipt.turnId,
        'turn-5',
        `trailing empty ${emptyReasonKind} turn-4 must allocate turn-5`,
      );

      await waitFor(
        () => adapter.read(sessionId),
        (d) =>
          d.session.activity?.state === 'idle' &&
          d.messages.some(
            (m) => m.role === 'assistant' && m.text.includes('Continue after empty turn'),
          ),
      );

      // Persist DSH's real turn-5 into session.v4.jsonl.zstd.
      const t5 = Date.now();
      events.push({ seq: events.length, type: 'turn/start', time: t5 - 200, data: { turn: 5 } });
      events.push({
        seq: events.length,
        type: 'user/message',
        time: t5 - 180,
        surfaceOp: 'append',
        data: {
          id: 'u-5',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Continue after empty turn' }],
        },
      });
      events.push({
        seq: events.length,
        type: 'assistant/message',
        time: t5 - 50,
        surfaceOp: 'append',
        data: {
          turn: 5,
          step: 1,
          message: {
            id: 'a-5',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'Persisted turn 5 reply' }],
          },
          stream: [],
        },
      });
      events.push({
        seq: events.length,
        type: 'turn/end',
        time: t5,
        data: { turn: 5, reason: { kind: 'completed' } },
      });
      await writeZstdSession(dshHome, sessionId, workDir, events, t0);

      const coldDetail = await adapter.read(sessionId);
      assert.equal(coldDetail.session.activity?.state, 'idle');
      assert.equal(coldDetail.turns?.at(-1)?.id, 'turn-5');
      assert.equal(coldDetail.turns?.at(-1)?.status, 'completed');

      assert.ok(liveRows.size > 0);
      const history = liveHistory(coldDetail);
      for (const row of liveRows.values()) {
        assert.equal(history.supersedes(row), true, `row ${row.id} must be superseded by turn-5`);
      }
      const projected = projectLiveTranscript(coldDetail, [...liveRows.values()]);
      assert.equal(
        projected.pendingOutputs,
        undefined,
        `empty ${emptyReasonKind} turn-4 must leave 0 pendingOutputs (0 flow-sync-toggle)`,
      );
    } finally {
      stopObserve();
      await adapter.close?.();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('P1-02: unpersisted failed or cancelled pre-write attempt neither overcounts turn-5 nor pollutes subsequent persisted turn-4 status', async () => {
  for (const mode of ['failed', 'cancelled'] as const) {
    const root = await mkdtemp(join(tmpdir(), `pier-dsh-p102-${mode}-`));
    const workDir = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    await mkdir(workDir, { recursive: true });
    await mkdir(dshHome, { recursive: true });

    const sessionId = `dsh-unpersisted-${mode}`;
    const t0 = Date.UTC(2026, 11, 29, 11, 0, 0);
    const events = buildThreePersistedTurns(t0);
    await writeZstdSession(dshHome, sessionId, workDir, events, t0);

    const adapter = createDshAdapter({
      executable: process.execPath,
      args: [mockScript],
      profile: dshHome,
    });
    const liveRows = new Map<string, LiveMessage>();
    const stopObserve = await adapter.observe!((change) => collectLiveRow(liveRows, change));

    try {
      // 1. Trigger a pre-write failed or cancelled attempt (DSH does NOT write turn/start { turn: 4 }).
      const attemptPrompt =
        mode === 'failed' ? 'Will fail [FAIL_PRE_WRITE]' : 'Will cancel [CANCEL_PRE_WRITE]';
      const failedReceipt = await adapter.send(sessionId, attemptPrompt, [], undefined, {
        requestId: `req-attempt-${mode}`,
      });
      assert.equal(failedReceipt.turnId, 'turn-4');

      if (mode === 'cancelled') {
        await adapter.interrupt!(sessionId, failedReceipt.turnId!);
      }

      const afterAttempt = await waitFor(
        () => adapter.read(sessionId),
        (d) => d.session.activity?.state === (mode === 'failed' ? 'failed' : 'interrupted'),
      );
      assert.equal(
        afterAttempt.session.activity?.state,
        mode === 'failed' ? 'failed' : 'interrupted',
      );

      // 2. Immediately send follow-up prompt: must reuse persisted next slot turn-4 (NOT turn-5!).
      const followUp = await adapter.send(sessionId, 'Real turn 4 follow-up', [], undefined, {
        requestId: `req-followup-${mode}`,
      });
      assert.equal(
        followUp.turnId,
        'turn-4',
        `follow-up after unpersisted ${mode} attempt must allocate turn-4`,
      );

      await waitFor(
        () => adapter.read(sessionId),
        (d) =>
          d.session.activity?.state === 'idle' &&
          d.messages.some(
            (m) => m.role === 'assistant' && m.text.includes('Real turn 4 follow-up'),
          ),
      );

      // 3. Persist DSH's real turn-4 to session.v4.jsonl.zstd.
      const t4 = Date.now();
      events.push({ seq: events.length, type: 'turn/start', time: t4 - 200, data: { turn: 4 } });
      events.push({
        seq: events.length,
        type: 'user/message',
        time: t4 - 180,
        surfaceOp: 'append',
        data: {
          id: 'u-4-real',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Real turn 4 follow-up' }],
        },
      });
      events.push({
        seq: events.length,
        type: 'assistant/message',
        time: t4 - 50,
        surfaceOp: 'append',
        data: {
          turn: 4,
          step: 1,
          message: {
            id: 'a-4-real',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'Real persisted turn 4 reply' }],
          },
          stream: [],
        },
      });
      events.push({
        seq: events.length,
        type: 'turn/end',
        time: t4,
        data: { turn: 4, reason: { kind: 'completed' } },
      });
      await writeZstdSession(dshHome, sessionId, workDir, events, t0);

      // Verify clean convergence: status === completed/idle, 0 lastFailure, 0 pendingOutputs.
      const coldDetail = await adapter.read(sessionId);
      assert.equal(coldDetail.session.activity?.state, 'idle');
      assert.equal(coldDetail.lastFailure, undefined);
      assert.equal(coldDetail.turns?.length, 4);
      assert.equal(coldDetail.turns?.[3]?.id, 'turn-4');
      assert.equal(coldDetail.turns?.[3]?.status, 'completed');

      const history = liveHistory(coldDetail);
      for (const row of liveRows.values()) {
        assert.equal(history.supersedes(row), true, `row ${row.id} must be superseded`);
      }
      const projected = projectLiveTranscript(coldDetail, [...liveRows.values()]);
      assert.equal(
        projected.pendingOutputs,
        undefined,
        `unpersisted ${mode} attempt must not leave pendingOutputs or flow-sync-toggle`,
      );
      assert.equal(
        projected.messages.some((m) => m.text === attemptPrompt),
        false,
        `superseded unpersisted ${mode} attempt must not pollute converged transcript`,
      );
    } finally {
      stopObserve();
      await adapter.close?.();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('P1-03: native messageId pass-through deduplicates flushed pre-tool assistant text cleanly (before, after with 0 duplicates)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-p103-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  const liveRows = new Map<string, LiveMessage>();
  const stopObserve = await adapter.observe!((change) => collectLiveRow(liveRows, change));

  try {
    const receipt = await adapter.create!(workDir, 'Run [TOOL_BEFORE_AFTER]', [], undefined, {
      requestId: 'req-p103',
    });
    assert.equal(receipt.turnId, 'turn-1');

    // Wait until mock pauses on tool permission approval (after streaming 'before' with messageId='msg-before-1').
    const approvals = await waitFor(
      () => adapter.inspectApprovals!(receipt.nativeId),
      (list) => list.length === 1,
    );
    assert.ok(liveRows.has('turn-1:msg-before-1'), 'liveText must preserve native msg-before-1 ID');

    // Simulate DSH flushing the first assistant message ('before', id='msg-before-1') and tool/call
    // to session.v4.jsonl.zstd while turn-1 is STILL running.
    const t0 = Date.now() - 2_000;
    const midEvents: Record<string, unknown>[] = [
      { seq: 0, type: 'turn/start', time: t0, data: { turn: 1 } },
      {
        seq: 1,
        type: 'user/message',
        time: t0 + 10,
        surfaceOp: 'append',
        data: {
          id: 'u-p103',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Run [TOOL_BEFORE_AFTER]' }],
        },
      },
      {
        seq: 2,
        type: 'assistant/message',
        time: t0 + 50,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'msg-before-1',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [
              { type: 'reasoning', text: 'Planning tool step.' },
              { type: 'text', text: 'before' },
              { type: 'tool-call', callId: 'call-before-after-1', name: 'bash' },
            ],
          },
          stream: [],
        },
      },
      {
        seq: 3,
        type: 'tool/call',
        time: t0 + 60,
        surfaceOp: 'append',
        data: {
          turn: 1,
          callId: 'call-before-after-1',
          name: 'bash',
          arguments: JSON.stringify({ command: 'echo mid-tool' }),
        },
      },
    ];
    await writeZstdSession(dshHome, receipt.nativeId, workDir, midEvents, t0);

    // Mid-tool check: 'before' is already persisted -> liveRow('msg-before-1') MUST be superseded (0 duplicates!).
    const midToolDetail = await adapter.read(receipt.nativeId);
    const midToolProjected = projectLiveTranscript(midToolDetail, [...liveRows.values()]);
    const midToolTexts = midToolProjected.messages
      .filter((m) => m.role === 'assistant' && m.presentation?.kind !== 'reasoning')
      .map((m) => m.text);
    assert.deepEqual(midToolTexts, ['before']);
    assert.equal(midToolProjected.pendingOutputs, undefined);

    // Approve tool so mock completes tool and streams 'after' (messageId='msg-after-1') while turn is still running.
    await adapter.decideApproval!(receipt.nativeId, approvals[0]!.key, 'accept');
    await waitFor(
      () => liveRows.has('turn-1:msg-after-1'),
      (hit) => hit,
    );

    const streamingAfterDetail = await adapter.read(receipt.nativeId);
    const streamingAfterProjected = projectLiveTranscript(streamingAfterDetail, [
      ...liveRows.values(),
    ]);
    const streamingAfterTexts = streamingAfterProjected.messages
      .filter((m) => m.role === 'assistant' && m.presentation?.kind !== 'reasoning')
      .map((m) => m.text);
    assert.deepEqual(
      streamingAfterTexts,
      ['before', 'after'],
      'Core projectLiveTranscript must produce exact ["before", "after"], never ["before", "before", "after"]',
    );
    assert.equal(streamingAfterProjected.pendingOutputs, undefined);

    // Wait for turn completion and verify final cold convergence.
    await waitFor(
      () => adapter.read(receipt.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    midEvents.push(
      {
        seq: 4,
        type: 'tool/result',
        time: Date.now() - 80,
        surfaceOp: 'append',
        data: {
          turn: 1,
          message: {
            toolCallId: 'call-before-after-1',
            isError: false,
            content: [{ type: 'text', text: 'mid-tool-ok' }],
          },
        },
      },
      {
        seq: 5,
        type: 'assistant/message',
        time: Date.now() - 40,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 2,
          message: {
            id: 'msg-after-1',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'after' }],
          },
          stream: [],
        },
      },
      {
        seq: 6,
        type: 'turn/end',
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    );
    await writeZstdSession(dshHome, receipt.nativeId, workDir, midEvents, t0);

    const finalDetail = await adapter.read(receipt.nativeId);
    const finalProjected = projectLiveTranscript(finalDetail, [...liveRows.values()]);
    const finalTexts = finalProjected.messages
      .filter((m) => m.role === 'assistant' && m.presentation?.kind !== 'reasoning')
      .map((m) => m.text);
    assert.deepEqual(finalTexts, ['before', 'after']);
    assert.equal(finalProjected.pendingOutputs, undefined);
  } finally {
    stopObserve();
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('P2-01: system-reminder filter drops pure blocks but preserves real text sandwiched between two tags', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-p201-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  const sessionId = 'dsh-reminder-boundary';
  const t0 = Date.UTC(2026, 11, 29, 12, 0, 0);
  await writeZstdSession(
    dshHome,
    sessionId,
    workDir,
    [
      { seq: 0, type: 'turn/start', time: t0, data: { turn: 1 } },
      {
        seq: 1,
        type: 'user/message',
        time: t0 + 10,
        surfaceOp: 'append',
        data: {
          id: 'u-1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Check reminders' }],
        },
      },
      {
        seq: 2,
        type: 'user/message',
        time: t0 + 20,
        surfaceOp: 'append',
        data: {
          id: 'ctx-pure-multi',
          role: 'user',
          source: { kind: 'context' },
          content: [
            {
              type: 'text',
              text: '<system-reminder>auto 1</system-reminder>\n\n<system-reminder>auto 2</system-reminder>',
            },
          ],
        },
      },
      {
        seq: 3,
        type: 'user/message',
        time: t0 + 30,
        surfaceOp: 'append',
        data: {
          id: 'ctx-sandwich',
          role: 'user',
          source: { kind: 'context' },
          content: [
            {
              type: 'text',
              text: '<system-reminder>auto</system-reminder>\nKEEP ME\n<system-reminder>auto</system-reminder>',
            },
          ],
        },
      },
      {
        seq: 4,
        type: 'turn/end',
        time: t0 + 40,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ],
    t0,
  );

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    const detail = await adapter.read(sessionId);
    assert.equal(
      detail.messages.some((m) => m.sourceMessageId === 'ctx-pure-multi'),
      false,
      'pure multi-block <system-reminder> context must be filtered',
    );
    const preserved = detail.messages.find((m) => m.sourceMessageId === 'ctx-sandwich');
    assert.ok(preserved, 'context message containing KEEP ME between tags must be preserved');
    assert.ok(preserved.text.includes('KEEP ME'));
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

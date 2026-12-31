import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeChange, NativeTransition } from '@ai-pier/core';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { WATERMARK_STREAM_MAX_LINE_BYTES } from '../src/app-turn-watermark-stream.ts';
import { buildSnapshotFromRows, type RawTranscriptRow } from '../src/transcript.ts';
import {
  appendRowsToIncrementalProjection,
  createIncrementalProjection,
  materializeIncrementalSnapshot,
} from '../src/transcript-incremental.ts';
import { readAgyProseTranscript } from '../src/transcript-prose-reader.ts';
import { readTranscriptSnapshot } from '../src/transcript-reader.ts';
import {
  AGY_TAIL_MIN_FILE_BYTES,
  readTranscriptTailWindow,
} from '../src/transcript-tail-reader.ts';
import { TURN_INDEX_MAX_LINE_BYTES } from '../src/transcript-turn-index.ts';
import { seedAppDb } from './app-fixture.ts';

function mixed14StepCorpus(): RawTranscriptRow[] {
  const t = (sec: number) => `2026-12-30T10:00:${String(sec).padStart(2, '0')}.000Z`;
  return [
    {
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: t(1),
      content: '<USER_REQUEST>\nStart monitoring job\n</USER_REQUEST>',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(2),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo step1' } }],
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t(3),
      content: 'step1',
    },
    // Mid-turn SYSTEM_MESSAGE #1 (must NOT split turn-1)
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t(4),
      content: 'mid-turn background ping 1',
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(5),
      content: 'Initial response complete.',
    },
    // After-final SYSTEM_MESSAGE #1 -> opens turn-6
    {
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t(6),
      content: 'scheduled wakeup 1',
    },
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(7),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo wake1' } }],
    },
    {
      step_index: 8,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t(8),
      content: 'wake1',
    },
    // Mid-turn SYSTEM_MESSAGE #2 (must NOT split turn-6)
    {
      step_index: 9,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t(9),
      content: 'mid-turn background ping 2',
    },
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(10),
      content: 'Wakeup 1 report.',
    },
    // After-final SYSTEM_MESSAGE #2 -> opens turn-11
    {
      step_index: 11,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t(11),
      content: 'scheduled wakeup 2',
    },
    {
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(12),
      content: 'Wakeup 2 report.',
    },
    // After-final SYSTEM_MESSAGE #3 -> opens turn-13
    {
      step_index: 13,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t(13),
      content: 'scheduled wakeup 3',
    },
    {
      step_index: 14,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t(14),
      content: 'Wakeup 3 report.',
    },
  ];
}

function summarizeRanges(snapshot: ReturnType<typeof buildSnapshotFromRows>) {
  return snapshot.ranges.map((r) => ({
    id: r.id,
    start: r.start,
    end: r.end,
    status: r.status,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    revision: r.revision,
    previousRevision: r.previousRevision,
  }));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  return predicate();
}

test('E2E-05: 5 transcript reading paths produce identical turns, revisions, pagination, and prose on 14-step mixed corpus', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-e2e05-parity-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const rows = mixed14StepCorpus();
  const jsonl = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  await writeFile(filePath, jsonl, 'utf8');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: root,
      title: 'Parity Corpus',
      updatedAt: '2026-12-30T10:00:14.000Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  // 1. Full buildSnapshotFromRows
  const full = buildSnapshotFromRows(nativeId, rows, 'rev', Buffer.byteLength(jsonl));
  assert.deepEqual(
    full.ranges.map((r) => r.id),
    ['turn-1', 'turn-6', 'turn-11', 'turn-13'],
  );
  // Mid-turn SYSTEM_MESSAGE rows (4 and 9) must never emit systemWakeup notices.
  assert.deepEqual(
    full.messages.filter((m) => m.nativeType === 'systemWakeup').map((m) => m.id),
    ['turn-6/step-6', 'turn-11/step-11', 'turn-13/step-13'],
  );

  // 2a. Incremental row-by-row append
  const rowByRow = createIncrementalProjection(nativeId, 'none');
  for (const row of rows) {
    appendRowsToIncrementalProjection(rowByRow, [row], []);
  }
  const incRowByRow = materializeIncrementalSnapshot(rowByRow, 'rev', Buffer.byteLength(jsonl), []);
  assert.deepEqual(incRowByRow.messages, full.messages);
  assert.deepEqual(summarizeRanges(incRowByRow), summarizeRanges(full));

  // 2b. Incremental all two-way splits (explicitly covers final -> SYSTEM_MESSAGE -> tool_calls -> GENERIC splits)
  for (let split = 1; split < rows.length; split++) {
    const state = createIncrementalProjection(nativeId, 'none');
    appendRowsToIncrementalProjection(state, rows.slice(0, split), []);
    appendRowsToIncrementalProjection(state, rows.slice(split), []);
    const snap = materializeIncrementalSnapshot(state, 'rev', Buffer.byteLength(jsonl), []);
    assert.deepEqual(snap.messages, full.messages, `messages mismatch at split=${split}`);
    assert.deepEqual(
      summarizeRanges(snap),
      summarizeRanges(full),
      `ranges mismatch at split=${split}`,
    );
  }

  // 3. Tail window reader (full file + padded >80 KiB truncated recentTurns=2)
  const tailFull = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 4,
    minFileBytes: 0,
  });
  assert.ok(tailFull);
  assert.deepEqual(tailFull.snapshot.messages, full.messages);
  assert.deepEqual(summarizeRanges(tailFull.snapshot), summarizeRanges(full));

  const paddedId = randomUUID();
  const paddedLogs = join(profile, 'brain', paddedId, '.system_generated', 'logs');
  await mkdir(paddedLogs, { recursive: true });
  const paddedRows = rows.map((row, idx) =>
    idx === 2 ? { ...row, content: 'step1\n' + 'p'.repeat(80_000) } : row,
  );
  const paddedJsonl = paddedRows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  await writeFile(join(paddedLogs, 'transcript_full.jsonl'), paddedJsonl, 'utf8');
  const paddedFull = buildSnapshotFromRows(
    paddedId,
    paddedRows,
    'rev',
    Buffer.byteLength(paddedJsonl),
  );
  const tailTwo = await readTranscriptTailWindow(profile, paddedId, {
    recentTurns: 2,
    minFileBytes: 0,
  });
  assert.ok(tailTwo);
  assert.equal(tailTwo.hasEarlier, true);
  assert.deepEqual(
    tailTwo.snapshot.ranges.map((r) => r.id),
    ['turn-11', 'turn-13'],
  );
  assert.deepEqual(
    tailTwo.snapshot.messages.map((m) => m.id),
    paddedFull.messages
      .filter((m) => m.turnId === 'turn-11' || m.turnId === 'turn-13')
      .map((m) => m.id),
  );

  // 4. Adapter read({recentTurns:1}) + readHistory({before, turns:1}) stitching
  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const stitchedTurnIds: string[] = [];
  const latest = await adapter.read(nativeId, { recentTurns: 1 });
  assert.deepEqual(
    (latest.turns ?? []).map((turn) => turn.id),
    ['turn-13'],
  );
  stitchedTurnIds.unshift(...(latest.turns ?? []).map((turn) => turn.id));
  let before = latest.history?.before;
  while (before) {
    const page = await adapter.readHistory!(nativeId, { before, turns: 1 });
    stitchedTurnIds.unshift(...(page.turns ?? []).map((turn) => turn.id));
    before = page.history?.before;
  }
  assert.deepEqual(stitchedTurnIds, ['turn-1', 'turn-6', 'turn-11', 'turn-13']);

  // 5. Cold vs Hot prose reader parity (systemWakeup increments turnOrder, updates turnId, emits no notice)
  const coldProse = await readAgyProseTranscript(profile, nativeId, { recentTurns: 2 });
  assert.ok(coldProse);
  assert.deepEqual(
    coldProse.messages.map((m) => [m.turnId, m.role, m.text]),
    [
      ['turn-1', 'user', 'Start monitoring job'],
      ['turn-11', 'assistant', 'Wakeup 2 report.'],
      ['turn-13', 'assistant', 'Wakeup 3 report.'],
    ],
  );
  // Warm snapshot cache, then read prose again on hot path.
  await readTranscriptSnapshot(profile, nativeId);
  const hotProse = await readAgyProseTranscript(profile, nativeId, { recentTurns: 2 });
  assert.deepEqual(hotProse, coldProse);
});

test('R2: final reply and SYSTEM_MESSAGE straddling the 64 KiB reverse-window edge stay consistent cold and warm', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-r2-64k-edge-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const rows: RawTranscriptRow[] = [
    {
      step_index: 1,
      type: 'USER_INPUT',
      created_at: '2026-12-30T10:00:01Z',
      content: 'Early prompt',
    },
    // >300 KiB early history so 256 KiB expansion still remains truncated (hasEarlier=true).
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T10:00:02Z',
      content: 'A'.repeat(300_000),
    },
    {
      step_index: 3,
      type: 'USER_INPUT',
      created_at: '2026-12-30T10:00:03Z',
      content: 'Boundary prompt',
    },
    // Step 4 (final) sits just before the 64 KiB boundary while step 5+6 (~60 KiB) sit inside the 64 KiB window.
    // The 64 KiB window sees step 5 without step 4, so it cannot prove step 5 and expands to 256 KiB.
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T10:00:04Z',
      content: 'B'.repeat(8_000),
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-30T10:00:05Z',
      content: 'wakeup across 64k',
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T10:00:06Z',
      content: 'C'.repeat(60_000),
    },
  ];
  await writeFile(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const full = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(full);
  const coldTail = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 1,
    minFileBytes: 0,
  });
  assert.ok(coldTail);
  assert.equal(coldTail.hasEarlier, true);
  assert.deepEqual(
    coldTail.snapshot.ranges.map((r) => r.id),
    ['turn-5'],
  );
  assert.equal(coldTail.snapshot.messages[0]?.nativeType, 'systemWakeup');
  assert.equal(coldTail.snapshot.ranges[0]?.revision, full.ranges.at(-1)?.revision);

  // Append another wakeup + final reply on the warm tail cache.
  await appendFile(
    filePath,
    [
      JSON.stringify({
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-30T10:00:07Z',
        content: 'second wakeup',
      }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T10:00:08Z',
        content: 'Second report.',
      }),
    ].join('\n') + '\n',
  );
  const warmTail = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 1,
    minFileBytes: 0,
  });
  const fullAfter = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(warmTail && fullAfter);
  assert.deepEqual(
    warmTail.snapshot.ranges.map((r) => r.id),
    ['turn-5', 'turn-7'],
  );
  assert.equal(warmTail.snapshot.ranges.at(-1)?.revision, fullAfter.ranges.at(-1)?.revision);
});

test('R3: >2 MiB transcript triggers real hasEarlier tail pagination and preserves submittedRequests sourceMessageId via applyOverlay', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-r3-2mb-tail-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const lines: string[] = [];
  let step = 1;
  // Build >2.2 MiB of history so default AGY_TAIL_MIN_FILE_BYTES (2 MiB) engages.
  for (let i = 0; i < 45; i++) {
    lines.push(
      JSON.stringify({
        step_index: step++,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T09:00:00.000Z',
        content: `<USER_REQUEST>\nUser turn ${i}\n</USER_REQUEST>`,
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T09:00:01.000Z',
        content: `Reply ${i}: ${'x'.repeat(50_000)}`,
      }),
    );
  }
  await writeFile(filePath, lines.join('\n') + '\n', 'utf8');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: root,
      title: 'Large Tail Chat',
      updatedAt: '2026-12-30T09:10:00.000Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  const userStep = step++;
  const finalStep = step++;
  const wakeupStep = step++;
  const wakeupReplyStep = step++;
  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: true };
    },
    async send(input) {
      await appendFile(
        filePath,
        [
          JSON.stringify({
            step_index: userStep,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-30T09:11:00.000Z',
            content: `<USER_REQUEST>\n${input.text}\n</USER_REQUEST>`,
          }),
          JSON.stringify({
            step_index: finalStep,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-30T09:11:01.000Z',
            content: 'Acked request.',
          }),
        ].join('\n') + '\n',
      );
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
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  await adapter.send!(nativeId, 'Tracked prompt', undefined, undefined, {
    requestId: 'req-keep-source-id',
  });
  // Match pending turn into submittedRequests via full read.
  const matched = await adapter.read(nativeId);
  const matchedUser = matched.messages.find(
    (m) => m.turnId === `turn-${userStep}` && m.role === 'user',
  );
  assert.equal(matchedUser?.sourceMessageId, 'req-keep-source-id');

  // Append a system wakeup turn after the matched user turn.
  await appendFile(
    filePath,
    [
      JSON.stringify({
        step_index: wakeupStep,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-30T09:12:00.000Z',
        content: 'background wakeup',
      }),
      JSON.stringify({
        step_index: wakeupReplyStep,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T09:12:01.000Z',
        content: 'Background summary.',
      }),
    ].join('\n') + '\n',
  );

  // Fast tail read (recentTurns: 2) on >2 MiB file MUST use tail cursor AND preserve sourceMessageId!
  const fastTail = await adapter.read(nativeId, { recentTurns: 2 });
  const tailBefore = fastTail.history?.before;
  assert.ok(tailBefore, `expected tail cursor, got ${tailBefore}`);
  assert.ok(tailBefore.includes('.tail:'), `expected tail cursor, got ${tailBefore}`);
  assert.deepEqual(
    (fastTail.turns ?? []).map((turn) => turn.id),
    [`turn-${userStep}`, `turn-${wakeupStep}`],
  );
  const tailUser = fastTail.messages.find(
    (m) => m.turnId === `turn-${userStep}` && m.role === 'user',
  );
  assert.equal(tailUser?.sourceMessageId, 'req-keep-source-id');

  // Upward pagination from tail cursor resolves seamlessly into full history without gaps or duplicates.
  const prevPage = await adapter.readHistory!(nativeId, {
    before: tailBefore,
    turns: 2,
  });
  assert.equal((prevPage.turns ?? []).length, 2);
  assert.equal((prevPage.turns ?? []).at(-1)?.id, `turn-${userStep - 2}`);
});

test('R4: single user turn followed by 40 consecutive system-wakeup turns (>32 reanchor and >4 recentTurns) emits monotonic transitions with zero drops or replays', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-r4-40-wakeups-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // Seed a single >2.1 MiB initial user turn made of multi-step intra-turn rows
  // (each ~760 KiB, strictly within the 2 MiB single-line OOM cap) so cold-start
  // streaming watermark, tail window (>2 MiB), and reanchor (>32 turns) are exercised.
  const initialLines: string[] = [
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-30T08:00:00.000Z',
      content: '<USER_REQUEST>\nLong monitor\n</USER_REQUEST>',
    }),
  ];
  for (let i = 0; i < 3; i++) {
    const callStep = 2 + i * 2;
    initialLines.push(
      JSON.stringify({
        step_index: callStep,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T08:00:00.500Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: `echo chunk-${i}` } }],
      }),
      JSON.stringify({
        step_index: callStep + 1,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T08:00:00.750Z',
        content: `chunk-${i}: ` + 'z'.repeat(760_000),
      }),
    );
  }
  initialLines.push(
    JSON.stringify({
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T08:00:01.000Z',
      content: 'Baseline ready.',
    }),
  );
  const initialPayload = initialLines.join('\n') + '\n';
  assert.ok(
    Buffer.byteLength(initialPayload, 'utf8') > AGY_TAIL_MIN_FILE_BYTES,
    'initial single turn must exceed 2 MiB tail threshold',
  );
  for (const line of initialLines) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    assert.ok(
      lineBytes <= WATERMARK_STREAM_MAX_LINE_BYTES && lineBytes <= TURN_INDEX_MAX_LINE_BYTES,
      `each line must remain within the 2 MiB streaming line budget, got ${lineBytes}`,
    );
  }
  await writeFile(filePath, initialPayload, 'utf8');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: root,
      title: '40 Wakeups',
      updatedAt: '2026-12-30T08:00:01.000Z',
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

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change: NativeChange) => {
    if (change.nativeId === nativeId && change.transition) {
      transitions.push(change.transition);
    }
  });
  t.after(() => stop());

  // Append 40 consecutive system-wakeup turns in two bursts (6 turns > recentTurns:4, then 34 turns > 32 reanchor).
  const appendWakeupBatch = async (startStep: number, count: number) => {
    const batch: string[] = [];
    for (let i = 0; i < count; i++) {
      const s = startStep + i * 2;
      batch.push(
        JSON.stringify({
          step_index: s,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-30T08:01:00.000Z',
          content: `wakeup ${s}`,
        }),
      );
      batch.push(
        JSON.stringify({
          step_index: s + 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-30T08:01:01.000Z',
          content: `report ${s}`,
        }),
      );
    }
    await appendFile(filePath, batch.join('\n') + '\n');
  };

  await appendWakeupBatch(10, 6);
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(await waitFor(() => transitions.length >= 12), true);

  await appendWakeupBatch(22, 34);
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(await waitFor(() => transitions.length >= 80), true);

  // Verify exact 40 monotonic S->C pairs with zero drops and zero replays of turn-1.
  const expected: Array<[string, string]> = [];
  for (let i = 0; i < 40; i++) {
    const turnId = `turn-${10 + i * 2}`;
    expected.push(['turn.started', turnId], ['turn.completed', turnId]);
  }
  assert.deepEqual(
    transitions.map((tr) => [tr.type, tr.turnId]),
    expected,
  );
});

test('R4b: >2 MiB single-line transcript triggers controlled cold-start budget deferral without replay, then tracks subsequent wakeups monotonically', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-r4b-oversized-line-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const filePath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oversizedContent =
    'Oversized baseline: ' + 'z'.repeat(WATERMARK_STREAM_MAX_LINE_BYTES + 64 * 1024);
  const initialLines = [
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-30T08:00:00.000Z',
      content: '<USER_REQUEST>\nOversized single-line monitor\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T08:00:01.000Z',
      content: oversizedContent,
    }),
  ];
  assert.ok(Buffer.byteLength(initialLines[1], 'utf8') > WATERMARK_STREAM_MAX_LINE_BYTES);
  await writeFile(filePath, initialLines.join('\n') + '\n', 'utf8');
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: root,
      title: 'Oversized Single Line',
      updatedAt: '2026-12-30T08:00:01.000Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
    },
  ]);

  const diagEvents: Array<{ stage?: string; code?: string }> = [];
  const onDiag = (message: unknown) => {
    if (message && typeof message === 'object') {
      diagEvents.push(message as { stage?: string; code?: string });
    }
  };
  subscribe('ai-pier.agy-app.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy-app.observation', onDiag));

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const transitions: NativeTransition[] = [];
  const stop = await adapter.observe!((change: NativeChange) => {
    if (change.nativeId === nativeId && change.transition) {
      transitions.push(change.transition);
    }
  });
  t.after(() => stop());

  // Cold-start scan must enforce the 2 MiB line OOM guard with structured diagnostic deferral.
  assert.ok(
    diagEvents.some(
      (event) => event.stage === 'turn-lifecycle-baseline-budget' && event.code === 'line_limit',
    ),
    `expected turn-lifecycle-baseline-budget/line_limit diagnostic, got: ${JSON.stringify(diagEvents)}`,
  );

  // First observation absorbs historical turn-1 conservatively with 0 replays.
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(
    transitions.length,
    0,
    'deferred cold-start baseline must absorb turn-1 with 0 replay',
  );

  // Subsequent system-wakeup turns emit exact monotonic S->C transitions with 0 drops or replays.
  const wakeups: string[] = [];
  for (let i = 0; i < 3; i++) {
    const step = 10 + i * 2;
    wakeups.push(
      JSON.stringify({
        step_index: step,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-30T08:01:00.000Z',
        content: `wakeup ${step}`,
      }),
      JSON.stringify({
        step_index: step + 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-30T08:01:01.000Z',
        content: `report ${step}`,
      }),
    );
  }
  await appendFile(filePath, wakeups.join('\n') + '\n');
  await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(await waitFor(() => transitions.length >= 6), true);
  assert.deepEqual(
    transitions.map((tr) => [tr.type, tr.turnId]),
    [
      ['turn.started', 'turn-10'],
      ['turn.completed', 'turn-10'],
      ['turn.started', 'turn-12'],
      ['turn.completed', 'turn-12'],
      ['turn.started', 'turn-14'],
      ['turn.completed', 'turn-14'],
    ],
  );

  // Full on-demand detail read still renders the >2 MiB historical turn and follow-up wakeups intact.
  const detail = await adapter.read(nativeId);
  assert.deepEqual(
    (detail.turns ?? []).map((turn) => turn.id),
    ['turn-1', 'turn-10', 'turn-12', 'turn-14'],
  );
  const bigReply = detail.messages.find(
    (msg) => msg.turnId === 'turn-1' && msg.role === 'assistant',
  );
  assert.equal(bigReply?.text.length, oversizedContent.length);
});

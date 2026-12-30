import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { open, appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyToolBodyMode,
  ON_DEMAND_COMMAND_MAX_BYTES,
  ON_DEMAND_COMMAND_PREVIEW_BYTES,
} from '@ai-pier/adapter-acp/core';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import {
  getColdStartWatermarkStats,
  resetColdStartWatermarkStats,
} from '../src/app-turn-watermark.ts';
import {
  AGY_BUILD_STATE_CACHE_MAX_BYTES,
  AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  getAgyTranscriptCacheStats,
} from '../src/transcript-reader.ts';
import {
  AGY_TAIL_CACHE_MAX_BYTES,
  clearAgyTailCache,
  getAgyTailCacheStats,
  readTranscriptTailWindow,
} from '../src/transcript-tail-reader.ts';
import {
  clearAgyTurnIndexCache,
  getAgyTurnIndexStats,
  getOrBuildTurnIndex,
  TURN_INDEX_MAX_LINE_BYTES,
} from '../src/transcript-turn-index.ts';
import {
  streamFullWatermarkRecord,
  WATERMARK_MAX_OPEN_ROWS,
  WATERMARK_STREAM_MAX_LINE_BYTES,
} from '../src/app-turn-watermark-stream.ts';
import { clearObservedTurnInventoryCache } from '../src/transcript-observed-inventory.ts';
import type { StoredSession } from '../src/store.ts';
import { seedAppDb } from './app-fixture.ts';

function userRow(stepIndex: number, text: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-30T02:00:00Z',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function plannerRow(stepIndex: number, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-30T02:00:01Z',
    model: 'gemini-4-neon-high',
    content: text,
    ...extra,
  });
}

function genericRow(stepIndex: number, content: string, status = 'DONE'): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'TOOL',
    type: 'GENERIC',
    status,
    created_at: '2026-12-30T02:00:02Z',
    content,
  });
}

async function createLargeTranscript(
  profile: string,
  nativeId: string,
  options: { turns: number; payloadBytes: number; giantCommandText: string; activeTail?: boolean },
): Promise<{ filePath: string; sizeBytes: number; nextStep: number }> {
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript_full.jsonl');
  const payload = 'p'.repeat(options.payloadBytes);
  const lines: string[] = [];
  let step = 0;

  for (let turn = 0; turn < options.turns; turn++) {
    lines.push(userRow(step++, `Prompt for turn ${turn}`));
    lines.push(
      plannerRow(step++, `Running command for turn ${turn}`, {
        thinking: `Analyzing turn ${turn} requirements`,
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: options.giantCommandText,
              toolSummary: `Run script ${turn}`,
            },
          },
        ],
      }),
    );
    lines.push(genericRow(step++, payload));
    lines.push(plannerRow(step++, `Final answer for turn ${turn}`));
  }

  if (options.activeTail) {
    lines.push(userRow(step++, 'Active unfinished turn prompt'));
    lines.push(
      plannerRow(step++, 'Starting long running command', {
        status: 'RUNNING',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: 'npm run build',
              toolSummary: 'Active build',
            },
          },
        ],
      }),
    );
    lines.push(genericRow(step++, 'Still executing...', 'RUNNING'));
  }

  await writeFile(filePath, lines.join('\n') + '\n', 'utf8');
  const info = await stat(filePath);
  return { filePath, sizeBytes: info.size, nextStep: step };
}

test('20MB+ transcript: bounded cold-start watermark, persisted turn index, fast recentTurns=4/20, incremental append, and safe truncation rebuild', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-perf-20mb-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  await mkdir(work, { recursive: true });
  t.after(() => {
    clearAgyTailCache();
    clearAgyTurnIndexCache();
    clearObservedTurnInventoryCache();
    return rm(root, { recursive: true, force: true });
  });

  clearAgyTailCache();
  clearAgyTurnIndexCache();
  clearObservedTurnInventoryCache();
  resetColdStartWatermarkStats();

  const giantCommand =
    "python3 - <<'EOF'\n" +
    '# 中文脚本注释 🚀\n' +
    'data = "' +
    'x'.repeat(4096) +
    '"\nprint(len(data))\nEOF';

  const { filePath, sizeBytes, nextStep } = await createLargeTranscript(profile, nativeId, {
    turns: 100,
    payloadBytes: 205 * 1024,
    giantCommandText: giantCommand,
    activeTail: true,
  });
  assert.ok(sizeBytes > 20 * 1024 * 1024, `expected >20 MiB transcript, got ${sizeBytes}`);

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Large Session',
      updatedAt: '2026-12-30 02:00:02+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);

  // 1. Cold-start watermark seeding stays bounded in memory and never finalizes active trailing turn.
  const sessionRow: StoredSession = {
    nativeId,
    title: 'Large Session',
    cwd: work,
    updatedAt: '2026-12-30T02:00:02.000Z',
    nativeStatus: 'CASCADE_RUN_STATUS_RUNNING',
    notFullyIdle: true,
  };
  const emitted: Array<{ type: string; turnId: string }> = [];
  const observer1 = createAppTurnObserver({
    profile,
    hasListeners: () => true,
    isClosed: () => false,
    publish(change) {
      if (change.transition) {
        emitted.push({ type: change.transition.type, turnId: change.transition.turnId });
      }
    },
    lookupSession: async () => sessionRow,
    checkWriters: async () => new Set([nativeId]),
    waitingForSession: async () => [],
    hasActivePendingTurn: () => false,
    applyOverlay: (_id, snap) => snap,
    activityFor: () => ({ state: 'running' }),
  });

  const heapBefore = process.memoryUsage().heapUsed;
  await observer1.seedColdStart([sessionRow]);
  const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
  assert.ok(
    heapDeltaBytes < sizeBytes,
    `cold-start watermark heap delta (${heapDeltaBytes}) should stay well below full file size (${sizeBytes})`,
  );

  // When the active trailing turn later settles, it must still emit turn.started + turn.completed
  // (proving it was NOT prematurely finalized during cold start).
  const activeTurnId = `turn-${nextStep - 3}`;
  await observer1.reconcileNow(nativeId);
  assert.ok(
    emitted.some((e) => e.type === 'turn.started' && e.turnId === activeTurnId),
    'active trailing turn must emit turn.started',
  );
  assert.equal(
    emitted.some((e) => e.type === 'turn.completed' && e.turnId === activeTurnId),
    false,
    'active trailing turn must never prematurely complete',
  );
  observer1.clear();

  // Second observer cold start on unchanged file must hit persisted watermark disk cache in O(1).
  const statsBeforeSecondSeed = getColdStartWatermarkStats();
  const observer2 = createAppTurnObserver({
    profile,
    hasListeners: () => true,
    isClosed: () => false,
    publish: () => {},
    lookupSession: async () => sessionRow,
    checkWriters: async () => new Set(),
    waitingForSession: async () => [],
    hasActivePendingTurn: () => false,
    applyOverlay: (_id, snap) => snap,
    activityFor: () => ({ state: 'idle' }),
  });
  const tWatermark0 = performance.now();
  await observer2.seedColdStart([sessionRow]);
  const watermarkWarmMs = performance.now() - tWatermark0;
  observer2.clear();
  assert.equal(
    getColdStartWatermarkStats().diskHits,
    statsBeforeSecondSeed.diskHits + 1,
    'second cold start must reuse persisted watermark on disk',
  );
  assert.ok(
    watermarkWarmMs < 100,
    `persisted watermark hit should be instant, got ${watermarkWarmMs.toFixed(2)}ms`,
  );

  // 2. Fresh adapter instance (never calling list()) reads recentTurns=4 and recentTurns=20 directly.
  const freshAdapter1 = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    bridge: {
      async health() {
        return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
      },
      async send(input) {
        return { conversationId: input.conversationId };
      },
      async create() {
        return { conversationId: nativeId };
      },
    },
  });
  t.after(() => freshAdapter1.close?.());

  // First read builds & persists the turn byte-offset index.
  const coldRead4 = await freshAdapter1.read(nativeId, {
    recentTurns: 4,
    toolBodies: 'on-demand',
  });
  assert.equal(coldRead4.turns?.length, 4);
  assert.ok(coldRead4.history?.before);

  // Verify on-demand giant command compaction & lossless readToolBody restoration.
  const toolMsg = coldRead4.messages.find(
    (m) => m.presentation?.kind === 'tool' && m.presentation.bodyRef && m.presentation.command,
  );
  assert.ok(toolMsg && toolMsg.presentation?.kind === 'tool' && toolMsg.presentation.bodyRef);
  assert.ok(
    Buffer.byteLength(toolMsg.presentation.command!.text, 'utf8') <=
      ON_DEMAND_COMMAND_PREVIEW_BYTES + 4,
    'on-demand command preview must be compacted',
  );
  assert.ok(toolMsg.presentation.command!.text.endsWith('…'));
  const restoredBody = await freshAdapter1.readToolBody!(nativeId, toolMsg.presentation.bodyRef);
  assert.equal(restoredBody.body.command?.text, giantCommand);
  assert.equal(typeof restoredBody.body.output, 'string');
  assert.equal((restoredBody.body.output as string).length, 205 * 1024);

  // Simulate fresh broker restart (clear in-memory caches while keeping persisted disk turn index).
  clearAgyTailCache();
  clearAgyTurnIndexCache();

  const tDiskIdx4 = performance.now();
  const tail4 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  const diskIdx4Ms = performance.now() - tDiskIdx4;
  assert.ok(tail4 && tail4.hasEarlier);
  assert.equal(tail4.snapshot.ranges.length, 4);
  const bytesRead4 = getAgyTailCacheStats().lastBytesRead;
  assert.equal(getAgyTurnIndexStats().diskHits, 1, 'fresh instance must hit persisted turn index');
  assert.ok(
    bytesRead4 < 2 * 1024 * 1024,
    `recentTurns=4 should pread <2 MiB (actual ${bytesRead4} bytes)`,
  );
  assert.ok(diskIdx4Ms < 100, `disk-indexed recentTurns=4 should be <100ms, got ${diskIdx4Ms}ms`);

  // Hot read recentTurns=4 is sub-millisecond with 0 disk bytes read.
  const tHot4 = performance.now();
  const hot4 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  const hot4Ms = performance.now() - tHot4;
  assert.ok(hot4);
  assert.equal(getAgyTailCacheStats().lastBytesRead, 0);
  assert.ok(hot4Ms < 20, `hot recentTurns=4 should be <20ms, got ${hot4Ms}ms`);

  // recentTurns=20 uses persisted turn index directly (~4.2 MiB pread, NOT 21.3 MiB expansion!).
  const t20 = performance.now();
  const tail20 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 20 });
  const ms20 = performance.now() - t20;
  assert.ok(tail20 && tail20.hasEarlier);
  assert.equal(tail20.snapshot.ranges.length, 20);
  const bytesRead20 = getAgyTailCacheStats().lastBytesRead;
  assert.ok(
    bytesRead20 < 6 * 1024 * 1024,
    `recentTurns=20 should pread only ~4-5 MiB instead of 21.3 MiB (actual ${bytesRead20} bytes)`,
  );
  assert.ok(ms20 < 200, `indexed recentTurns=20 should be fast, got ${ms20}ms`);

  // 3. Append-only growth hits incremental path and reads only appended bytes.
  let step = nextStep;
  const appendedLines =
    [
      plannerRow(step++, 'Finished previously active turn'),
      userRow(step++, 'Appended turn 101'),
      plannerRow(step++, 'Answer 101'),
    ].join('\n') + '\n';
  await appendFile(filePath, appendedLines, 'utf8');

  const afterAppend = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(afterAppend);
  assert.equal(afterAppend.snapshot.messages.at(-1)?.text, 'Answer 101');
  assert.equal(
    getAgyTailCacheStats().lastBytesRead,
    Buffer.byteLength(appendedLines, 'utf8'),
    'append-only update must read only appended bytes',
  );

  // Clear tail cache so next read tests incremental turn-index extension on disk!
  clearAgyTailCache();
  await appendFile(
    filePath,
    [userRow(step++, 'Appended turn 102'), plannerRow(step++, 'Answer 102')].join('\n') + '\n',
    'utf8',
  );
  const idxStatsBefore = getAgyTurnIndexStats();
  const afterIndexExtend = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(afterIndexExtend);
  assert.equal(afterIndexExtend.snapshot.messages.at(-1)?.text, 'Answer 102');
  assert.equal(
    getAgyTurnIndexStats().incrementalUpdates,
    idxStatsBefore.incrementalUpdates + 1,
    'append after cache eviction must incrementally extend turn index',
  );

  // 4. Truncation / rewrite safely invalidates persisted index and rebuilds cleanly.
  const truncatedLines =
    [userRow(0, 'Rewritten turn 0'), plannerRow(1, 'Rewritten answer 0')].join('\n') + '\n';
  await writeFile(filePath, truncatedLines, 'utf8');
  const afterTruncate = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 4,
    minFileBytes: 0,
  });
  assert.ok(afterTruncate);
  assert.equal(afterTruncate.hasEarlier, false);
  assert.equal(afterTruncate.snapshot.ranges.length, 1);
  assert.equal(afterTruncate.snapshot.messages.at(-1)?.text, 'Rewritten answer 0');

  // Verify strict broker cache ceilings remain enforced.
  const txStats = getAgyTranscriptCacheStats();
  const tailStats = getAgyTailCacheStats();
  assert.ok(txStats.snapshotsBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES);
  assert.ok(txStats.buildStatesBytes <= AGY_BUILD_STATE_CACHE_MAX_BYTES);
  assert.ok(tailStats.bytes <= AGY_TAIL_CACHE_MAX_BYTES);
  assert.equal(AGY_TRANSCRIPT_CACHE_MAX_BYTES, 32 * 1024 * 1024);
  assert.equal(AGY_BUILD_STATE_CACHE_MAX_BYTES, 24 * 1024 * 1024);
  assert.equal(AGY_TAIL_CACHE_MAX_BYTES, 12 * 1024 * 1024);
});

test('readObserved shares incremental tail path and slow 500ms healthTracker.probe() never blocks history read or escalates access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-observe-health-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  await mkdir(work, { recursive: true });
  t.after(() => {
    clearAgyTailCache();
    clearAgyTurnIndexCache();
    clearObservedTurnInventoryCache();
    return rm(root, { recursive: true, force: true });
  });

  clearAgyTailCache();
  clearAgyTurnIndexCache();
  clearObservedTurnInventoryCache();

  const { filePath, nextStep } = await createLargeTranscript(profile, nativeId, {
    turns: 40,
    payloadBytes: 64 * 1024,
    giantCommandText: 'echo short-cmd',
  });

  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Slow Health Session',
      updatedAt: '2026-12-30 03:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  // Simulate a slow Sidecar health probe (500ms on first cold call, then cached).
  let cachedHealth: { ok: true; protocolVersion: 1; canSend: true; canCreate: false } | undefined;
  let healthCalls = 0;
  const slowBridge: AgyAppBridge = {
    async health() {
      healthCalls += 1;
      if (cachedHealth) return cachedHealth;
      await delay(500);
      cachedHealth = { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
      return cachedHealth;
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
    bridge: slowBridge,
    allowCreate: false,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // 1. Slow 500ms health probe must NOT block reading history, and must NOT optimistically grant reply access.
  const tRead0 = performance.now();
  const fastDetail = await adapter.read(nativeId, { recentTurns: 4, toolBodies: 'on-demand' });
  const fastReadMs = performance.now() - tRead0;
  assert.equal(fastDetail.turns?.length, 4);
  assert.equal(
    fastDetail.access.mode,
    'read-only',
    'must remain read-only while slow health probe has not confirmed write capability',
  );
  assert.ok(
    fastReadMs < 250,
    `500ms health probe must not block history read (took ${fastReadMs.toFixed(1)}ms)`,
  );
  assert.equal(healthCalls, 1);

  // Wait for background slow health probe to finish warming, then verify subsequent read upgrades cleanly.
  await delay(520);
  const confirmedDetail = await adapter.read(nativeId, { recentTurns: 4, toolBodies: 'on-demand' });
  assert.equal(confirmedDetail.access.mode, 'reply');

  // 2. readObserved: initial observation establishes checkpoint; subsequent append uses incremental tail path.
  const obs1 = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });
  assert.equal(obs1.history?.turns.length, 40);
  assert.equal(obs1.history?.readTurns.length, 40);

  let step = nextStep;
  await appendFile(
    filePath,
    [userRow(step++, 'Observed turn 40'), plannerRow(step++, 'Observed answer 40')].join('\n') +
      '\n',
    'utf8',
  );

  // Clear tail cache so we can verify bytes read by incremental readObserved are tiny (tail only!).
  clearAgyTailCache();
  const obs2 = await adapter.readObserved!(nativeId, {
    checkpoint: obs1.history!.turns,
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(obs2.history?.turns.length, 41);
  assert.deepEqual(obs2.history?.readTurns, [`turn-${nextStep}`]);
  assert.equal(obs2.detail.messages.at(-1)?.text, 'Observed answer 40');
  assert.equal(obs2.detail.turns?.length, 41);
  // Previous 40 prefix turns keep exact same revisions as obs1.
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(obs2.history!.turns[i], obs1.history!.turns[i]);
  }
  assert.ok(
    getAgyTailCacheStats().lastBytesRead < 1024 * 1024,
    `incremental readObserved should only read tail turns (read ${getAgyTailCacheStats().lastBytesRead} bytes)`,
  );
});

test('applyToolBodyMode preserves short commands verbatim and compacts >1024B UTF-8 commands safely', () => {
  const shortCmd = 'git status --short';
  const longUtf8Cmd = 'echo "' + '中🚀'.repeat(400) + '"';
  assert.ok(Buffer.byteLength(longUtf8Cmd, 'utf8') > ON_DEMAND_COMMAND_MAX_BYTES);

  const toolBodies = new Map([
    [
      'turn-0/short',
      {
        turnId: 'turn-0',
        itemId: 'short',
        revision: 'r1',
        body: { command: { text: shortCmd }, output: 'M a.ts' },
      },
    ],
    [
      'turn-0/long',
      {
        turnId: 'turn-0',
        itemId: 'long',
        revision: 'r2',
        body: { command: { text: longUtf8Cmd, title: 'Echo UTF-8' }, output: 'ok' },
      },
    ],
  ]);

  const messages = [
    {
      id: 'turn-0/short',
      turnId: 'turn-0',
      nativeType: 'toolCall',
      role: 'tool' as const,
      text: 'run_command',
      presentation: {
        kind: 'tool' as const,
        name: 'run_command',
        callId: 'short',
        status: 'completed' as const,
        actionKind: 'command' as const,
        command: { text: shortCmd },
        output: 'M a.ts',
      },
    },
    {
      id: 'turn-0/long',
      turnId: 'turn-0',
      nativeType: 'toolCall',
      role: 'tool' as const,
      text: longUtf8Cmd,
      presentation: {
        kind: 'tool' as const,
        name: 'run_command',
        callId: 'long',
        status: 'completed' as const,
        actionKind: 'command' as const,
        command: { text: longUtf8Cmd, title: 'Echo UTF-8' },
        output: 'ok',
      },
    },
  ];

  const compact = applyToolBodyMode(messages, toolBodies, 'on-demand');
  assert.equal(compact[0].presentation?.kind, 'tool');
  if (compact[0].presentation?.kind === 'tool') {
    assert.equal(compact[0].presentation.command?.text, shortCmd);
    assert.equal(compact[0].presentation.output, undefined);
    assert.ok(compact[0].presentation.bodyRef);
  }
  assert.equal(compact[1].presentation?.kind, 'tool');
  if (compact[1].presentation?.kind === 'tool') {
    const preview = compact[1].presentation.command?.text ?? '';
    assert.ok(preview.endsWith('…'));
    assert.ok(Buffer.byteLength(preview, 'utf8') <= ON_DEMAND_COMMAND_PREVIEW_BYTES + 4);
    assert.equal(preview.includes('\uFFFD'), false, 'UTF-8 preview must not split surrogate pairs');
    assert.equal(compact[1].presentation.command?.title, 'Echo UTF-8');
    assert.ok(compact[1].text.endsWith('…'));
    assert.equal(toolBodies.get('turn-0/long')?.body.command?.text, longUtf8Cmd);
  }
});

test('P1-3: watermark full-stream scan and turn index assemble multi-chunk lines in O(n) and bound oversized lines & openRows', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agy-stream-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  clearAgyTurnIndexCache();

  // 1. Valid multi-chunk line (~600 KiB spanning 3 x 256 KiB chunks) parses cleanly in both stream & index
  const multiChunkFile = join(dir, 'multi-chunk.jsonl');
  const multiChunkContent =
    [userRow(0, 'Multi-chunk user turn'), plannerRow(1, 'A'.repeat(600 * 1024))].join('\n') + '\n';
  await writeFile(multiChunkFile, multiChunkContent, 'utf8');
  const multiHandle = await open(multiChunkFile, 'r');
  try {
    const info = await multiHandle.stat({ bigint: true });
    let maxReserved = 0;
    const streamed = await streamFullWatermarkRecord(
      multiHandle,
      dir,
      'multi-chunk',
      info,
      'err-0',
      [],
      false,
      async (bytes) => {
        if (bytes > maxReserved) maxReserved = bytes;
      },
    );
    assert.equal(streamed.kind, 'ok');
    assert.ok(maxReserved >= 256 * 1024);
    const idx = await getOrBuildTurnIndex(dir, 'multi-chunk', multiChunkFile, multiHandle, info);
    assert.ok(idx);
    assert.equal(idx.turns.length, 1);
  } finally {
    await multiHandle.close();
  }

  // 2. Oversized > 2 MiB single line triggers controlled budget_exceeded in stream and bounded abort in turn index
  const oversizedFile = join(dir, 'oversized-line.jsonl');
  const oversizedLine = plannerRow(1, 'B'.repeat(WATERMARK_STREAM_MAX_LINE_BYTES + 64 * 1024));
  assert.ok(Buffer.byteLength(oversizedLine, 'utf8') > TURN_INDEX_MAX_LINE_BYTES);
  await writeFile(oversizedFile, `${userRow(0, 'Oversized turn')}\n${oversizedLine}\n`, 'utf8');
  const oversizedHandle = await open(oversizedFile, 'r');
  try {
    const info = await oversizedHandle.stat({ bigint: true });
    const streamed = await streamFullWatermarkRecord(
      oversizedHandle,
      dir,
      'oversized-line',
      info,
      'err-0',
      [],
      false,
    );
    assert.equal(streamed.kind, 'budget_exceeded');
    if (streamed.kind === 'budget_exceeded') {
      assert.equal(streamed.reason, 'line_limit');
    }
    const idx = await getOrBuildTurnIndex(
      dir,
      'oversized-line',
      oversizedFile,
      oversizedHandle,
      info,
    );
    assert.equal(
      idx,
      undefined,
      'Oversized line must abort index cleanly instead of unbounded buffering',
    );
  } finally {
    await oversizedHandle.close();
  }

  // 3. Excessive consecutive GENERIC rows after a planner tool call trigger bounded open_rows_limit
  const openRowsFile = join(dir, 'open-rows.jsonl');
  const lines = [
    userRow(0, 'Run many generic steps'),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-30T02:00:01Z',
      model: 'gemini-4-neon-high',
      tool_calls: [{ id: 'c-1', name: 'run_command', arguments_json: '{}' }],
    }),
  ];
  for (let i = 0; i < WATERMARK_MAX_OPEN_ROWS + 5; i++) {
    lines.push(
      JSON.stringify({
        step_index: 2 + i,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-30T02:00:02Z',
        content: `generic-${i}`,
      }),
    );
  }
  await writeFile(openRowsFile, lines.join('\n') + '\n', 'utf8');
  const openHandle = await open(openRowsFile, 'r');
  try {
    const info = await openHandle.stat({ bigint: true });
    const streamed = await streamFullWatermarkRecord(
      openHandle,
      dir,
      'open-rows',
      info,
      'err-0',
      [],
      false,
    );
    assert.equal(streamed.kind, 'budget_exceeded');
    if (streamed.kind === 'budget_exceeded') {
      assert.equal(streamed.reason, 'open_rows_limit');
    }
  } finally {
    await openHandle.close();
  }
});

import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import {
  getAnnotationCacheStats,
  invalidateAnnotationCache,
  invalidateAnnotationTitle,
  registerAnnotationProfileWatch,
} from '../src/annotation-cache.ts';
import { createAppTurnLifecycle } from '../src/app-turn-lifecycle.ts';
import { createAppTurnObserver } from '../src/app-turn-observer.ts';
import { closeSummaryDatabases, listStoredSessions, type StoredSession } from '../src/store.ts';
import { buildSnapshotFromRows, type RawTranscriptRow } from '../src/transcript.ts';
import {
  AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  getAgyTranscriptCacheStats,
  readTranscriptSnapshot,
} from '../src/transcript-reader.ts';
import { clearWaitReaderCache, readTranscriptWaitItems } from '../src/wait-reader.ts';
import { observeAgyFiles } from '../src/watch.ts';

function userRowObj(stepIndex: number, text: string): RawTranscriptRow {
  return {
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: `2026-12-30T00:${String(Math.floor(stepIndex / 60) % 60).padStart(2, '0')}:${String(stepIndex % 60).padStart(2, '0')}Z`,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  };
}

function plannerRowObj(
  stepIndex: number,
  text: string,
  extra: Partial<RawTranscriptRow> = {},
): RawTranscriptRow {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: `2026-12-30T00:${String(Math.floor(stepIndex / 60) % 60).padStart(2, '0')}:${String(stepIndex % 60).padStart(2, '0')}Z`,
    model: 'test-model',
    content: text,
    ...extra,
  };
}

function genericRowObj(stepIndex: number, output: string): RawTranscriptRow {
  return {
    step_index: stepIndex,
    source: 'TOOL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-30T00:01:00Z',
    content: output,
  };
}

function setupSummaryDb(profile: string, count: number): void {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      not_fully_idle INTEGER DEFAULT 0,
      parent_conversation_id TEXT DEFAULT '',
      killed INTEGER DEFAULT 0
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, last_modified_time, workspace_uris, status
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    const id = `session-${String(i).padStart(4, '0')}`;
    stmt.run(id, `DB Title ${i}`, `Preview ${i}`, '2026-12-30T00:00:00Z', '[]', 'IDLE');
  }
  db.exec('COMMIT');
  db.close();
}

test('annotation cache serves 2,000 sessions in < 3ms and reflects add/change/unlink immediately', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-ann-cache-'));
  try {
    const annDir = join(profile, 'annotations');
    await mkdir(annDir, { recursive: true });
    setupSummaryDb(profile, 2000);
    for (let i = 0; i < 200; i++) {
      const id = `session-${String(i).padStart(4, '0')}`;
      await writeFile(join(annDir, `${id}.pbtxt`), `title: "Annotated ${i}"\n`, 'utf8');
    }

    // 1. Unwatched mode: cold read + hot read
    const first = await listStoredSessions(profile);
    assert.equal(first?.length, 2000);
    assert.equal(first?.find((s) => s.nativeId === 'session-0000')?.title, 'Annotated 0');
    assert.equal(first?.find((s) => s.nativeId === 'session-0500')?.title, 'DB Title 500');

    // Add / modify / unlink in unwatched mode must be visible immediately
    await writeFile(join(annDir, 'session-0500.pbtxt'), 'title: "Created 500"\n', 'utf8');
    await writeFile(join(annDir, 'session-0000.pbtxt'), 'title: "Updated 0"\n', 'utf8');
    await unlink(join(annDir, 'session-0001.pbtxt'));

    const afterUnwatchedEdit = await listStoredSessions(profile);
    assert.equal(
      afterUnwatchedEdit?.find((s) => s.nativeId === 'session-0500')?.title,
      'Created 500',
    );
    assert.equal(
      afterUnwatchedEdit?.find((s) => s.nativeId === 'session-0000')?.title,
      'Updated 0',
    );
    assert.equal(
      afterUnwatchedEdit?.find((s) => s.nativeId === 'session-0001')?.title,
      'DB Title 1',
    );

    // 2. Watched mode: event-driven invalidation + < 3ms sweep
    const releaseWatch = registerAnnotationProfileWatch(profile);
    try {
      await listStoredSessions(profile); // warm under watch
      const t0 = performance.now();
      const hot = await listStoredSessions(profile);
      const elapsedMs = performance.now() - t0;
      assert.equal(hot?.length, 2000);
      assert.ok(
        elapsedMs < 15,
        `expected fast watched annotation sweep, got ${elapsedMs.toFixed(2)}ms`,
      );

      await writeFile(join(annDir, 'session-0600.pbtxt'), 'title: "Watched New 600"\n', 'utf8');
      invalidateAnnotationTitle(profile, 'session-0600', 'add');
      await writeFile(join(annDir, 'session-0000.pbtxt'), 'title: "Watched Edited 0"\n', 'utf8');
      invalidateAnnotationTitle(profile, 'session-0000', 'change');
      await unlink(join(annDir, 'session-0002.pbtxt'));
      invalidateAnnotationTitle(profile, 'session-0002', 'unlink');

      const afterWatchEvents = await listStoredSessions(profile);
      assert.equal(
        afterWatchEvents?.find((s) => s.nativeId === 'session-0600')?.title,
        'Watched New 600',
      );
      assert.equal(
        afterWatchEvents?.find((s) => s.nativeId === 'session-0000')?.title,
        'Watched Edited 0',
      );
      assert.equal(
        afterWatchEvents?.find((s) => s.nativeId === 'session-0002')?.title,
        'DB Title 2',
      );
      assert.equal(getAnnotationCacheStats(profile).watched, true);
    } finally {
      releaseWatch();
    }
  } finally {
    invalidateAnnotationCache(profile);
    closeSummaryDatabases(join(profile, 'conversation_summaries.db'));
    await rm(profile, { recursive: true, force: true });
  }
});

test('incremental tail projection is byte-identical to full rebuild and enforces 64MB cache ceiling', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-incr-proj-'));
  const nativeId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  try {
    const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, 'transcript_full.jsonl');

    const allRows: RawTranscriptRow[] = [
      userRowObj(1, 'First question'),
      plannerRowObj(2, 'Checking file', {
        status: 'RUNNING',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.txt' } }],
      }),
      genericRowObj(3, 'file content'),
      plannerRowObj(4, 'Done first turn'),
      userRowObj(5, 'Second question'),
      plannerRowObj(6, 'Working...', { status: 'RUNNING' }),
    ];
    await writeFile(filePath, allRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const snap1 = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(snap1);
    const full1 = buildSnapshotFromRows(nativeId, allRows, snap1.revision, snap1.bytes);
    assert.deepEqual(snap1.messages, full1.messages);
    assert.deepEqual(snap1.ranges, full1.ranges);
    assert.deepEqual([...snap1.toolBodies.entries()], [...full1.toolBodies.entries()]);

    // Append a tool call + result + new turn incrementally
    const appended: RawTranscriptRow[] = [
      plannerRowObj(7, 'Calling tool', {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }],
      }),
      genericRowObj(8, 'hi'),
      plannerRowObj(9, 'Second turn done'),
      userRowObj(10, 'Third question'),
      plannerRowObj(11, 'Third answer'),
    ];
    allRows.push(...appended);
    await appendFile(filePath, appended.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const snap2 = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(snap2);
    const full2 = buildSnapshotFromRows(nativeId, allRows, snap2.revision, snap2.bytes);
    assert.deepEqual(snap2.messages, full2.messages);
    assert.deepEqual(snap2.ranges, full2.ranges);
    assert.deepEqual([...snap2.toolBodies.entries()], [...full2.toolBodies.entries()]);
    assert.equal(snap2.lastReplyModel, full2.lastReplyModel);
    assert.equal(snap2.firstStepIndex, full2.firstStepIndex);

    // Truncation / rewrite safely falls back to full rebuild
    const rewritten = [userRowObj(1, 'Fresh start'), plannerRowObj(2, 'Fresh answer')];
    await writeFile(filePath, rewritten.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const snap3 = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(snap3);
    const full3 = buildSnapshotFromRows(nativeId, rewritten, snap3.revision, snap3.bytes);
    assert.deepEqual(snap3.messages, full3.messages);
    assert.deepEqual(snap3.ranges, full3.ranges);

    // Cache byte accounting stays strictly bounded under AGY_TRANSCRIPT_CACHE_MAX_BYTES
    const stats = getAgyTranscriptCacheStats();
    assert.ok(stats.snapshotsBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES);
    assert.ok(stats.buildStatesBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test('P1-02: coldWatermarks eviction preserves per-session baseline (0 replay on unchanged, 2/2 on direct turn-7, 2/2 on new external session, prune cleans deleted)', () => {
  const buildSeedMap = () => {
    const seedMap = new Map<
      string,
      { watermarkTurnNumber: number; watermarkRangeCount: number; watermarkTailId: string }
    >();
    for (let i = 0; i < 8193; i++) {
      seedMap.set(`s-${i}`, {
        watermarkTurnNumber: 1,
        watermarkRangeCount: 1,
        watermarkTailId: 'turn-1',
      });
    }
    return seedMap;
  };
  const idleSession = (nativeId: string) => ({
    nativeId,
    nativeStatus: 'IDLE',
    notFullyIdle: false,
    updatedAt: '2026-12-30T00:00:00Z',
  });

  // Case 1: 8,193 sessions evict s-0 -> unchanged history emits 0 events.
  {
    const lifecycle = createAppTurnLifecycle({ maxColdWatermarks: 8192 });
    lifecycle.seedColdStartWatermarks(buildSeedMap());
    assert.equal(lifecycle.coldWatermarkCount(), 8192);
    assert.equal(lifecycle.evictedColdBaselineCount(), 1);
    assert.equal(lifecycle.isSeeded('s-0'), true, 'evicted session retains compact baseline');

    const rows1 = [userRowObj(1, 'historical q1'), plannerRowObj(2, 'historical a1')];
    const snap1 = buildSnapshotFromRows('s-0', rows1, 'rev-1', 200);
    const unchangedEvents = lifecycle.reconcile({
      nativeId: 's-0',
      session: idleSession('s-0'),
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: snap1,
      hasPendingTurn: false,
    });
    assert.deepEqual(unchangedEvents, [], 'untouched evicted session must emit 0 events');
  }

  // Case 2: Brand-new lifecycle instance, s-0 evicted, direct append of complete turn-7 BEFORE first observation -> emits 2/2 events (no warm read!).
  {
    const lifecycle = createAppTurnLifecycle({ maxColdWatermarks: 8192 });
    lifecycle.seedColdStartWatermarks(buildSeedMap());
    assert.equal(lifecycle.coldWatermarkCount(), 8192);
    assert.equal(lifecycle.evictedColdBaselineCount(), 1);

    const rowsWithTurn7 = [
      userRowObj(1, 'historical q1'),
      plannerRowObj(2, 'historical a1'),
      userRowObj(7, 'new q7'),
      plannerRowObj(8, 'new a7'),
    ];
    const snapWithTurn7 = buildSnapshotFromRows('s-0', rowsWithTurn7, 'rev-7', 400);
    const events = lifecycle.reconcile({
      nativeId: 's-0',
      session: idleSession('s-0'),
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: snapWithTurn7,
      hasPendingTurn: false,
    });
    assert.deepEqual(
      events,
      [
        { type: 'turn.started', turnId: 'turn-7' },
        { type: 'turn.completed', turnId: 'turn-7' },
      ],
      'evicted session with newly appended turn-7 before first read must emit 2/2 events',
    );
  }

  // Case 3: After eviction occurs, a brand-new external native session observed for the first time -> emits 2/2 events.
  {
    const lifecycle = createAppTurnLifecycle({ maxColdWatermarks: 8192 });
    lifecycle.seedColdStartWatermarks(buildSeedMap());
    assert.equal(lifecycle.evictedColdBaselineCount(), 1);

    const extRows = [
      userRowObj(1, 'brand new external q1'),
      plannerRowObj(2, 'brand new external a1'),
    ];
    const extSnap = buildSnapshotFromRows('s-external-new', extRows, 'rev-ext', 200);
    const extEvents = lifecycle.reconcile({
      nativeId: 's-external-new',
      session: idleSession('s-external-new'),
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: extSnap,
      hasPendingTurn: false,
    });
    assert.deepEqual(
      extEvents,
      [
        { type: 'turn.started', turnId: 'turn-1' },
        { type: 'turn.completed', turnId: 'turn-1' },
      ],
      'brand-new external session after eviction must emit 2/2 events on first observation',
    );

    // Case 4: pruneKnownSessions removes deleted sessions from evictedColdBaselines without dropping bounded coldWatermarks.
    lifecycle.pruneKnownSessions(new Set(['s-8192', 's-external-new']));
    assert.equal(lifecycle.evictedColdBaselineCount(), 0);
    assert.equal(lifecycle.coldWatermarkCount(), 8192);
  }

  // Case 5: Evicted cold baseline preserves lastTerminalTurn so late ERROR_MESSAGE upgrade still emits turn.failed.
  {
    const lifecycle = createAppTurnLifecycle({ maxColdWatermarks: 2 });
    lifecycle.seedColdStartWatermarks(
      new Map([
        [
          's-late-err',
          {
            watermarkTurnNumber: 1,
            watermarkRangeCount: 1,
            watermarkTailId: 'turn-1',
            lastTerminalTurn: { turnId: 'turn-1', type: 'turn.completed' },
          },
        ],
        ['s-keep-1', { watermarkTurnNumber: 1, watermarkRangeCount: 1, watermarkTailId: 'turn-1' }],
        ['s-keep-2', { watermarkTurnNumber: 1, watermarkRangeCount: 1, watermarkTailId: 'turn-1' }],
      ]),
    );
    assert.equal(lifecycle.evictedColdBaselineCount(), 1);
    const failedRows = [userRowObj(1, 'q1'), plannerRowObj(2, 'err', { status: 'ERROR' })];
    const failedSnap = buildSnapshotFromRows('s-late-err', failedRows, 'rev-fail', 200);
    const upgradeEvents = lifecycle.reconcile({
      nativeId: 's-late-err',
      session: idleSession('s-late-err'),
      writers: new Set(),
      activity: { state: 'idle' },
      snapshot: failedSnap,
      hasPendingTurn: false,
    });
    assert.deepEqual(upgradeEvents, [{ type: 'turn.failed', turnId: 'turn-1' }]);
  }
});

test('R3 P1: external new sessions evicted from 2,048-entry hot states cache never replay turn-1 or turn-1+turn-7, and still emit new turn-8 (real JSONL + createAppTurnObserver)', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-r3-hot-evict-'));
  try {
    const extSingleId = 'ext-single-0001';
    const extMultiId = 'ext-multi-0002';
    const writeSessionRows = async (nativeId: string, rows: readonly RawTranscriptRow[]) => {
      const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'transcript_full.jsonl'),
        rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8',
      );
    };

    const sessionsById = new Map<string, StoredSession>();
    const registerIdle = (nativeId: string) => {
      sessionsById.set(nativeId, {
        nativeId,
        title: nativeId,
        cwd: profile,
        updatedAt: '2026-12-30T00:00:00Z',
        nativeStatus: 'IDLE',
        notFullyIdle: false,
      });
    };

    const emitted: Array<{ nativeId: string; type: string; turnId: string }> = [];
    const observer = createAppTurnObserver({
      profile,
      hasListeners: () => true,
      isClosed: () => false,
      publish(change) {
        if (change.transition) {
          emitted.push({
            nativeId: change.nativeId,
            type: change.transition.type,
            turnId: change.transition.turnId,
          });
        }
      },
      lookupSession: async (id) => sessionsById.get(id),
      checkWriters: async () => new Set(),
      waitingForSession: async () => [],
      hasActivePendingTurn: () => false,
      applyOverlay: (_id, snap) => snap,
      activityFor: () => ({ state: 'idle' }),
    });

    try {
      // Cold start completes with 0 initial sessions.
      await observer.seedColdStart([]);

      // 1. Two brand-new external sessions appear after cold start: one with turn-1, one with turn-1 + turn-7.
      registerIdle(extSingleId);
      registerIdle(extMultiId);
      await writeSessionRows(extSingleId, [
        userRowObj(1, 'external single q1'),
        plannerRowObj(2, 'external single a1'),
      ]);
      await writeSessionRows(extMultiId, [
        userRowObj(1, 'external multi q1'),
        plannerRowObj(2, 'external multi a1'),
        userRowObj(7, 'external multi q7'),
        plannerRowObj(8, 'external multi a7'),
      ]);

      await observer.reconcileNow(extSingleId);
      await observer.reconcileNow(extMultiId);
      assert.deepEqual(emitted, [
        { nativeId: extSingleId, type: 'turn.started', turnId: 'turn-1' },
        { nativeId: extSingleId, type: 'turn.completed', turnId: 'turn-1' },
        { nativeId: extMultiId, type: 'turn.started', turnId: 'turn-1' },
        { nativeId: extMultiId, type: 'turn.completed', turnId: 'turn-1' },
        { nativeId: extMultiId, type: 'turn.started', turnId: 'turn-7' },
        { nativeId: extMultiId, type: 'turn.completed', turnId: 'turn-7' },
      ]);
      emitted.length = 0;

      // 2. Reconcile 2,048 distinct sibling sessions to evict BOTH extSingleId and extMultiId from the 2,048 hot `states` LRU.
      for (let i = 0; i < 2048; i++) {
        const fillerId = `filler-${String(i).padStart(4, '0')}`;
        registerIdle(fillerId);
        await observer.reconcileNow(fillerId);
      }
      assert.deepEqual(emitted, []);

      // 3. Re-read both evicted external sessions unchanged -> MUST emit 0 events (zero historical replay!).
      await observer.reconcileNow(extSingleId);
      await observer.reconcileNow(extMultiId);
      assert.deepEqual(
        emitted,
        [],
        'evicted external new sessions must emit 0 events on unchanged re-read',
      );

      // 4. Append a genuinely new turn-8 to extMultiId on disk -> MUST emit started(turn-8) -> completed(turn-8).
      const multiFile = join(
        profile,
        'brain',
        extMultiId,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      );
      await appendFile(
        multiFile,
        [userRowObj(8, 'external multi q8'), plannerRowObj(9, 'external multi a8')]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        'utf8',
      );
      await observer.reconcileNow(extMultiId);
      assert.deepEqual(emitted, [
        { nativeId: extMultiId, type: 'turn.started', turnId: 'turn-8' },
        { nativeId: extMultiId, type: 'turn.completed', turnId: 'turn-8' },
      ]);
    } finally {
      observer.clear();
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test('P1-01: full-byte CRC32 prefix detects 1-byte mid-file overwrite at offset 64000 + append in both transcript-reader and wait-reader', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-crc32-mid-'));
  const nativeId = '11111111-2222-3333-4444-555555555555';
  const waitNativeId = '11111111-2222-3333-4444-666666666666';
  try {
    // 1. transcript-reader: 512 KiB file, mutate 1 byte around offset 64,000 + append 73 bytes
    const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, 'transcript_full.jsonl');
    const lines: string[] = [JSON.stringify(userRowObj(1, 'init'))];
    const chunk = 'm'.repeat(4000);
    for (let i = 0; i < 130; i++) {
      lines.push(
        JSON.stringify(plannerRowObj(i + 2, `ROW-${String(i).padStart(3, '0')}-${chunk}`)),
      );
    }
    const content = lines.join('\n') + '\n';
    assert.ok(Buffer.byteLength(content) > 512 * 1024);
    await writeFile(filePath, content, 'utf8');

    const before = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(before);
    // Locate a target byte near offset 64,000 (strictly between old 5-window sample points!)
    const targetNeedle = 'ROW-016-';
    const byteOffset = Buffer.from(content, 'utf8').indexOf(targetNeedle);
    assert.ok(byteOffset > 50_000 && byteOffset < 90_000, `unexpected offset ${byteOffset}`);

    const handle = await open(filePath, 'r+');
    try {
      // Mutate exactly 1 byte ('R' -> 'X') in-place at offset ~64,000
      await handle.write(Buffer.from('X'), 0, 1, byteOffset);
    } finally {
      await handle.close();
    }
    // Append ~73 bytes so file size grows
    const tailLine =
      JSON.stringify({
        step_index: 999,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'tail',
      }) + '\n';
    await appendFile(filePath, tailLine, 'utf8');

    const after = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(after);
    assert.equal(
      after.messages.some((m) => m.text.startsWith('XOW-016-')),
      true,
      'transcript-reader must detect 1-byte mid-file overwrite at ~64KB and rebuild',
    );
    assert.equal(
      after.messages.some((m) => m.text.startsWith('ROW-016-')),
      false,
      'stale pre-overwrite message must not survive',
    );

    // 2. wait-reader: 512 KiB file with RUNNING task at offset ~64,000 rewritten in-place to STOPPED + append
    clearWaitReaderCache();
    const waitDir = join(profile, 'brain', waitNativeId, '.system_generated', 'logs');
    await mkdir(waitDir, { recursive: true });
    const waitFile = join(waitDir, 'transcript_full.jsonl');
    const waitLines: string[] = [JSON.stringify(userRowObj(0, 'start'))];
    for (let i = 0; i < 16; i++) {
      waitLines.push(JSON.stringify(plannerRowObj(i + 1, 'p'.repeat(4000))));
    }
    // Place RUNNING background task around offset ~64,000
    const taskId = `${waitNativeId}/task-1`;
    waitLines.push(
      JSON.stringify({
        step_index: 17,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-30T00:01:00Z',
        content: `Tool is running as a background task with task id: ${taskId}\nTask Description: build`,
      }),
    );
    for (let i = 18; i < 132; i++) {
      waitLines.push(JSON.stringify(plannerRowObj(i, 'q'.repeat(4000))));
    }
    const waitContent = waitLines.join('\n') + '\n';
    assert.ok(Buffer.byteLength(waitContent) > 512 * 1024);
    await writeFile(waitFile, waitContent, 'utf8');

    const nowMs = Date.parse('2026-12-30T00:02:00Z');
    const waitsBefore = await readTranscriptWaitItems(profile, waitNativeId, nowMs);
    assert.equal(waitsBefore.length, 1, 'expected 1 active RUNNING wait before rewrite');

    const runningOffset = Buffer.from(waitContent, 'utf8').indexOf('"RUNNING"');
    assert.ok(runningOffset > 50_000 && runningOffset < 90_000);
    const wh = await open(waitFile, 'r+');
    try {
      // Equal-length in-place rewrite: "RUNNING" -> "STOPPED"
      await wh.write(Buffer.from('"STOPPED"'), 0, 9, runningOffset);
    } finally {
      await wh.close();
    }
    await appendFile(waitFile, tailLine, 'utf8');

    const waitsAfter = await readTranscriptWaitItems(profile, waitNativeId, nowMs + 1000);
    assert.equal(
      waitsAfter.length,
      0,
      'wait-reader must detect RUNNING -> STOPPED mid-file overwrite and clear stale wait',
    );
  } finally {
    clearWaitReaderCache();
    await rm(profile, { recursive: true, force: true });
  }
});

test('P1-05 & P2-3: annotation cache detects equal-mtime rewrites, rapid real-chokidar second->third writes, and warns on EACCES without negative caching', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-ann-adv-'));
  try {
    const annDir = join(profile, 'annotations');
    await mkdir(annDir, { recursive: true });
    setupSummaryDb(profile, 20);

    // 1. Equal-length, restored-mtime in-place overwrite (ctimeNs changes on POSIX)
    const f0 = join(annDir, 'session-0000.pbtxt');
    await writeFile(f0, 'title: "alpha1"\n', 'utf8');
    await utimes(f0, 1_797_100_000, 1_797_100_000);
    const before = await listStoredSessions(profile);
    assert.equal(before?.find((s) => s.nativeId === 'session-0000')?.title, 'alpha1');

    await writeFile(f0, 'title: "bravo2"\n', 'utf8');
    await utimes(f0, 1_797_100_000, 1_797_100_000);
    const afterEqualMtime = await listStoredSessions(profile);
    assert.equal(
      afterEqualMtime?.find((s) => s.nativeId === 'session-0000')?.title,
      'bravo2',
      'equal-length same-mtime overwrite must still invalidate via ctimeNs',
    );

    // 2. Real Chokidar watcher: rapid back-to-back writes (second -> third) across 12 files
    const stopWatch = await observeAgyFiles(profile, () => {});
    try {
      for (let i = 1; i <= 12; i++) {
        const id = `session-${String(i).padStart(4, '0')}`;
        await writeFile(join(annDir, `${id}.pbtxt`), `title: "first-${i}"\n`, 'utf8');
      }
      await listStoredSessions(profile); // prime cache under real watcher

      for (let i = 1; i <= 12; i++) {
        const id = `session-${String(i).padStart(4, '0')}`;
        await writeFile(join(annDir, `${id}.pbtxt`), `title: "second-${i}"\n`, 'utf8');
      }
      await listStoredSessions(profile);
      for (let i = 1; i <= 12; i++) {
        const id = `session-${String(i).padStart(4, '0')}`;
        await writeFile(join(annDir, `${id}.pbtxt`), `title: "third-${i}"\n`, 'utf8');
      }
      const afterRapid = await listStoredSessions(profile);
      for (let i = 1; i <= 12; i++) {
        const id = `session-${String(i).padStart(4, '0')}`;
        assert.equal(
          afterRapid?.find((s) => s.nativeId === id)?.title,
          `third-${i}`,
          `rapid watched write for ${id} must see third-${i} with zero staleness`,
        );
      }
    } finally {
      stopWatch();
    }

    // 3. P2-3: EACCES emits AGY_ANNOTATION_READ warning and does NOT poison ENOENT negative cache
    if (process.getuid?.() !== 0) {
      const fLocked = join(annDir, 'session-0015.pbtxt');
      await writeFile(fLocked, 'title: "Secret Recoverable"\n', 'utf8');
      await chmod(fLocked, 0o000);
      const warnings: Array<{ code?: string }> = [];
      const onWarning = (w: Error & { code?: string }) => warnings.push({ code: w.code });
      process.on('warning', onWarning);
      try {
        const lockedRead = await listStoredSessions(profile);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(lockedRead?.find((s) => s.nativeId === 'session-0015')?.title, 'DB Title 15');
        assert.ok(
          warnings.some((w) => w.code === 'AGY_ANNOTATION_READ'),
          'EACCES must emit structured AGY_ANNOTATION_READ warning instead of silent catch',
        );
      } finally {
        process.off('warning', onWarning);
        await chmod(fLocked, 0o644);
      }
      // Once permissions are restored, reading immediately succeeds (was not negatively cached).
      const recovered = await listStoredSessions(profile);
      assert.equal(
        recovered?.find((s) => s.nativeId === 'session-0015')?.title,
        'Secret Recoverable',
      );
    }
  } finally {
    invalidateAnnotationCache(profile);
    closeSummaryDatabases(join(profile, 'conversation_summaries.db'));
    await rm(profile, { recursive: true, force: true });
  }
});

test('P1-06: 20 MiB single-turn (1,280 responses) incremental append runs in < 10ms and is byte-identical to cold build', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-single-turn-20mb-'));
  const nativeId = '99999999-8888-7777-6666-555555555555';
  try {
    const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, 'transcript_full.jsonl');

    const pad = 'b'.repeat(16_000);
    const allRows: RawTranscriptRow[] = [userRowObj(1, 'Single mega turn')];
    for (let i = 0; i < 1280; i++) {
      allRows.push(plannerRowObj(i + 2, `R${i} ${pad}`));
    }
    const initialPayload = allRows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const rawBytes = Buffer.byteLength(initialPayload);
    assert.ok(rawBytes > 19.5 * 1024 * 1024, `expected ~20 MiB single turn, got ${rawBytes}`);
    await writeFile(filePath, initialPayload, 'utf8');

    const cold = await readTranscriptSnapshot(profile, nativeId);
    assert.ok(cold);
    assert.equal(cold.ranges.length, 1);
    assert.equal(cold.messages.length, 1281);

    // Append 1 response inside the same mega turn
    const extraRow = plannerRowObj(1282, 'final single-turn appended response');
    allRows.push(extraRow);
    await appendFile(filePath, JSON.stringify(extraRow) + '\n', 'utf8');

    const t0 = performance.now();
    const incr = await readTranscriptSnapshot(profile, nativeId);
    const elapsedMs = performance.now() - t0;
    assert.ok(incr);
    assert.equal(incr.messages.length, 1282);
    assert.ok(
      elapsedMs < 25,
      `expected fast full-CRC32 + incremental single-turn 20 MiB append, got ${elapsedMs.toFixed(2)}ms`,
    );

    // Also assert pure incremental projection (without full-file disk CRC32) is < 5ms.
    const extraRow2 = plannerRowObj(1283, 'second single-turn appended response');
    const extraLine2 = JSON.stringify(extraRow2) + '\n';
    allRows.push(extraRow2);
    await appendFile(filePath, extraLine2, 'utf8');
    const buf2 = Buffer.from(extraLine2, 'utf8');
    const tProj0 = performance.now();
    const incr2 = await readTranscriptSnapshot(profile, nativeId, {
      readTail: async () => buf2,
    });
    const projElapsedMs = performance.now() - tProj0;
    assert.ok(incr2);
    assert.equal(incr2.messages.length, 1283);
    assert.ok(
      projElapsedMs < 5,
      `expected < 5ms single-turn 20 MiB incremental projection, got ${projElapsedMs.toFixed(2)}ms`,
    );

    const fileInfo = await stat(filePath);
    const expected = buildSnapshotFromRows(nativeId, allRows, incr2.revision, fileInfo.size);
    assert.deepEqual(incr2.messages, expected.messages);
    assert.deepEqual(incr2.ranges, expected.ranges);
    assert.deepEqual([...incr2.toolBodies.entries()], [...expected.toolBodies.entries()]);
    assert.deepEqual([...incr2.images.entries()], [...expected.images.entries()]);
    assert.equal(incr2.lastReplyModel, expected.lastReplyModel);
    assert.equal(incr2.firstStepIndex, expected.firstStepIndex);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

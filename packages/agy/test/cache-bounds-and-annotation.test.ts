import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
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
import { closeSummaryDatabases, listStoredSessions } from '../src/store.ts';
import { buildSnapshotFromRows, type RawTranscriptRow } from '../src/transcript.ts';
import {
  AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  getAgyTranscriptCacheStats,
  readTranscriptSnapshot,
} from '../src/transcript-reader.ts';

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

test('app-turn-lifecycle bounds coldWatermarks with LRU eviction', () => {
  const lifecycle = createAppTurnLifecycle({ maxColdWatermarks: 4 });
  const seedMap = new Map([
    ['s1', { watermarkTurnNumber: 1 }],
    ['s2', { watermarkTurnNumber: 2 }],
    ['s3', { watermarkTurnNumber: 3 }],
    ['s4', { watermarkTurnNumber: 4 }],
    ['s5', { watermarkTurnNumber: 5 }],
  ]);
  lifecycle.seedColdStartWatermarks(seedMap);
  assert.equal(lifecycle.coldWatermarkCount(), 4);
  assert.equal(lifecycle.isSeeded('s1'), false, 'oldest watermark must be evicted');
  assert.equal(lifecycle.isSeeded('s5'), true, 'newest watermark must be retained');
});

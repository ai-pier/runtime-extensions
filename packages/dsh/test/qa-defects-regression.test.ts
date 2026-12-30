import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import type { NativeChange } from '@ai-pier/core';
import { createDshAdapter } from '../src/index.ts';
import {
  clearSqliteTailCacheForTests,
  SQLITE_LAST_TURN_INCREMENTAL_SQL,
  SQLITE_LAST_TURN_SEGMENT_SQL,
  SQLITE_SEGMENTS_SQL,
} from '../src/storage.ts';
import {
  querySqliteLastTurnFact,
  readSqliteFileIdentity,
  resolveSqliteSegments,
} from '../src/storage-sqlite-tail.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

function seedSqliteWithEvents(
  sqlitePath: string,
  sessionId: string,
  cwd: string,
  events: ReadonlyArray<{ seq: number; type: string; time: number; data: unknown }>,
) {
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS segments (
        segment_id INTEGER PRIMARY KEY,
        segment_uuid TEXT NOT NULL UNIQUE,
        parent_id INTEGER REFERENCES segments(segment_id),
        base_seq INTEGER NOT NULL CHECK(base_seq >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS segment_paths (
        segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
        member_id INTEGER NOT NULL REFERENCES segments(segment_id),
        end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
        PRIMARY KEY(segment_id, member_id)
      ) STRICT, WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS segments_index_paths AFTER INSERT ON segments BEGIN
        INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
        INSERT INTO segment_paths SELECT NEW.segment_id, NEW.parent_id, NEW.base_seq WHERE NEW.parent_id IS NOT NULL;
        INSERT INTO segment_paths SELECT NEW.segment_id, member_id, end_seq
          FROM segment_paths WHERE segment_id = NEW.parent_id AND member_id != NEW.parent_id;
      END;
      CREATE TABLE IF NOT EXISTS sessions (
        session_key INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE,
        header TEXT NOT NULL,
        head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
        inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
        last_opened_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS cold_segments (
        segment_id INTEGER PRIMARY KEY REFERENCES segments(segment_id),
        archive TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes > 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        event_no INTEGER PRIMARY KEY,
        segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
        seq INTEGER NOT NULL CHECK(seq >= 0),
        type TEXT NOT NULL,
        time INTEGER NOT NULL,
        surface_op TEXT,
        source_seqs TEXT,
        ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
        codec INTEGER NOT NULL CHECK(codec >= 0),
        data ANY NOT NULL,
        UNIQUE(segment_id, seq)
      ) STRICT;
    `);
    const existing = db
      .prepare('SELECT head_segment_id FROM sessions WHERE session_id = ?')
      .get(sessionId) as { head_segment_id: number } | undefined;
    let segmentId = existing?.head_segment_id;
    if (segmentId === undefined) {
      const nextSeg =
        ((
          db.prepare('SELECT COALESCE(MAX(segment_id), 0) AS m FROM segments').get() as {
            m: number;
          }
        )?.m ?? 0) + 1;
      segmentId = nextSeg;
      db.prepare(
        'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (?, ?, NULL, 0)',
      ).run(segmentId, randomUUID());
      db.prepare(
        'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, 0)',
      ).run(
        sessionId,
        JSON.stringify({
          version: 4,
          id: sessionId,
          createdAt: events[0]?.time ?? Date.now(),
          cwd,
          isSeeded: false,
        }),
        segmentId,
      );
    }
    const ins = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
    );
    for (const ev of events) {
      ins.run(segmentId, ev.seq, ev.type, ev.time, JSON.stringify(ev.data));
    }
  } finally {
    db.close();
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

test('QA1-D003: DSH list() projects failed state after disconnect and clears it when a later turn completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa-d003-live-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: { MOCK_DSH_PERSIST_NEW: '1' },
  });

  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    // 1. Create session and complete turn-1.
    const r1 = await adapter.create!(workspace, 'Turn 1 ok');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === r1.nativeId && c.transition?.type === 'turn.completed'),
    );
    const listAfterTurn1 = await adapter.list();
    assert.equal(listAfterTurn1.find((s) => s.nativeId === r1.nativeId)?.activity?.state, 'idle');

    // 2. Trigger abrupt disconnect during turn-2.
    await adapter.send(r1.nativeId, 'QA28C [CRASH_ON_APPROVAL]');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === r1.nativeId && c.transition?.type === 'turn.failed'),
    );

    const detailFailed = await adapter.read(r1.nativeId);
    assert.equal(detailFailed.session.activity?.state, 'failed');
    assert.equal(detailFailed.lastFailure?.code, 'dsh_disconnected');

    const listedFailed = await adapter.list();
    const listEntry = listedFailed.find((s) => s.nativeId === r1.nativeId);
    assert.ok(listEntry, 'failed session must remain present in list()');
    assert.equal(
      listEntry.activity?.state,
      'failed',
      'list() must project failed state consistently with read()',
    );
    const lookedUp = await adapter.lookup!(r1.nativeId);
    assert.equal(lookedUp.activity?.state, 'failed');

    // 3. Follow-up turn recovers to running and then idle, clearing stale failed state.
    const completedBefore = changes.filter(
      (c) => c.nativeId === r1.nativeId && c.transition?.type === 'turn.completed',
    ).length;
    await adapter.send(r1.nativeId, 'Turn 3 recover');
    await waitForCondition(
      () =>
        changes.filter((c) => c.nativeId === r1.nativeId && c.transition?.type === 'turn.completed')
          .length > completedBefore,
    );

    const detailRecovered = await adapter.read(r1.nativeId);
    assert.equal(detailRecovered.session.activity?.state, 'idle');
    assert.equal(detailRecovered.lastFailure, undefined);

    const listedRecovered = await adapter.list();
    assert.equal(
      listedRecovered.find((s) => s.nativeId === r1.nativeId)?.activity?.state,
      'idle',
      'list() must clear failed state once a subsequent turn succeeds',
    );
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('QA1-D003: cold-start DSH list() projects persisted failed turn from SQLite and JSONL and recovers on later completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa-d003-cold-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const jsonlDir = join(dshHome, 'sessions', 'proj-a', 'sess-jsonl');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(jsonlDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqliteId = '11111111-1111-4111-8111-111111111111';
  const jsonlId = '22222222-2222-4222-8222-222222222222';
  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const t0 = Date.UTC(2026, 11, 29, 8, 0, 0);

  seedSqliteWithEvents(sqlitePath, sqliteId, workspace, [
    { seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      time: t0 + 20,
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'SQLite failed turn' }],
      },
    },
    {
      seq: 2,
      type: 'turn/end',
      time: t0 + 30,
      data: {
        turn: 1,
        reason: { kind: 'error', error: { code: 'upstream_error', message: 'boom' } },
      },
    },
  ]);

  const jsonlLines = [
    JSON.stringify({ version: 4, id: jsonlId, createdAt: t0, cwd: workspace }),
    JSON.stringify({ seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } }),
    JSON.stringify({
      seq: 1,
      type: 'user/message',
      time: t0 + 20,
      data: {
        id: 'u-j1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'JSONL blocked turn' }],
      },
    }),
    JSON.stringify({
      seq: 2,
      type: 'turn/end',
      time: t0 + 30,
      data: { turn: 1, reason: { kind: 'blocked' } },
    }),
  ];
  await writeFile(join(jsonlDir, 'session.jsonl'), `${jsonlLines.join('\n')}\n`, 'utf8');

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    const listed = await adapter.list();
    assert.equal(listed.find((s) => s.nativeId === sqliteId)?.activity?.state, 'failed');
    assert.equal(listed.find((s) => s.nativeId === jsonlId)?.activity?.state, 'failed');
    assert.equal((await adapter.read(sqliteId)).session.activity?.state, 'failed');
    assert.equal((await adapter.read(jsonlId)).session.activity?.state, 'failed');

    // Append a subsequent completed turn in SQLite; cold list() must now project idle.
    seedSqliteWithEvents(sqlitePath, sqliteId, workspace, [
      { seq: 3, type: 'turn/start', time: t0 + 100, data: { turn: 2 } },
      {
        seq: 4,
        type: 'turn/end',
        time: t0 + 120,
        data: { turn: 2, reason: { kind: 'completed' } },
      },
    ]);
    const listedAfterRecovery = await adapter.list();
    assert.equal(listedAfterRecovery.find((s) => s.nativeId === sqliteId)?.activity?.state, 'idle');
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('QA1-D006: DSH create() rejects invalid effort before newSession/config mutation with zero orphan sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa-d006-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  const recordFile = join(root, 'rpc-record.json');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: {
      MOCK_DSH_PERSIST_NEW: '1',
      MOCK_DSH_RECORD_FILE: recordFile,
    },
  });

  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    // 1. Invalid effort on create() must fail before main client newSession or config mutation.
    await assert.rejects(
      adapter.create!(workspace, 'should reject', [], {
        model: 'deepseek-official/deepseek-v4-flash',
        effort: 'bogus',
      }),
      { code: 'reply_settings_invalid', status: 409 },
    );

    assert.deepEqual(
      await adapter.list(),
      [],
      'failed create() with invalid effort must leave zero sessions in list()',
    );

    // 2. Valid create() succeeds and applies model + effort.
    const created = await adapter.create!(workspace, 'valid effort turn', [], {
      model: 'deepseek-official/deepseek-reasoner',
      effort: 'high',
    });
    await waitForCondition(() =>
      changes.some(
        (c) => c.nativeId === created.nativeId && c.transition?.type === 'turn.completed',
      ),
    );

    const recordAfterCreate = JSON.parse(await readFile(recordFile, 'utf8')) as {
      newSessions: Array<{ sessionId: string }>;
      configMutations: Array<{ sessionId: string; configId: string; value: string }>;
    };
    assert.equal(
      recordAfterCreate.newSessions.length,
      1,
      'only the valid create() may invoke session/new on the main ACP process',
    );
    assert.equal(recordAfterCreate.newSessions[0]!.sessionId, created.nativeId);

    const detail = await adapter.read(created.nativeId);
    assert.equal(detail.replySelection?.model, 'deepseek-official/deepseek-reasoner');
    assert.equal(detail.replySelection?.effort, 'high');

    // 3. Invalid effort on send() must be rejected atomically without mutating model.
    const mutationsBefore = recordAfterCreate.configMutations.length;
    await assert.rejects(
      adapter.send(created.nativeId, 'invalid follow-up effort', [], {
        model: 'deepseek-official/deepseek-v4-flash',
        effort: 'bogus',
      }),
      { code: 'reply_settings_invalid', status: 409 },
    );

    const recordAfterBadSend = JSON.parse(await readFile(recordFile, 'utf8')) as {
      configMutations: Array<{ sessionId: string; configId: string; value: string }>;
    };
    assert.equal(
      recordAfterBadSend.configMutations.length,
      mutationsBefore,
      'rejected send() with invalid effort must not apply a partial model mutation',
    );
    const detailAfterBadSend = await adapter.read(created.nativeId);
    assert.equal(detailAfterBadSend.replySelection?.model, 'deepseek-official/deepseek-reasoner');
    assert.equal(detailAfterBadSend.replySelection?.effort, 'high');
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R1/P1-1: cold list() and read() strictly agree across all 5 empty-turn & >50k truncation scenarios on SQLite, JSONL, and Zstd cold archives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r1-p1-1-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const coldDir = `${sqlitePath}.cold`;
  const workspace = join(root, 'project');
  await mkdir(coldDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const t0 = Date.UTC(2026, 11, 29, 9, 0, 0);

  const scenarios: ReadonlyArray<{
    name: string;
    expected: 'failed' | 'idle' | 'interrupted';
    events: ReadonlyArray<{ seq: number; type: string; time: number; data: unknown }>;
  }> = [
    {
      name: 'empty-failed-turn',
      expected: 'failed',
      events: [
        { seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
        {
          seq: 1,
          type: 'turn/end',
          time: t0 + 20,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'e1', message: 'fail' } } },
        },
      ],
    },
    {
      name: 'failed-then-start-only',
      expected: 'idle',
      events: [
        { seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
        {
          seq: 1,
          type: 'user/message',
          time: t0 + 15,
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'hi' }],
          },
        },
        {
          seq: 2,
          type: 'turn/end',
          time: t0 + 20,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'e1', message: 'fail' } } },
        },
        { seq: 3, type: 'turn/start', time: t0 + 30, data: { turn: 2 } },
      ],
    },
    {
      name: 'failed-then-empty-completed',
      expected: 'idle',
      events: [
        { seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
        {
          seq: 1,
          type: 'user/message',
          time: t0 + 15,
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'hi' }],
          },
        },
        {
          seq: 2,
          type: 'turn/end',
          time: t0 + 20,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'e1', message: 'fail' } } },
        },
        { seq: 3, type: 'turn/start', time: t0 + 30, data: { turn: 2 } },
        {
          seq: 4,
          type: 'turn/end',
          time: t0 + 40,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      ],
    },
    {
      name: 'failed-then-empty-interrupted',
      expected: 'interrupted',
      events: [
        { seq: 0, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
        {
          seq: 1,
          type: 'user/message',
          time: t0 + 15,
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'hi' }],
          },
        },
        {
          seq: 2,
          type: 'turn/end',
          time: t0 + 20,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'e1', message: 'fail' } } },
        },
        { seq: 3, type: 'turn/start', time: t0 + 30, data: { turn: 2 } },
        {
          seq: 4,
          type: 'turn/end',
          time: t0 + 40,
          data: { turn: 2, reason: { kind: 'interrupted' } },
        },
      ],
    },
  ];

  const expectedById = new Map<string, 'failed' | 'idle' | 'interrupted'>();

  for (const sc of scenarios) {
    // 1. SQLite backend
    const sqlId = `sql-${sc.name}`;
    seedSqliteWithEvents(sqlitePath, sqlId, workspace, sc.events);
    expectedById.set(sqlId, sc.expected);

    // 2. JSONL backend
    const jsonlId = `jsonl-${sc.name}`;
    const dir = join(dshHome, 'sessions', 'proj-r1', jsonlId);
    await mkdir(dir, { recursive: true });
    const headerLine = JSON.stringify({ version: 4, id: jsonlId, createdAt: t0, cwd: workspace });
    const bodyLines = sc.events.map((ev) => JSON.stringify(ev));
    await writeFile(
      join(dir, 'session.jsonl'),
      `${[headerLine, ...bodyLines].join('\n')}\n`,
      'utf8',
    );
    expectedById.set(jsonlId, sc.expected);

    // 3. Zstd cold archive SQLite backend
    const coldId = `cold-${sc.name}`;
    const archiveUuid = randomUUID();
    const archiveText = `${[
      JSON.stringify({ version: 4, id: coldId, createdAt: t0, cwd: workspace }),
      ...bodyLines,
    ].join('\n')}\n`;
    const compressed = zstdCompressSync(Buffer.from(archiveText, 'utf8'));
    const sha256 = createHash('sha256').update(compressed).digest('hex');
    await writeFile(join(coldDir, `${archiveUuid}.jsonl.zst`), compressed);
    const db = new DatabaseSync(sqlitePath);
    try {
      const nextSeg =
        ((
          db.prepare('SELECT COALESCE(MAX(segment_id), 0) AS m FROM segments').get() as {
            m: number;
          }
        )?.m ?? 0) + 1;
      db.prepare(
        'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (?, ?, NULL, 0)',
      ).run(nextSeg, randomUUID());
      db.prepare(
        'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, 0)',
      ).run(
        coldId,
        JSON.stringify({ version: 4, id: coldId, createdAt: t0, cwd: workspace, isSeeded: false }),
        nextSeg,
      );
      db.prepare(
        'INSERT INTO cold_segments (segment_id, archive, sha256, bytes) VALUES (?, ?, ?, ?)',
      ).run(nextSeg, archiveUuid, sha256, compressed.length);
      db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (?, 0, ?, ?, NULL, NULL, NULL, 254, ?)',
      ).run(nextSeg, 'turn/end', t0 + 40, '');
    } finally {
      db.close();
    }
    expectedById.set(coldId, sc.expected);
  }

  // 4. >50,000 events truncation scenario + Perf check (EXPLAIN QUERY PLAN zero TEMP B-TREE)
  const bigId = 'sql-over-50k-truncated';
  const db = new DatabaseSync(sqlitePath);
  let bigSegId = 0;
  try {
    bigSegId =
      ((
        db.prepare('SELECT COALESCE(MAX(segment_id), 0) AS m FROM segments').get() as {
          m: number;
        }
      )?.m ?? 0) + 1;
    db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (?, ?, NULL, 0)',
    ).run(bigSegId, randomUUID());
    db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, 0)',
    ).run(
      bigId,
      JSON.stringify({ version: 4, id: bigId, createdAt: t0, cwd: workspace, isSeeded: false }),
      bigSegId,
    );
    db.exec('BEGIN');
    const ins = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
    );
    ins.run(bigSegId, 0, 'turn/start', t0 + 1, JSON.stringify({ turn: 1 }));
    ins.run(
      bigSegId,
      1,
      'user/message',
      t0 + 2,
      JSON.stringify({
        id: 'u-big',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'big' }],
      }),
    );
    const noopPayload = JSON.stringify({ kind: 'ping' });
    for (let seq = 2; seq <= 50_020; seq++) {
      ins.run(bigSegId, seq, 'meta/noop', t0 + seq, noopPayload);
    }
    ins.run(
      bigSegId,
      50_021,
      'turn/end',
      t0 + 60_000,
      JSON.stringify({
        turn: 1,
        reason: { kind: 'error', error: { code: 'late_fail', message: 'after 50k' } },
      }),
    );
    db.exec('COMMIT');

    // Perf: verify EXPLAIN QUERY PLAN for SQLITE_LAST_TURN_SEGMENT_SQL has zero TEMP B-TREE.
    const planRows = db
      .prepare(`EXPLAIN QUERY PLAN ${SQLITE_LAST_TURN_SEGMENT_SQL}`)
      .all(bigSegId, Number.MAX_SAFE_INTEGER) as Array<{ detail?: string }>;
    const planText = planRows.map((r) => String(r.detail ?? '')).join(' | ');
    assert.doesNotMatch(
      planText,
      /USE TEMP B-TREE/i,
      `SQLite tail turn query must avoid TEMP B-TREE, got: ${planText}`,
    );

    const tStart = performance.now();
    const tailRow = db
      .prepare(SQLITE_LAST_TURN_SEGMENT_SQL)
      .get(bigSegId, Number.MAX_SAFE_INTEGER) as { seq?: number; type?: string } | undefined;
    const elapsedMs = performance.now() - tStart;
    assert.equal(tailRow?.seq, 50_021);
    assert.equal(tailRow?.type, 'turn/end');
    assert.ok(
      elapsedMs < 50,
      `O(1) tail query on 50k rows should be fast, took ${elapsedMs.toFixed(2)}ms`,
    );
  } finally {
    db.close();
  }
  expectedById.set(bigId, 'failed');

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    const listed = await adapter.list();
    const listMap = new Map(listed.map((s) => [s.nativeId, s]));
    for (const [id, expected] of expectedById) {
      const listState = listMap.get(id)?.activity?.state;
      const readState = (await adapter.read(id)).session.activity?.state;
      assert.equal(listState, expected, `list() mismatch for ${id}`);
      assert.equal(readState, expected, `read() mismatch for ${id}`);
    }
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R1/P1-2: non-turn session/title updates never revive old failed or mask real failed, and JSONL out-of-order timestamps stay monotonic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r1-p1-2-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const jsonlDir = join(dshHome, 'sessions', 'proj-ooo', 'sess-ooo');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(jsonlDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const sqlitePath = join(segmentsDir, 'sessions.sqlite');

  // 1. Out-of-order JSONL timestamps: list() updatedAt must match monotonic max in read().
  const oooId = '33333333-3333-4333-8333-333333333333';
  const tBase = Date.UTC(2026, 11, 29, 10, 0, 0);
  const oooLines = [
    JSON.stringify({ version: 4, id: oooId, createdAt: tBase, cwd: workspace }),
    JSON.stringify({ seq: 0, type: 'turn/start', time: tBase + 5_000, data: { turn: 1 } }),
    JSON.stringify({
      seq: 1,
      type: 'turn/end',
      time: tBase + 1_000,
      data: { turn: 1, reason: { kind: 'completed' } },
    }),
  ];
  await writeFile(join(jsonlDir, 'session.jsonl'), `${oooLines.join('\n')}\n`, 'utf8');

  // 2. Scenario A: persisted failed turn-1 -> live turn-2 succeeds (idle) -> append session/title only.
  const reviveId = '44444444-4444-4444-8444-444444444444';
  seedSqliteWithEvents(sqlitePath, reviveId, workspace, [
    { seq: 0, type: 'turn/start', time: tBase, data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      time: tBase + 10,
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'fail once' }],
      },
    },
    {
      seq: 2,
      type: 'turn/end',
      time: tBase + 20,
      data: { turn: 1, reason: { kind: 'error', error: { code: 'err', message: 'failed' } } },
    },
  ]);

  // 3. Scenario B: persisted turn/start -> live crash (failed) -> append session/title only.
  const maskId = '55555555-5555-4555-8555-555555555555';
  seedSqliteWithEvents(sqlitePath, maskId, workspace, [
    { seq: 0, type: 'turn/start', time: tBase, data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      time: tBase + 10,
      data: {
        id: 'u2',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'ok 1' }],
      },
    },
    {
      seq: 2,
      type: 'turn/end',
      time: tBase + 20,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]);

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    // Check monotonic JSONL timestamp between list() and read().
    const initialList = await adapter.list();
    const oooList = initialList.find((s) => s.nativeId === oooId);
    const oooRead = await adapter.read(oooId);
    assert.equal(oooList?.updatedAt, oooRead.session.updatedAt);
    assert.equal(oooList?.updatedAt, new Date(tBase + 5_000).toISOString());

    // Scenario A: recover reviveId with a live successful turn, then append a newer session/title in SQLite.
    await adapter.send(reviveId, 'Recover turn 2');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === reviveId && c.transition?.type === 'turn.completed'),
    );
    assert.equal(
      (await adapter.list()).find((s) => s.nativeId === reviveId)?.activity?.state,
      'idle',
    );

    seedSqliteWithEvents(sqlitePath, reviveId, workspace, [
      {
        seq: 3,
        type: 'session/title',
        time: Date.now() + 60_000,
        data: { title: 'Renamed after recovery' },
      },
    ]);
    assert.equal(
      (await adapter.list()).find((s) => s.nativeId === reviveId)?.activity?.state,
      'idle',
      'session/title update must never revive stale failed state in list()',
    );
    assert.equal((await adapter.read(reviveId)).session.activity?.state, 'idle');

    // Scenario B: persist turn/start for turn-2, crash live turn-2, then append a newer session/title.
    seedSqliteWithEvents(sqlitePath, maskId, workspace, [
      { seq: 3, type: 'turn/start', time: Date.now() - 1_000, data: { turn: 2 } },
    ]);
    await adapter.send(maskId, 'Crash on turn 2 [CRASH_ON_APPROVAL]');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === maskId && c.transition?.type === 'turn.failed'),
    );
    assert.equal(
      (await adapter.list()).find((s) => s.nativeId === maskId)?.activity?.state,
      'failed',
    );

    seedSqliteWithEvents(sqlitePath, maskId, workspace, [
      {
        seq: 4,
        type: 'session/title',
        time: Date.now() + 60_000,
        data: { title: 'Renamed after crash' },
      },
    ]);
    assert.equal(
      (await adapter.list()).find((s) => s.nativeId === maskId)?.activity?.state,
      'failed',
      'session/title update must never mask real failed state in list()',
    );
    assert.equal((await adapter.read(maskId)).session.activity?.state, 'failed');
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R1/P1-4: per-model catalog isolation, atomic model rollback on send() effort error, and zero-orphan pre-create rejection on narrow model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r1-p1-4-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  const recordFile = join(root, 'rpc-record.json');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: {
      MOCK_DSH_PERSIST_NEW: '1',
      MOCK_DSH_RECORD_FILE: recordFile,
      MOCK_DSH_NARROW_REASONER_EFFORTS: '1',
    },
  });
  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    // 1. create() targeting narrow model (deepseek-reasoner, only allows low) with effort='high'
    //    must fail BEFORE main client newSession(), leaving zero persisted sessions / orphans.
    await assert.rejects(
      adapter.create!(workspace, 'narrow create should reject', [], {
        model: 'deepseek-official/deepseek-reasoner',
        effort: 'high',
      }),
      { code: 'reply_settings_invalid', status: 409 },
    );
    assert.deepEqual(await adapter.list(), []);

    // 2. Create session A on default model (deepseek-v4-flash) and switch it to narrow deepseek-reasoner (low).
    const sA = await adapter.create!(workspace, 'Session A default');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === sA.nativeId && c.transition?.type === 'turn.completed'),
    );
    const completedA1 = changes.filter(
      (c) => c.nativeId === sA.nativeId && c.transition?.type === 'turn.completed',
    ).length;
    await adapter.send(sA.nativeId, 'Switch A to reasoner low', [], {
      model: 'deepseek-official/deepseek-reasoner',
      effort: 'low',
    });
    await waitForCondition(
      () =>
        changes.filter((c) => c.nativeId === sA.nativeId && c.transition?.type === 'turn.completed')
          .length > completedA1,
    );
    assert.equal(
      (await adapter.read(sA.nativeId)).replySelection?.model,
      'deepseek-official/deepseek-reasoner',
    );

    // 3. Default create catalog MUST NOT be polluted by session A's narrow model switch:
    //    creating session B with default model + effort='high' must succeed!
    const sB = await adapter.create!(workspace, 'Session B default high', [], { effort: 'high' });
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === sB.nativeId && c.transition?.type === 'turn.completed'),
    );
    const detailB = await adapter.read(sB.nativeId);
    assert.equal(detailB.replySelection?.model, 'deepseek-official/deepseek-v4-flash');
    assert.equal(detailB.replySelection?.effort, 'high');

    // 4. Atomic rollback on send(): use a fresh adapter instance with cold cache so send()
    //    hits the live switch-then-effort-validate path on session B (currently flash/high -> reasoner/high).
    await adapter.close!();
    const adapter2 = createDshAdapter({
      executable: process.execPath,
      args: [mockScript],
      profile: dshHome,
      extraEnv: {
        MOCK_DSH_RECORD_FILE: recordFile,
        MOCK_DSH_NARROW_REASONER_EFFORTS: '1',
      },
    });
    try {
      const sC = await adapter2.create!(workspace, 'Session C for rollback');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        (await adapter2.read(sC.nativeId)).replySelection?.model,
        'deepseek-official/deepseek-v4-flash',
      );
      await assert.rejects(
        adapter2.send(sC.nativeId, 'Rollback test', [], {
          model: 'deepseek-official/deepseek-reasoner',
          effort: 'high',
        }),
        { code: 'reply_settings_invalid', status: 409 },
      );
      const afterRollback = await adapter2.read(sC.nativeId);
      assert.equal(
        afterRollback.replySelection?.model,
        'deepseek-official/deepseek-v4-flash',
        'failed send() after model switch must atomically roll back to previous model',
      );
    } finally {
      await adapter2.close!();
    }
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R2/P1-A: send() model switch that auto-downgrades effort then fails 409 rolls back BOTH model and effort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r2-p1a-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: { MOCK_DSH_NARROW_REASONER_EFFORTS: '1' },
  });
  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    // 1. Start session with (deepseek-v4-flash, high).
    const created = await adapter.create!(workspace, 'Start flash high', [], {
      model: 'deepseek-official/deepseek-v4-flash',
      effort: 'high',
    });
    await waitForCondition(() =>
      changes.some(
        (c) => c.nativeId === created.nativeId && c.transition?.type === 'turn.completed',
      ),
    );
    const before = await adapter.read(created.nativeId);
    assert.equal(before.replySelection?.model, 'deepseek-official/deepseek-v4-flash');
    assert.equal(before.replySelection?.effort, 'high');

    // 2. Request (deepseek-reasoner, bogus): upstream auto-downgrades effort high -> low when switching
    //    to reasoner, then effort='bogus' fails 409; rollback MUST restore BOTH model AND effort='high'.
    await assert.rejects(
      adapter.send(created.nativeId, 'Should roll back both', [], {
        model: 'deepseek-official/deepseek-reasoner',
        effort: 'bogus',
      }),
      { code: 'reply_settings_invalid', status: 409 },
    );

    const after = await adapter.read(created.nativeId);
    assert.equal(after.replySelection?.model, 'deepseek-official/deepseek-v4-flash');
    assert.equal(
      after.replySelection?.effort,
      'high',
      'rollback after failed model+effort send must restore original effort high',
    );
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R2/P1-B: dynamic newSession narrowing failure leaves zero orphan in list/read on same instance AND after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r2-p1b-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  const recordFile = join(root, 'rpc-record.json');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter1 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: {
      MOCK_DSH_RECORD_FILE: recordFile,
      MOCK_DSH_DYNAMIC_NARROW_MAIN: '1',
      MOCK_DSH_PERSIST_EMPTY_SQLITE: '1',
    },
  });

  let leakedNativeId = '';
  try {
    // Probe sees full efforts (high allowed), but main session/new dynamically narrows options
    // and persists an empty 0-turn shell row in SQLite that session/close does not delete.
    await assert.rejects(
      adapter1.create!(workspace, 'Dynamic narrow fail', [], { effort: 'high' }),
      { code: 'reply_settings_invalid', status: 409 },
    );
    const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
      newSessions: Array<{ sessionId: string }>;
    };
    leakedNativeId = record.newSessions[0]!.sessionId;
    assert.ok(leakedNativeId);

    // Same instance: list(), read(), lookup(), locate() must all hide/reject the empty shell.
    assert.deepEqual(await adapter1.list(), []);
    await assert.rejects(adapter1.read(leakedNativeId), { code: 'session_not_found', status: 404 });
    await assert.rejects(adapter1.lookup!(leakedNativeId), {
      code: 'session_not_found',
      status: 404,
    });
    await assert.rejects(adapter1.locate!(leakedNativeId), {
      code: 'session_not_found',
      status: 404,
    });
  } finally {
    await adapter1.close!();
  }

  // Fresh adapter instance (simulating restart): empty 0-turn shell must stay 0-orphan in list() & read().
  const adapter2 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  try {
    assert.deepEqual(await adapter2.list(), []);
    await assert.rejects(adapter2.read(leakedNativeId), { code: 'session_not_found', status: 404 });
  } finally {
    await adapter2.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R2/P1-C: >50k truncated session preserves turn-2 failure details in read() and allocates turn-3 on send()', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r2-p1c-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const sessionId = 'dsh-r2-p1c-50k-turn2';
  const t0 = Date.UTC(2026, 11, 29, 12, 0, 0);

  seedSqliteWithEvents(sqlitePath, sessionId, workspace, [
    { seq: 0, type: 'turn/start', time: t0 + 1, data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      time: t0 + 2,
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Turn 1' }],
      },
    },
    {
      seq: 2,
      type: 'turn/end',
      time: t0 + 3,
      data: {
        turn: 1,
        reason: { kind: 'error', error: { code: 'old_error', message: 'Turn 1 old error' } },
      },
    },
  ]);

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('BEGIN');
    const ins = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
    );
    const noop = JSON.stringify({ kind: 'padding' });
    for (let seq = 3; seq <= 50_020; seq++) {
      ins.run(seq, 'meta/noop', t0 + seq, noop);
    }
    ins.run(50_021, 'turn/start', t0 + 60_000, JSON.stringify({ turn: 2 }));
    ins.run(
      50_022,
      'turn/end',
      t0 + 60_010,
      JSON.stringify({
        turn: 2,
        reason: {
          kind: 'error',
          error: { code: 'turn2_real_error', message: 'Turn 2 real failure' },
        },
      }),
    );
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => changes.push(change));

  try {
    const listed = await adapter.list();
    assert.equal(listed.find((s) => s.nativeId === sessionId)?.activity?.state, 'failed');

    const detail = await adapter.read(sessionId);
    assert.equal(detail.session.activity?.state, 'failed');
    assert.equal(detail.lastFailure?.code, 'turn2_real_error');
    assert.match(detail.lastFailure?.detail ?? '', /Turn 2 real failure/);

    // Subsequent send() must allocate turn-3 (never collide with persisted turn-2).
    const receipt = await adapter.send(sessionId, 'Turn 3 after 50k');
    assert.equal(receipt.turnId, 'turn-3');
    await waitForCondition(() =>
      changes.some((c) => c.nativeId === sessionId && c.transition?.type === 'turn.completed'),
    );
  } finally {
    stopObserve();
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R2/Perf: resolveSqliteSegments has zero TEMP B-TREE and 49,999-row non-turn tail hits bounded incremental cache in O(1)/O(delta)', async () => {
  clearSqliteTailCacheForTests();
  const root = await mkdtemp(join(tmpdir(), 'dsh-r2-perf-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const sessionId = 'dsh-r2-perf-long-tail';
  const t0 = Date.UTC(2026, 11, 29, 13, 0, 0);

  seedSqliteWithEvents(sqlitePath, sessionId, workspace, [
    { seq: 0, type: 'turn/start', time: t0 + 1, data: { turn: 1 } },
    {
      seq: 1,
      type: 'turn/end',
      time: t0 + 2,
      data: { turn: 1, reason: { kind: 'error', error: { code: 'e_tail', message: 'failed' } } },
    },
  ]);

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('BEGIN');
    const ins = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
    );
    const titleData = JSON.stringify({ title: 'Title churn' });
    for (let seq = 2; seq <= 50_000; seq++) {
      ins.run(seq, 'session/title', t0 + seq, titleData);
    }
    db.exec('COMMIT');

    // 1. Verify zero USE TEMP B-TREE for segment resolution AND incremental tail scan.
    for (const [label, sql, params] of [
      ['SQLITE_SEGMENTS_SQL', SQLITE_SEGMENTS_SQL, [1]],
      ['SQLITE_LAST_TURN_SEGMENT_SQL', SQLITE_LAST_TURN_SEGMENT_SQL, [1, Number.MAX_SAFE_INTEGER]],
      [
        'SQLITE_LAST_TURN_INCREMENTAL_SQL',
        SQLITE_LAST_TURN_INCREMENTAL_SQL,
        [1, 50_000, Number.MAX_SAFE_INTEGER],
      ],
    ] as const) {
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>
      )
        .map((r) => String(r.detail ?? ''))
        .join(' | ');
      assert.doesNotMatch(plan, /USE TEMP B-TREE/i, `${label} must avoid TEMP B-TREE: ${plan}`);
    }

    const segments = resolveSqliteSegments(db, 1);
    const decodeRow = (row: Record<string, unknown>) =>
      typeof row.seq === 'number' && typeof row.type === 'string' && typeof row.time === 'number'
        ? {
            seq: row.seq,
            type: row.type,
            time: row.time,
            data: typeof row.data === 'string' ? (JSON.parse(row.data) as unknown) : row.data,
          }
        : undefined;

    // 2. First cold read populates cache.
    const first = querySqliteLastTurnFact({
      db,
      sqlitePath,
      sessionId,
      segments,
      coldCodec: 254,
      decodeRow,
      fileIdentityBeforeOpen: readSqliteFileIdentity(sqlitePath),
    });
    assert.equal(first.lastTurn.activity.state, 'failed');
    assert.equal(first.lastTurn.seq, 1);

    // 3. Second read with unchanged maxSeq hits O(1) cache (zero scan).
    const t2 = performance.now();
    const second = querySqliteLastTurnFact({
      db,
      sqlitePath,
      sessionId,
      segments,
      coldCodec: 254,
      decodeRow,
      fileIdentityBeforeOpen: readSqliteFileIdentity(sqlitePath),
    });
    const elapsedSecond = performance.now() - t2;
    assert.equal(second.scannedIncrementalOnly, true);
    assert.equal(second.lastTurn.activity.state, 'failed');
    assert.ok(
      elapsedSecond < 10,
      `cached tail lookup should be <10ms, got ${elapsedSecond.toFixed(2)}ms`,
    );

    // 4. Append 1 non-turn session/title row -> incremental scan inspects only the 1 new row (O(delta)).
    db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, 50001, ?, ?, NULL, NULL, NULL, 0, ?)',
    ).run('session/title', t0 + 50_001, titleData);

    const t3 = performance.now();
    const third = querySqliteLastTurnFact({
      db,
      sqlitePath,
      sessionId,
      segments,
      coldCodec: 254,
      decodeRow,
      fileIdentityBeforeOpen: readSqliteFileIdentity(sqlitePath),
    });
    const elapsedThird = performance.now() - t3;
    assert.equal(third.scannedIncrementalOnly, true);
    assert.equal(third.lastTurn.activity.state, 'failed');
    assert.equal(third.lastTurn.seq, 1);
    assert.ok(
      elapsedThird < 10,
      `incremental delta lookup should be <10ms, got ${elapsedThird.toFixed(2)}ms`,
    );
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('R3/P1-1: after empty-shell rejection, external write of an empty failed turn becomes visible across list/read/lookup/locate on the same instance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-r3-p1-1-'));
  const dshHome = join(root, 'dsh-home');
  const workspace = join(root, 'project');
  const recordFile = join(root, 'rpc-record.json');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: {
      MOCK_DSH_RECORD_FILE: recordFile,
      MOCK_DSH_DYNAMIC_NARROW_MAIN: '1',
      MOCK_DSH_PERSIST_EMPTY_SQLITE: '1',
    },
  });

  try {
    await assert.rejects(
      adapter.create!(workspace, 'Dynamic narrow fail', [], { effort: 'high' }),
      { code: 'reply_settings_invalid', status: 409 },
    );
    const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
      newSessions: Array<{ sessionId: string }>;
    };
    const nativeId = record.newSessions[0]!.sessionId;

    // Empty shell is hidden/404 everywhere.
    assert.deepEqual(await adapter.list(), []);
    await assert.rejects(adapter.read(nativeId), { code: 'session_not_found', status: 404 });
    await assert.rejects(adapter.lookup!(nativeId), { code: 'session_not_found', status: 404 });
    await assert.rejects(adapter.locate!(nativeId), { code: 'session_not_found', status: 404 });

    // Externally append an empty failed turn into the persisted SQLite session.
    const sqlitePath = join(dshHome, 'sessions', '.segments', 'sessions.sqlite');
    const now = Date.now();
    seedSqliteWithEvents(sqlitePath, nativeId, workspace, [
      { seq: 0, type: 'turn/start', time: now + 1, data: { turn: 1 } },
      {
        seq: 1,
        type: 'turn/end',
        time: now + 2,
        data: {
          turn: 1,
          reason: { kind: 'error', error: { code: 'ext_fail', message: 'external failure' } },
        },
      },
    ]);

    // Same adapter instance must immediately expose `failed` consistently across all read paths.
    const listed = await adapter.list();
    assert.equal(listed.find((s) => s.nativeId === nativeId)?.activity?.state, 'failed');
    assert.equal((await adapter.read(nativeId)).session.activity?.state, 'failed');
    assert.equal((await adapter.lookup!(nativeId)).activity?.state, 'failed');
    assert.equal((await adapter.locate!(nativeId)).nativeId, nativeId);
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R3/P1-2: atomic SQLite replacement at same path (different inode, identical segmentUuid & maxSeq=50023) invalidates tail cache immediately', async () => {
  clearSqliteTailCacheForTests();
  const root = await mkdtemp(join(tmpdir(), 'dsh-r3-p1-2-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const replacementPath = join(segmentsDir, 'sessions.sqlite.next');
  const sessionId = 'dsh-r3-p1-2-atomic-replace';
  const fixedSegmentUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const t0 = Date.UTC(2026, 11, 29, 14, 0, 0);

  const buildDb = (targetPath: string, tailReason: Record<string, unknown>) => {
    const db = new DatabaseSync(targetPath);
    try {
      db.exec(`
        CREATE TABLE segments (
          segment_id INTEGER PRIMARY KEY,
          segment_uuid TEXT NOT NULL UNIQUE,
          parent_id INTEGER REFERENCES segments(segment_id),
          base_seq INTEGER NOT NULL CHECK(base_seq >= 0)
        ) STRICT;
        CREATE TABLE segment_paths (
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          member_id INTEGER NOT NULL REFERENCES segments(segment_id),
          end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
          PRIMARY KEY(segment_id, member_id)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER segments_index_paths AFTER INSERT ON segments BEGIN
          INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
        END;
        CREATE TABLE sessions (
          session_key INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL UNIQUE,
          header TEXT NOT NULL,
          head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
          inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
          last_opened_at INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE events (
          event_no INTEGER PRIMARY KEY,
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          seq INTEGER NOT NULL CHECK(seq >= 0),
          type TEXT NOT NULL,
          time INTEGER NOT NULL,
          surface_op TEXT,
          source_seqs TEXT,
          ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
          codec INTEGER NOT NULL CHECK(codec >= 0),
          data ANY NOT NULL,
          UNIQUE(segment_id, seq)
        ) STRICT;
      `);
      db.prepare(
        'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (1, ?, NULL, 0)',
      ).run(fixedSegmentUuid);
      db.prepare(
        'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 1, 0)',
      ).run(
        sessionId,
        JSON.stringify({ version: 4, id: sessionId, createdAt: t0, cwd: workspace }),
      );
      db.exec('BEGIN');
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
      );
      ins.run(0, 'turn/start', t0 + 1, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        t0 + 2,
        JSON.stringify({
          id: 'u1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Replace me' }],
        }),
      );
      const pad = JSON.stringify({ kind: 'pad' });
      for (let seq = 2; seq <= 50_021; seq++) {
        ins.run(seq, 'meta/noop', t0 + seq, pad);
      }
      ins.run(50_022, 'turn/start', t0 + 60_000, JSON.stringify({ turn: 2 }));
      ins.run(50_023, 'turn/end', t0 + 60_010, JSON.stringify({ turn: 2, reason: tailReason }));
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  };

  buildDb(sqlitePath, {
    kind: 'error',
    error: { code: 'new_error', message: 'Before atomic replace' },
  });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    // Warm the tail cache with failed state at maxSeq=50023.
    const beforeList = await adapter.list();
    assert.equal(beforeList.find((s) => s.nativeId === sessionId)?.activity?.state, 'failed');
    const beforeRead = await adapter.read(sessionId);
    assert.equal(beforeRead.session.activity?.state, 'failed');
    assert.equal(beforeRead.lastFailure?.code, 'new_error');

    // Atomically replace DB at the exact same path with a new inode, identical segmentUuid & maxSeq=50023,
    // but terminal turn changed to completed (idle).
    buildDb(replacementPath, { kind: 'completed' });
    await rename(replacementPath, sqlitePath);

    const afterList = await adapter.list();
    assert.equal(
      afterList.find((s) => s.nativeId === sessionId)?.activity?.state,
      'idle',
      'list() must invalidate tail cache when DB inode changes at the same path',
    );
    const afterRead = await adapter.read(sessionId);
    assert.equal(afterRead.session.activity?.state, 'idle');
    assert.equal(afterRead.lastFailure, undefined);
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R4/TOCTOU: atomic DB replacement between open(oldDb) and tail-cache write never poisons new inode cache', async () => {
  clearSqliteTailCacheForTests();
  const root = await mkdtemp(join(tmpdir(), 'dsh-r4-toctou-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const replacementPath = join(segmentsDir, 'sessions.sqlite.next');
  const sessionId = 'dsh-r4-toctou-session';
  const fixedSegmentUuid = '11111111-2222-4333-8444-555555555555';
  const t0 = Date.UTC(2026, 11, 29, 15, 0, 0);

  const buildDb = (targetPath: string, tailReason: Record<string, unknown>) => {
    const db = new DatabaseSync(targetPath);
    try {
      db.exec(`
        CREATE TABLE segments (
          segment_id INTEGER PRIMARY KEY,
          segment_uuid TEXT NOT NULL UNIQUE,
          parent_id INTEGER REFERENCES segments(segment_id),
          base_seq INTEGER NOT NULL CHECK(base_seq >= 0)
        ) STRICT;
        CREATE TABLE segment_paths (
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          member_id INTEGER NOT NULL REFERENCES segments(segment_id),
          end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
          PRIMARY KEY(segment_id, member_id)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER segments_index_paths AFTER INSERT ON segments BEGIN
          INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
        END;
        CREATE TABLE sessions (
          session_key INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL UNIQUE,
          header TEXT NOT NULL,
          head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
          inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
          last_opened_at INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE events (
          event_no INTEGER PRIMARY KEY,
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          seq INTEGER NOT NULL CHECK(seq >= 0),
          type TEXT NOT NULL,
          time INTEGER NOT NULL,
          surface_op TEXT,
          source_seqs TEXT,
          ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
          codec INTEGER NOT NULL CHECK(codec >= 0),
          data ANY NOT NULL,
          UNIQUE(segment_id, seq)
        ) STRICT;
      `);
      db.prepare(
        'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (1, ?, NULL, 0)',
      ).run(fixedSegmentUuid);
      db.prepare(
        'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 1, 0)',
      ).run(
        sessionId,
        JSON.stringify({ version: 4, id: sessionId, createdAt: t0, cwd: workspace }),
      );
      db.exec('BEGIN');
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
      );
      ins.run(0, 'turn/start', t0 + 1, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        t0 + 2,
        JSON.stringify({
          id: 'u1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'TOCTOU race' }],
        }),
      );
      const pad = JSON.stringify({ kind: 'pad' });
      for (let seq = 2; seq <= 50_021; seq++) {
        ins.run(seq, 'meta/noop', t0 + seq, pad);
      }
      ins.run(50_022, 'turn/start', t0 + 60_000, JSON.stringify({ turn: 2 }));
      ins.run(50_023, 'turn/end', t0 + 60_010, JSON.stringify({ turn: 2, reason: tailReason }));
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  };

  buildDb(sqlitePath, {
    kind: 'error',
    error: { code: 'new_error', message: 'Old inode failure' },
  });

  // 1. Capture file identity BEFORE opening old DB, and keep old DB handle open.
  const fileBeforeOpen = readSqliteFileIdentity(sqlitePath);
  assert.ok(fileBeforeOpen);
  const oldDb = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const oldSegments = resolveSqliteSegments(oldDb, 1);

    // 2. While oldDb is open and BEFORE querySqliteLastTurnFact writes to cache,
    //    atomically replace sqlitePath with a new inode carrying identical segmentUuid & maxSeq=50023
    //    but terminal turn changed to completed (idle).
    buildDb(replacementPath, { kind: 'completed' });
    await rename(replacementPath, sqlitePath);

    // 3. Old connection completes its tail scan and attempts to save to cache.
    //    Before/after identity mismatch MUST prevent poisoning the new inode's cache entry.
    const oldResult = querySqliteLastTurnFact({
      db: oldDb,
      sqlitePath,
      sessionId,
      segments: oldSegments,
      coldCodec: 254,
      decodeRow: (row) =>
        typeof row.seq === 'number' && typeof row.type === 'string' && typeof row.time === 'number'
          ? {
              seq: row.seq,
              type: row.type,
              time: row.time,
              data: typeof row.data === 'string' ? (JSON.parse(row.data) as unknown) : row.data,
            }
          : undefined,
      fileIdentityBeforeOpen: fileBeforeOpen,
    });
    assert.equal(oldResult.lastTurn.activity.state, 'failed');
  } finally {
    oldDb.close();
  }

  // 4. First list() and read() after atomic replacement MUST immediately see `idle` (zero cache poisoning).
  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  try {
    const listed = await adapter.list();
    assert.equal(
      listed.find((s) => s.nativeId === sessionId)?.activity?.state,
      'idle',
      'list() immediately after concurrent atomic replace must return idle without stale cache poisoning',
    );
    const detail = await adapter.read(sessionId);
    assert.equal(detail.session.activity?.state, 'idle');
    assert.equal(detail.lastFailure, undefined);
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

test('R5/ENOENT-TOCTOU: missing pre-open file identity never backfills new inode into tail cache during concurrent replace', async () => {
  clearSqliteTailCacheForTests();
  const root = await mkdtemp(join(tmpdir(), 'dsh-r5-enoent-toctou-'));
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const workspace = join(root, 'project');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const replacementPath = join(segmentsDir, 'sessions.sqlite.next');
  const sessionId = 'dsh-r5-enoent-toctou-session';
  const fixedSegmentUuid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const t0 = Date.UTC(2026, 11, 29, 16, 0, 0);

  const buildDb = (targetPath: string, tailReason: Record<string, unknown>) => {
    const db = new DatabaseSync(targetPath);
    try {
      db.exec(`
        CREATE TABLE segments (
          segment_id INTEGER PRIMARY KEY,
          segment_uuid TEXT NOT NULL UNIQUE,
          parent_id INTEGER REFERENCES segments(segment_id),
          base_seq INTEGER NOT NULL CHECK(base_seq >= 0)
        ) STRICT;
        CREATE TABLE segment_paths (
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          member_id INTEGER NOT NULL REFERENCES segments(segment_id),
          end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
          PRIMARY KEY(segment_id, member_id)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER segments_index_paths AFTER INSERT ON segments BEGIN
          INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
        END;
        CREATE TABLE sessions (
          session_key INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL UNIQUE,
          header TEXT NOT NULL,
          head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
          inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
          last_opened_at INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE events (
          event_no INTEGER PRIMARY KEY,
          segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
          seq INTEGER NOT NULL CHECK(seq >= 0),
          type TEXT NOT NULL,
          time INTEGER NOT NULL,
          surface_op TEXT,
          source_seqs TEXT,
          ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
          codec INTEGER NOT NULL CHECK(codec >= 0),
          data ANY NOT NULL,
          UNIQUE(segment_id, seq)
        ) STRICT;
      `);
      db.prepare(
        'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (1, ?, NULL, 0)',
      ).run(fixedSegmentUuid);
      db.prepare(
        'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 1, 0)',
      ).run(
        sessionId,
        JSON.stringify({ version: 4, id: sessionId, createdAt: t0, cwd: workspace }),
      );
      db.exec('BEGIN');
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, NULL, 0, ?)',
      );
      ins.run(0, 'turn/start', t0 + 1, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        t0 + 2,
        JSON.stringify({
          id: 'u1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'ENOENT TOCTOU' }],
        }),
      );
      const pad = JSON.stringify({ kind: 'pad' });
      for (let seq = 2; seq <= 50_021; seq++) {
        ins.run(seq, 'meta/noop', t0 + seq, pad);
      }
      ins.run(50_022, 'turn/start', t0 + 60_000, JSON.stringify({ turn: 2 }));
      ins.run(50_023, 'turn/end', t0 + 60_010, JSON.stringify({ turn: 2, reason: tailReason }));
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  };

  // 1. Pre-open stat saw ENOENT -> fileIdentityBeforeOpen is undefined.
  assert.equal(readSqliteFileIdentity(sqlitePath), undefined);

  // 2. Old DB appears and is opened by read connection.
  buildDb(sqlitePath, {
    kind: 'error',
    error: { code: 'enoent_race_err', message: 'Stale old DB failure' },
  });
  const oldDb = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const oldSegments = resolveSqliteSegments(oldDb, 1);

    // 3. Before tail scan runs, DB at sqlitePath is atomically replaced with new inode
    //    having identical segmentUuid & maxSeq=50023 but completed (idle) tail.
    buildDb(replacementPath, { kind: 'completed' });
    await rename(replacementPath, sqlitePath);

    // 4. Tail scan runs with fileIdentityBeforeOpen=undefined; MUST NOT backfill new inode into cache.
    const oldResult = querySqliteLastTurnFact({
      db: oldDb,
      sqlitePath,
      sessionId,
      segments: oldSegments,
      coldCodec: 254,
      decodeRow: (row) =>
        typeof row.seq === 'number' && typeof row.type === 'string' && typeof row.time === 'number'
          ? {
              seq: row.seq,
              type: row.type,
              time: row.time,
              data: typeof row.data === 'string' ? (JSON.parse(row.data) as unknown) : row.data,
            }
          : undefined,
      fileIdentityBeforeOpen: undefined,
    });
    assert.equal(oldResult.lastTurn.activity.state, 'failed');
  } finally {
    oldDb.close();
  }

  // 5. First list(), read(), and lookup() after replacement MUST immediately return `idle`.
  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  try {
    const listed = await adapter.list();
    assert.equal(listed.find((s) => s.nativeId === sessionId)?.activity?.state, 'idle');
    const detail = await adapter.read(sessionId);
    assert.equal(detail.session.activity?.state, 'idle');
    assert.equal(detail.lastFailure, undefined);
    const looked = await adapter.lookup!(sessionId);
    assert.equal(looked.activity?.state, 'idle');
  } finally {
    await adapter.close!();
    await rm(root, { recursive: true, force: true });
  }
});

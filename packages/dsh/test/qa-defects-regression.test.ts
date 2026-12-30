import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NativeChange } from '@ai-pier/core';
import { createDshAdapter } from '../src/index.ts';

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

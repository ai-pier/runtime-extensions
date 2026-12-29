import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { PierError } from '@ai-pier/core';
import { createDshAdapter } from '../src/index.ts';

const V3_SCHEMA_SQL = `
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
  INSERT INTO segment_paths SELECT NEW.segment_id, NEW.parent_id, NEW.base_seq WHERE NEW.parent_id IS NOT NULL;
  INSERT INTO segment_paths SELECT NEW.segment_id, member_id, end_seq
    FROM segment_paths WHERE segment_id = NEW.parent_id AND member_id != NEW.parent_id;
END;

CREATE TABLE sessions (
  session_key INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  header TEXT NOT NULL,
  head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
  inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
  last_opened_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE cold_segments (
  segment_id INTEGER PRIMARY KEY REFERENCES segments(segment_id),
  archive TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0)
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
`;

function insertEvent(
  db: DatabaseSync,
  segmentId: number,
  seq: number,
  type: string,
  time: number,
  data: unknown,
  options?: { codec?: 0 | 1 | 254; surfaceOp?: string },
): void {
  const codec = options?.codec ?? 0;
  const payload =
    codec === 1
      ? zstdCompressSync(Buffer.from(JSON.stringify(data), 'utf8'))
      : codec === 254
        ? Buffer.alloc(0)
        : JSON.stringify(data);
  db.prepare(
    `INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(segmentId, seq, type, time, options?.surfaceOp ?? null, codec, payload);
}

test('cold SQLite + zstd + cold archive + JSONL storage discovery, transcript projection, pagination, and cli_not_installed fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-storage-'));
  const workDir = join(root, 'workspace');
  await mkdir(workDir, { recursive: true });
  const dshHome = join(root, 'dsh-home');
  const segmentsDir = join(dshHome, 'sessions', '.segments');
  const sqlitePath = join(segmentsDir, 'sessions.sqlite');
  const coldDir = `${sqlitePath}.cold`;
  await mkdir(coldDir, { recursive: true });

  // Protect a credentials file to assert read-only cold reads never touch it.
  const credPath = join(dshHome, '.credentials.yaml');
  const credOriginal = 'deepseek:\n  token: fixture-do-not-modify\n';
  await writeFile(credPath, credOriginal, 'utf8');

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(V3_SCHEMA_SQL);
    const t0 = Date.UTC(2026, 11, 29, 8, 0, 0);

    // Session 1: 3 turns, mixed JSON (codec=0) and Zstd (codec=1), reasoning + commentary + tool + final_answer.
    db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (1, ?, NULL, 0)',
    ).run(randomUUID());
    const header1 = {
      version: 4,
      id: 'dsh-sess-sqlite-1',
      createdAt: t0,
      cwd: workDir,
      isSeeded: false,
    };
    db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 1, 0)',
    ).run(header1.id, JSON.stringify(header1));

    let seq = 0;
    insertEvent(db, 1, seq++, 'model/selection', t0 + 10, {
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    });
    insertEvent(db, 1, seq++, 'session/title', t0 + 20, {
      title: 'SQLite Multi-Turn Audit',
      messageSeqs: [],
      source: { kind: 'user' },
    });

    // Turn 1: user -> reasoning + commentary -> bash tool call/result -> final_answer.
    insertEvent(db, 1, seq++, 'turn/start', t0 + 100, { turn: 1 });
    insertEvent(
      db,
      1,
      seq++,
      'user/message',
      t0 + 110,
      {
        id: 'u-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Inspect package scripts' }],
      },
      { surfaceOp: 'append' },
    );
    insertEvent(
      db,
      1,
      seq++,
      'assistant/message',
      t0 + 200,
      {
        turn: 1,
        step: 1,
        message: {
          id: 'a-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-reasoner' },
          content: [
            { type: 'reasoning', text: 'Let me inspect the repository first.' },
            { type: 'text', text: 'Checking package scripts now.' },
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls -la"}' },
          ],
        },
        stream: [],
      },
      { codec: 1, surfaceOp: 'append' },
    );
    insertEvent(db, 1, seq++, 'tool/call', t0 + 210, {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'bash',
      arguments: '{"command":"ls -la"}',
    });
    insertEvent(
      db,
      1,
      seq++,
      'tool/result',
      t0 + 250,
      {
        turn: 1,
        step: 1,
        message: {
          id: 'tr-1',
          role: 'tool',
          source: { kind: 'tool', callId: 'call-1' },
          toolCallId: 'call-1',
          content: [{ type: 'text', text: 'package.json\nsrc\n' }],
          isError: false,
        },
      },
      { codec: 1, surfaceOp: 'append' },
    );
    insertEvent(
      db,
      1,
      seq++,
      'assistant/message',
      t0 + 300,
      {
        turn: 1,
        step: 2,
        message: {
          id: 'a-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-reasoner' },
          content: [{ type: 'text', text: 'Found package.json and src.' }],
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    insertEvent(db, 1, seq++, 'turn/end', t0 + 310, { turn: 1, reason: { kind: 'completed' } });

    // Turn 2 & Turn 3 for pagination tests.
    for (const turnNo of [2, 3]) {
      const base = t0 + turnNo * 1000;
      insertEvent(db, 1, seq++, 'turn/start', base, { turn: turnNo });
      insertEvent(
        db,
        1,
        seq++,
        'user/message',
        base + 10,
        {
          id: `u-${turnNo}`,
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: `Follow-up ${turnNo}` }],
        },
        { surfaceOp: 'append' },
      );
      insertEvent(
        db,
        1,
        seq++,
        'assistant/message',
        base + 100,
        {
          turn: turnNo,
          step: 1,
          message: {
            id: `a-turn-${turnNo}`,
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-reasoner' },
            content: [{ type: 'text', text: `Answer ${turnNo}` }],
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      insertEvent(db, 1, seq++, 'turn/end', base + 120, {
        turn: turnNo,
        reason: { kind: 'completed' },
      });
    }

    // Subagent session must be hidden from top-level list/read.
    db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (2, ?, NULL, 0)',
    ).run(randomUUID());
    db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 2, 0)',
    ).run(
      'subagent-child-1',
      JSON.stringify({
        version: 4,
        id: 'subagent-child-1',
        createdAt: t0 + 50,
        cwd: workDir,
        origin: 'subagent',
        isSeeded: false,
      }),
    );

    // Session 2: cold-archived SQLite segment (codec=254 + .cold/<uuid>.jsonl.zst).
    db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (3, ?, NULL, 0)',
    ).run(randomUUID());
    const coldHeader = {
      version: 4,
      id: 'dsh-sess-cold-2',
      createdAt: t0 + 500,
      cwd: workDir,
      isSeeded: false,
    };
    db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 3, 0)',
    ).run(coldHeader.id, JSON.stringify(coldHeader));
    insertEvent(db, 3, 0, 'turn/start', t0 + 510, { turn: 1 }, { codec: 254 });
    insertEvent(db, 3, 1, 'user/message', t0 + 520, {}, { codec: 254 });
    const archiveUuid = randomUUID();
    const archiveLines =
      [
        JSON.stringify({ type: 'session', ...coldHeader }),
        JSON.stringify({ type: 'turn/start', seq: 0, time: t0 + 510, data: { turn: 1 } }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: t0 + 520,
          data: {
            id: 'cold-u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Archived question' }],
          },
        }),
        JSON.stringify({
          type: 'turn/end',
          seq: 2,
          time: t0 + 530,
          data: { turn: 1, reason: { kind: 'completed' } },
        }),
      ].join('\n') + '\n';
    const archiveZst = zstdCompressSync(Buffer.from(archiveLines, 'utf8'));
    const archiveSha = createHash('sha256').update(archiveZst).digest('hex');
    await writeFile(join(coldDir, `${archiveUuid}.jsonl.zst`), archiveZst);
    db.prepare(
      'INSERT INTO cold_segments (segment_id, archive, sha256, bytes) VALUES (3, ?, ?, ?)',
    ).run(archiveUuid, archiveSha, archiveZst.length);
  } finally {
    db.close();
  }

  // Session 3: legacy JSONL.zstd file + torn trailing line + corrupt sibling directory.
  const jsonlDir = join(dshHome, 'sessions', '--workspace--', 'dsh-sess-jsonl-3');
  await mkdir(jsonlDir, { recursive: true });
  const tJsonl = Date.UTC(2026, 11, 29, 9, 0, 0);
  const jsonlPayload =
    [
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'dsh-sess-jsonl-3',
        createdAt: tJsonl,
        cwd: workDir,
        isSeeded: false,
        delegationDepth: 0,
      }),
      JSON.stringify({ type: 'turn/start', seq: 0, time: tJsonl + 10, data: { turn: 1 } }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: tJsonl + 20,
        data: {
          id: 'ju-1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'JSONL zstd prompt' }],
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: tJsonl + 30,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'ja-1',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'JSONL zstd answer' }],
          },
          stream: [],
        },
      }),
      JSON.stringify({
        type: 'turn/end',
        seq: 3,
        time: tJsonl + 40,
        data: { turn: 1, reason: { kind: 'completed' } },
      }),
    ].join('\n') + '\n{"truncated": true';
  await writeFile(
    join(jsonlDir, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(jsonlPayload, 'utf8')),
  );

  // Corrupt JSONL session must be ignored without breaking list().
  const corruptDir = join(dshHome, 'sessions', '--workspace--', 'corrupt-session');
  await mkdir(corruptDir, { recursive: true });
  await writeFile(join(corruptDir, 'session.v4.jsonl'), 'not valid json\n', 'utf8');

  // Use a non-existent executable to verify cli_not_installed degradation while keeping read-only cold history.
  const adapter = createDshAdapter({
    profile: dshHome,
    executable: join(root, 'missing-dsh-bin'),
    env: { PATH: '' },
  });

  try {
    const issues: PierError[] = [];
    const listed = await adapter.list((issue) => issues.push(issue));
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.code, 'cli_not_installed');
    assert.equal(issues[0]!.status, 503);
    assert.equal(issues[0]!.severity, 'warning');

    const ids = listed.map((s) => s.nativeId).sort();
    assert.deepEqual(ids, ['dsh-sess-cold-2', 'dsh-sess-jsonl-3', 'dsh-sess-sqlite-1']);

    const ref = adapter.nativeSessionRef('dsh-sess-sqlite-1');
    assert.equal(ref.family, 'dsh');
    assert.equal(ref.nativeId, 'dsh-sess-sqlite-1');
    assert.ok(ref.storage.endsWith('/sessions'));

    assert.throws(() => adapter.nativeSessionRef('../escape'), { code: 'invalid_native_id' });

    const located = await adapter.locate!('dsh-sess-sqlite-1');
    assert.equal(located.cwd, workDir);

    // Full cold detail with on-demand tool bodies.
    const detail = await adapter.read('dsh-sess-sqlite-1', { toolBodies: 'on-demand' });
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(detail.session.title, 'SQLite Multi-Turn Audit');
    assert.equal(detail.lastReplyModel, 'deepseek-official/deepseek-reasoner');
    assert.deepEqual(detail.replySelection, {
      model: 'deepseek-official/deepseek-reasoner',
      effort: 'high',
    });
    assert.equal(detail.turns?.length, 3);

    const reasoningMsg = detail.messages.find((m) => m.presentation?.kind === 'reasoning');
    assert.equal(reasoningMsg?.text, 'Let me inspect the repository first.');

    const commentaryMsg = detail.messages.find((m) => m.text === 'Checking package scripts now.');
    assert.equal(commentaryMsg?.phase, 'commentary');

    const finalMsg = detail.messages.find((m) => m.text === 'Found package.json and src.');
    assert.equal(finalMsg?.phase, 'final_answer');

    const toolMsg = detail.messages.find((m) => m.presentation?.kind === 'tool');
    assert.ok(toolMsg && toolMsg.presentation?.kind === 'tool');
    assert.equal(toolMsg.presentation.name, 'bash');
    assert.equal(toolMsg.presentation.actionKind, 'command');
    assert.equal(toolMsg.presentation.status, 'completed');
    assert.ok(toolMsg.presentation.bodyRef);

    const toolBody = await adapter.readToolBody!('dsh-sess-sqlite-1', toolMsg.presentation.bodyRef);
    assert.equal(toolBody.body.output, 'package.json\nsrc\n');

    // Pagination via recentTurns + readHistory cursor.
    const page1 = await adapter.read('dsh-sess-sqlite-1', { recentTurns: 1 });
    assert.equal(page1.turns?.length, 1);
    assert.equal(page1.turns?.[0]?.id, 'turn-3');
    assert.ok(page1.history?.before);

    const page2 = await adapter.readHistory!('dsh-sess-sqlite-1', {
      turns: 1,
      before: page1.history.before,
    });
    assert.equal(page2.turns?.length, 1);
    assert.equal(page2.turns?.[0]?.id, 'turn-2');
    assert.ok(page2.history?.before);

    const page3 = await adapter.readHistory!('dsh-sess-sqlite-1', {
      turns: 5,
      before: page2.history.before,
    });
    assert.equal(page3.turns?.length, 1);
    assert.equal(page3.turns?.[0]?.id, 'turn-1');
    assert.equal(page3.history?.before, undefined);

    await assert.rejects(
      () =>
        adapter.readHistory!('dsh-sess-sqlite-1', { turns: 1, before: 'other-session.turn-1.rev' }),
      { code: 'invalid_request', status: 400 },
    );

    // Cold archive & JSONL zstd sessions read cleanly.
    const coldDetail = await adapter.read('dsh-sess-cold-2');
    assert.ok(coldDetail.messages.some((m) => m.role === 'user' && m.text === 'Archived question'));

    const jsonlDetail = await adapter.read('dsh-sess-jsonl-3');
    assert.ok(
      jsonlDetail.messages.some(
        (m) =>
          m.role === 'assistant' && m.text === 'JSONL zstd answer' && m.phase === 'final_answer',
      ),
    );

    // Credentials untouched.
    assert.equal(await readFile(credPath, 'utf8'), credOriginal);
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('missing DSH home and missing CLI returns empty list with warning issue without throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-empty-'));
  const adapter = createDshAdapter({
    profile: join(root, 'nonexistent-dsh-home'),
    executable: join(root, 'no-such-dsh'),
    env: { PATH: '' },
  });
  try {
    const issues: PierError[] = [];
    const sessions = await adapter.list((err) => issues.push(err));
    assert.deepEqual(sessions, []);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.code, 'cli_not_installed');
    assert.equal(issues[0]!.severity, 'warning');
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

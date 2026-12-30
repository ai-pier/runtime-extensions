import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import type { NativeChange } from '@ai-pier/core';
import { DshAcpClient, type DshConfigOption } from '../src/acp-client.ts';
import { resolveDshConfig } from '../src/config.ts';
import { createDshAdapter } from '../src/index.ts';
import { disconnectAllLiveSessions, resolveLiveSettingValues } from '../src/live-controls.ts';
import type { LiveSessionState, LiveTurnState } from '../src/live-projection.ts';
import { applyLiveSessionUpdate } from '../src/live-updates.ts';
import { DshSessionManager } from '../src/session-manager.ts';
import {
  clearSqliteTailCacheForTests,
  getStorageCacheStatsForTests,
  listStoredSessions,
} from '../src/storage.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

function makeTurnState(turnId = 'turn-1'): LiveTurnState {
  return {
    turnId,
    turnNumber: 1,
    localAttemptId: 'attempt-1',
    startedAt: new Date().toISOString(),
    userText: 'hello',
    coldTurnIndexBeforeStart: 0,
    status: 'running',
    cancelling: false,
    textSegmentIndex: 0,
    entries: [],
    toolByCallId: new Map(),
    assistantByKey: new Map(),
    approvals: new Map(),
    completion: Promise.resolve(),
    resolveCompletion: () => {},
  };
}

function makeLiveSession(nativeId: string, activeTurn?: LiveTurnState): LiveSessionState {
  const now = new Date().toISOString();
  return {
    nativeId,
    cwd: '/tmp',
    title: 'test',
    updatedAt: now,
    recencyAt: now,
    activatedOnClient: true,
    busy: false,
    consumedColdTurnCount: 0,
    ...(activeTurn && { activeTurn }),
    completedTurns: [],
  };
}

function seedSqliteWithWal(
  sqlitePath: string,
  sessionId: string,
  cwd: string,
): { db: DatabaseSync; insertEvent: ReturnType<DatabaseSync['prepare']> } {
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE sessions (
      session_key INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT UNIQUE NOT NULL,
      header TEXT NOT NULL,
      head_segment_id INTEGER NOT NULL
    );
    CREATE TABLE segments (
      segment_id INTEGER PRIMARY KEY,
      segment_uuid TEXT NOT NULL,
      base_seq INTEGER NOT NULL
    );
    CREATE TABLE segment_paths (
      segment_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      end_seq INTEGER NOT NULL
    );
    CREATE TABLE events (
      segment_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      time INTEGER NOT NULL,
      surface_op TEXT,
      source_seqs TEXT,
      ignorable INTEGER,
      codec INTEGER NOT NULL,
      data BLOB NOT NULL,
      UNIQUE(segment_id, seq)
    );
  `);
  const t0 = Date.UTC(2026, 11, 29, 8, 0, 0);
  db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
    sessionId,
    JSON.stringify({ version: 4, id: sessionId, createdAt: t0, cwd }),
  );
  db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
    randomUUID(),
  );
  db.prepare(
    'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 99999)',
  ).run();
  const insertEvent = db.prepare(
    'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, 0, ?, ?)',
  );
  insertEvent.run(0, 'turn/start', t0 + 10, 0, JSON.stringify({ turn: 1 }));
  insertEvent.run(
    1,
    'user/message',
    t0 + 20,
    0,
    JSON.stringify({
      id: 'u-1',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'First prompt' }],
    }),
  );
  insertEvent.run(
    2,
    'tool/call',
    t0 + 30,
    0,
    JSON.stringify({ turn: 1, callId: 'c-1', name: 'bash', arguments: '{"command":"ls"}' }),
  );
  insertEvent.run(
    3,
    'tool/result',
    t0 + 40,
    1,
    zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          turn: 1,
          message: {
            toolCallId: 'c-1',
            isError: false,
            content: [{ type: 'text', text: 'huge tool output '.repeat(100) }],
          },
        }),
      ),
    ),
  );
  insertEvent.run(
    4,
    'assistant/message',
    t0 + 50,
    1,
    zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          turn: 1,
          message: {
            id: 'a-1',
            source: { provider: 'deepseek', model: 'deepseek-reasoner' },
            content: [
              { type: 'reasoning', text: 'hidden chain of thought' },
              { type: 'text', text: 'Visible answer 1' },
            ],
          },
        }),
      ),
    ),
  );
  insertEvent.run(
    5,
    'turn/end',
    t0 + 60,
    0,
    JSON.stringify({ turn: 1, reason: { kind: 'completed' } }),
  );
  return { db, insertEvent };
}

test('bounded storage caches hit on unchanged Zstd JSONL & SQLite WAL and invalidate immediately on in-place writes', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-cache-test-'));
  try {
    // 1. Zstd JSONL cache hit + in-place overwrite invalidation
    const jsonlHome = join(root, 'jsonl-home');
    const jsonlDir = join(jsonlHome, 'sessions', 'proj', 'sess-zstd-1');
    mkdirSync(jsonlDir, { recursive: true });
    const zstdPath = join(jsonlDir, 'session.v4.jsonl.zstd');
    const t0 = Date.UTC(2026, 11, 29, 9, 0, 0);
    const header = JSON.stringify({ version: 4, id: 'sess-zstd-1', createdAt: t0, cwd: root });
    const ev1 = JSON.stringify({
      seq: 0,
      type: 'user/message',
      time: t0 + 10,
      data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Title V1' }] },
    });
    writeFileSync(zstdPath, zstdCompressSync(Buffer.from(`${header}\n${ev1}\n`, 'utf8')));

    const jsonlCfg = resolveDshConfig({ profile: jsonlHome }, {});
    const firstList = listStoredSessions(jsonlCfg);
    assert.equal(firstList.length, 1);
    assert.equal(firstList[0]!.title, 'Title V1');
    const statsAfter1 = getStorageCacheStatsForTests();
    assert.equal(statsAfter1.jsonlMetaMisses, 1);

    const secondList = listStoredSessions(jsonlCfg);
    assert.equal(secondList.length, 1);
    const statsAfter2 = getStorageCacheStatsForTests();
    assert.equal(statsAfter2.jsonlMetaHits, 1);
    assert.equal(statsAfter2.jsonlMetaMisses, 1);

    // Overwrite file with a new title event; cache must invalidate immediately.
    const evTitle = JSON.stringify({
      seq: 1,
      type: 'session/title',
      time: t0 + 20,
      data: { title: 'Title V2 Updated' },
    });
    writeFileSync(
      zstdPath,
      zstdCompressSync(Buffer.from(`${header}\n${ev1}\n${evTitle}\n`, 'utf8')),
    );
    const thirdList = listStoredSessions(jsonlCfg);
    assert.equal(thirdList[0]!.title, 'Title V2 Updated');
    assert.equal(getStorageCacheStatsForTests().jsonlMetaMisses, 2);

    // 2. SQLite + active WAL cache hit + WAL append invalidation
    clearSqliteTailCacheForTests();
    const sqliteHome = join(root, 'sqlite-home');
    const segDir = join(sqliteHome, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const { db, insertEvent } = seedSqliteWithWal(sqlitePath, 'sess-wal-1', root);
    try {
      const sqliteCfg = resolveDshConfig({ profile: sqliteHome }, {});
      const list1 = listStoredSessions(sqliteCfg);
      assert.equal(list1.length, 1);
      assert.equal(list1[0]!.title, 'First prompt');
      assert.equal(getStorageCacheStatsForTests().sqliteListMisses, 1);

      const list2 = listStoredSessions(sqliteCfg);
      assert.equal(list2.length, 1);
      assert.equal(getStorageCacheStatsForTests().sqliteListHits, 1);

      // Append a new session/title directly into active WAL without checkpointing.
      insertEvent.run(
        6,
        'session/title',
        Date.UTC(2026, 11, 29, 8, 5, 0),
        0,
        JSON.stringify({ title: 'WAL Updated Title' }),
      );
      const list3 = listStoredSessions(sqliteCfg);
      assert.equal(list3[0]!.title, 'WAL Updated Title');
      assert.equal(getStorageCacheStatsForTests().sqliteListMisses, 2);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('proseOnly + bypassCache reads skip tool/reasoning payloads without polluting hot LRU cache', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-prose-test-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const { db } = seedSqliteWithWal(sqlitePath, 'sess-prose-1', root);
    try {
      const adapter = createDshAdapter({ profile: root, env: {} });
      try {
        // 1. Cold proseOnly + bypassCache read must NOT populate sessionDataCache.
        const proseDetail = await adapter.read('sess-prose-1', {
          proseOnly: true,
          bypassCache: true,
        });
        assert.equal(getStorageCacheStatsForTests().sessionDataSize, 0);
        assert.ok(proseDetail.messages.some((m) => m.role === 'user' && m.text === 'First prompt'));
        assert.ok(
          proseDetail.messages.some((m) => m.role === 'assistant' && m.text === 'Visible answer 1'),
        );
        assert.equal(
          proseDetail.messages.some(
            (m) => m.role === 'tool' || m.presentation?.kind === 'reasoning',
          ),
          false,
          'proseOnly must omit tools and reasoning blocks',
        );

        // 2. Subsequent normal read returns full messages (including tool + reasoning) and warms hot cache.
        const fullDetail = await adapter.read('sess-prose-1');
        assert.equal(getStorageCacheStatsForTests().sessionDataSize, 1);
        assert.ok(fullDetail.messages.some((m) => m.role === 'tool'));
        assert.ok(fullDetail.messages.some((m) => m.presentation?.kind === 'reasoning'));

        // 3. Hot proseOnly + bypassCache read reuses cached data without evicting/corrupting full snapshot.
        const hitsBefore = getStorageCacheStatsForTests().sessionDataHits;
        const hotProse = await adapter.read('sess-prose-1', {
          proseOnly: true,
          bypassCache: true,
        });
        assert.equal(getStorageCacheStatsForTests().sessionDataHits, hitsBefore + 1);
        assert.equal(
          hotProse.messages.some((m) => m.role === 'tool' || m.presentation?.kind === 'reasoning'),
          false,
        );
      } finally {
        await adapter.close!();
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('idle ACP subprocess reaps after quiescence, protects active/approval turns, and transparently resumes on next send', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-idle-reap-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const events: NativeChange[] = [];
  const config = resolveDshConfig(
    {
      executable: process.execPath,
      args: [mockScript],
      profile: join(root, 'dsh-home'),
    },
    {},
  );
  const manager = new DshSessionManager({
    config: { ...config, idleTimeoutMs: 120 },
    publish: (change) => events.push(change),
  });
  try {
    // 1. Start and finish turn 1; wait for idle timeout -> subprocess should reap cleanly.
    const receipt1 = await manager.create(cwd, 'turn one');
    const s1 = manager.getSession(receipt1.nativeId);
    assert.ok(s1);
    await s1.activeTurn?.completion;
    assert.equal(manager.hasActiveClient, true);

    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(manager.hasActiveClient, false, 'quiescent ACP subprocess must be reaped');
    assert.equal(s1.activatedOnClient, false);
    assert.equal(s1.lastFailure, undefined, 'idle reap must not record a failure');
    assert.equal(s1.staleApproval, undefined, 'idle reap must not mark staleApproval');

    // 2. Sending a follow-up transparently reconnects & resumes; an active approval protects against reaping.
    const receipt2 = await manager.send(receipt1.nativeId, cwd, s1.title, '[APPROVE] guarded turn');
    assert.equal(manager.hasActiveClient, true, 'follow-up send must reconnect transparently');
    // Wait until permission card is queued.
    for (let i = 0; i < 40 && manager.inspectApprovals(receipt2.nativeId).length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const approvals = manager.inspectApprovals(receipt2.nativeId);
    assert.equal(approvals.length, 1);

    // Stay longer than idleTimeoutMs while awaiting approval -> must NOT reap!
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(
      manager.hasActiveClient,
      true,
      'ACP subprocess with pending approval must never be reaped',
    );

    // Approve and wait for completion, then verify it reaps after becoming idle again.
    manager.decideApproval(receipt2.nativeId, approvals[0]!.key, 'accept');
    await s1.activeTurn?.completion;
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(
      manager.hasActiveClient,
      false,
      'ACP subprocess should reap after approval turn completes and goes idle',
    );
  } finally {
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('agent_thought_chunk throttles 2,000 burst chunks by >40x and flushes synchronously before message/tool/completion', () => {
  const turn = makeTurnState();
  const session = makeLiveSession('sess-thought-throttle', turn);
  const published: NativeChange[] = [];
  const publish = (change: NativeChange) => published.push(change);

  for (let i = 0; i < 2000; i++) {
    applyLiveSessionUpdate(
      session,
      {
        sessionId: session.nativeId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'msg-t1',
          content: { type: 'text', text: 'x' },
        },
      },
      'obs-1',
      publish,
      () => {},
    );
  }

  assert.ok(
    published.length < 50,
    `Expected >40x throttle reduction on 2000 thought chunks, got ${published.length}`,
  );
  const thoughtItem = turn.entries.find(
    (e) => e.kind === 'assistant' && e.item.kind === 'reasoning',
  );
  assert.ok(thoughtItem && thoughtItem.kind === 'assistant');
  assert.equal(thoughtItem.item.text.length, 2000, 'all thought chunks must accumulate lossless');

  const countBeforeMessage = published.length;
  applyLiveSessionUpdate(
    session,
    {
      sessionId: session.nativeId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg-a1',
        content: { type: 'text', text: 'Answer begins' },
      },
    },
    'obs-1',
    publish,
    () => {},
  );
  // Switching from buffered thought to assistant message must flush thought immediately before liveText.
  assert.ok(published.length >= countBeforeMessage + 1);
  assert.equal(published[countBeforeMessage]!.liveText, undefined);
  turn.resolveCompletion();
});

test('validation errors list allowed models/efforts and disconnect/startup errors give actionable hints without leaking stderr', async () => {
  const options: DshConfigOption[] = [
    {
      id: 'model',
      category: 'model',
      currentValue: '["deepseek","deepseek-chat"]',
      options: [
        { value: '["deepseek","deepseek-chat"]', name: 'DeepSeek Chat' },
        { value: '["deepseek","deepseek-reasoner"]', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'reasoning_effort',
      category: 'thought_level',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];

  assert.throws(
    () => resolveLiveSettingValues(options, { model: 'nonexistent-model' }, false),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /deepseek\/deepseek-chat/);
      assert.match(error.message, /deepseek\/deepseek-reasoner/);
      return true;
    },
  );

  assert.throws(
    () => resolveLiveSettingValues(options, { effort: 'extreme' }, false),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /low, medium, high/);
      return true;
    },
  );

  // Model with no effort options reports clear unsupported message.
  assert.throws(
    () => resolveLiveSettingValues([options[0]!], { effort: 'high' }, false),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /不支持配置思考深度/);
      return true;
    },
  );

  // Disconnect records exit code and recovery hint without raw stderr.
  const turn = makeTurnState();
  const session = makeLiveSession('sess-disconnect-ux', turn);
  disconnectAllLiveSessions([session], () => {}, 'exit_code:137');
  assert.ok(session.lastFailure);
  assert.match(session.lastFailure.detail, /退出码 137/);
  assert.match(session.lastFailure.detail, /重新发送消息将自动恢复会话/);

  // Startup crash reports safe exit code without leaking secret stderr token.
  const secretToken = 'SECRET_STDERR_SHOULD_NEVER_LEAK_9981';
  await assert.rejects(
    () =>
      DshAcpClient.connect({
        command: process.execPath,
        args: ['-e', `process.stderr.write(${JSON.stringify(secretToken)}); process.exit(42);`],
        env: process.env,
        handlers: {
          onUpdate: () => {},
          onPermissionRequest: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
          onDisconnect: () => {},
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /42/);
      assert.equal(error.message.includes(secretToken), false, 'raw stderr must never leak');
      return true;
    },
  );
});

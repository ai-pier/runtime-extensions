import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { NativeChange } from '@ai-pier/core';
import { resolveDshConfig } from '../src/config.ts';
import { createDshAdapter } from '../src/index.ts';
import type { LiveSessionState, LiveTurnState } from '../src/live-projection.ts';
import { applyLiveSessionUpdate } from '../src/live-updates.ts';
import { DshSessionManager } from '../src/session-manager.ts';
import { readSqliteFileIdentity } from '../src/storage-sqlite-tail.ts';
import {
  clearSqliteTailCacheForTests,
  getStorageCacheStatsForTests,
  listStoredSessions,
} from '../src/storage.ts';

function createBaseSqlite(sqlitePath: string): DatabaseSync {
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
  return db;
}

function writeCustomMockAcpScript(filePath: string): void {
  writeFileSync(
    filePath,
    `import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const mode = process.env.TEST_MOCK_MODE || 'normal';
const logFile = process.env.TEST_MOCK_LOG || '';
const genFile = process.env.TEST_MOCK_GEN_FILE || '';
let gen = 1;
if (genFile) {
  try {
    gen = Number(readFileSync(genFile, 'utf8').trim() || '0') + 1;
  } catch {
    gen = 1;
  }
  writeFileSync(genFile, String(gen));
}
const log = (line) => {
  if (logFile) appendFileSync(logFile, line + '\\n');
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const configOptions = [
  {
    id: 'model',
    category: 'model',
    currentValue: '["deepseek","deepseek-chat"]',
    options: [{ value: '["deepseek","deepseek-chat"]', name: 'DeepSeek Chat' }],
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-dsh-r1', version: '1.0.0' },
        agentCapabilities: {
          promptCapabilities: { image: process.env.TEST_MOCK_IMAGE === '1' },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    if (mode === 'fail_new') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'mock newSession failure' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { sessionId: 'dsh-r1-session-1', configOptions } });
    return;
  }
  if (method === 'session/resume') {
    log('resume:gen' + gen + ':' + params.sessionId);
    send({ jsonrpc: '2.0', id, result: { configOptions } });
    return;
  }
  if (method === 'session/prompt') {
    const hasImage = Array.isArray(params.prompt) && params.prompt.some((b) => b.type === 'image');
    log('prompt:gen' + gen + ':image=' + String(hasImage));
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-gen' + gen,
          content: { type: 'text', text: 'reply-from-gen-' + gen },
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/close') {
    if (mode === 'slow_close_and_late_events') {
      const targetSid = params.sessionId;
      setTimeout(() => {
        // Emit late update & late permission request while draining to test client isolation.
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: targetSid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'late-stale-msg-' + gen,
              content: { type: 'text', text: 'STALE_LEAK_GEN_' + gen },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: 9000 + gen,
          method: 'session/request_permission',
          params: {
            sessionId: targetSid,
            toolCall: { toolCallId: 'late-call-' + gen, name: 'bash' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        });
        setTimeout(() => {
          log('closed:gen' + gen);
          send({ jsonrpc: '2.0', id, result: {} });
        }, 120);
      }, 100);
      return;
    }
    log('closed:gen' + gen);
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
`,
    'utf8',
  );
}

test('P1-01: >50k truncated full cache never causes proseOnly to lose tail answer, terminal status, or updatedAt', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p1-01-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const db = createBaseSqlite(sqlitePath);
    const sid = 'sess-over-50k-prose';
    const t0 = Date.UTC(2026, 11, 29, 10, 0, 0);
    try {
      db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
        sid,
        JSON.stringify({ version: 4, id: sid, createdAt: t0, cwd: root }),
      );
      db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
        randomUUID(),
      );
      db.prepare(
        'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 60000)',
      ).run();
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, 0, 0, ?)',
      );
      db.exec('BEGIN');
      ins.run(0, 'turn/start', t0 + 1, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        t0 + 2,
        JSON.stringify({
          id: 'u-1',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'start' }],
        }),
      );
      const toolPayload = JSON.stringify({ turn: 1, callId: 'c', name: 'bash', arguments: '{}' });
      for (let seq = 2; seq <= 50_005; seq++) {
        ins.run(seq, 'tool/call', t0 + seq, toolPayload);
      }
      const tailTurnStart = t0 + 60_000;
      const tailAnswerTime = t0 + 60_010;
      const tailEndTime = t0 + 60_020;
      const tailNonProseTime = t0 + 60_500;
      ins.run(50_006, 'turn/start', tailTurnStart, JSON.stringify({ turn: 2 }));
      ins.run(
        50_007,
        'user/message',
        tailTurnStart + 1,
        JSON.stringify({
          id: 'u-2',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'tail question' }],
        }),
      );
      ins.run(
        50_008,
        'assistant/message',
        tailAnswerTime,
        JSON.stringify({
          turn: 2,
          message: { id: 'a-2', content: [{ type: 'text', text: 'Final answer beyond 50k' }] },
        }),
      );
      ins.run(
        50_009,
        'turn/end',
        tailEndTime,
        JSON.stringify({ turn: 2, reason: { kind: 'completed' } }),
      );
      // Trailing non-prose event after turn/end to verify updatedAt stays aligned between proseOnly and full read.
      ins.run(
        50_010,
        'tool/result',
        tailNonProseTime,
        JSON.stringify({ turn: 2, message: { toolCallId: 'c-tail', isError: false, content: [] } }),
      );
      db.exec('COMMIT');

      const adapter = createDshAdapter({ profile: root, env: {} });
      try {
        const coldProse = await adapter.read(sid, { proseOnly: true, bypassCache: true });
        const fullRead = await adapter.read(sid);
        const hotProse = await adapter.read(sid, { proseOnly: true, bypassCache: true });

        for (const view of [coldProse, hotProse]) {
          assert.ok(
            view.messages.some(
              (m) => m.role === 'assistant' && m.text === 'Final answer beyond 50k',
            ),
            'proseOnly must preserve tail assistant answer beyond 50,000 events',
          );
          const lastTurn = view.turns?.at(-1);
          assert.equal(lastTurn?.status, 'completed');
          assert.equal(lastTurn?.completedAt, new Date(tailEndTime).toISOString());
          assert.equal(
            view.session.updatedAt,
            fullRead.session.updatedAt,
            'proseOnly updatedAt must match full read updatedAt',
          );
        }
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

test('P1-02: idle reap preserves supportsImageInput/acceptsImages and allows direct image follow-up send', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p1-02-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const scriptPath = join(root, 'mock-image-acp.mjs');
  const logFile = join(root, 'acp.log');
  writeCustomMockAcpScript(scriptPath);

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [scriptPath],
    profile: join(root, 'dsh-home'),
    extraEnv: { TEST_MOCK_IMAGE: '1', TEST_MOCK_LOG: logFile },
    env: {},
    idleTimeoutMs: 100,
  });
  try {
    const receipt1 = await adapter.create!(cwd, 'first turn');
    assert.equal(adapter.supportsImageInput, true);
    // Wait for turn completion and idle subprocess reap.
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal(
      adapter.supportsImageInput,
      true,
      'supportsImageInput must remain true after idle reap',
    );
    const modelsAfterReap = await adapter.createModels!(cwd);
    assert.equal(
      modelsAfterReap.models[0]?.acceptsImages,
      true,
      'model acceptsImages must remain true after idle reap',
    );

    const receipt2 = await adapter.send(receipt1.nativeId, 'follow up with image', [
      { mediaType: 'image/png', data: 'iVBORw0KGgo=' },
    ]);
    assert.equal(receipt2.nativeId, receipt1.nativeId);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const logLines = readFileSync(logFile, 'utf8').trim().split('\n');
    assert.ok(logLines.some((l) => l.includes('resume:') && l.includes(receipt1.nativeId)));
    assert.ok(logLines.some((l) => l.includes('prompt:') && l.includes('image=true')));
  } finally {
    await adapter.close!();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-03: manager.close() awaits all multi-generation reaping clients and isolates late callbacks from retired clients', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p1-03-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const scriptPath = join(root, 'mock-reap-race.mjs');
  const logFile = join(root, 'race.log');
  const genFile = join(root, 'gen.txt');
  writeCustomMockAcpScript(scriptPath);

  const config = resolveDshConfig(
    {
      executable: process.execPath,
      args: [scriptPath],
      profile: join(root, 'dsh-home'),
      env: {
        TEST_MOCK_MODE: 'slow_close_and_late_events',
        TEST_MOCK_LOG: logFile,
        TEST_MOCK_GEN_FILE: genFile,
      },
    },
    {},
  );
  const manager = new DshSessionManager({
    config: { ...config, idleTimeoutMs: 60 },
    publish: () => {},
  });

  try {
    // Generation 1 completes and begins slow reap (takes ~220ms).
    const r1 = await manager.create(cwd, 'gen1 turn');
    const s = manager.getSession(r1.nativeId)!;
    await s.activeTurn?.completion;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(manager.hasActiveClient, false, 'gen1 should be reaping');

    // Immediately start Generation 2 while Generation 1 is still draining and emitting late events.
    await manager.send(r1.nativeId, cwd, s.title, 'gen2 turn');
    await s.activeTurn?.completion;
    // Wait for Generation 2 to also enter slow reap, then immediately call manager.close().
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(manager.hasActiveClient, false, 'gen2 should also be reaping');

    // Late events from gen1 must never have polluted gen2's messages or approvals.
    const allTexts = s.completedTurns.flatMap((t) =>
      t.entries.filter((e) => e.kind === 'assistant').map((e) => e.item.text),
    );
    assert.equal(
      allTexts.some((t) => t.includes('STALE_LEAK_GEN_')),
      false,
      'retired client late onUpdate must be ignored',
    );
    assert.equal(manager.inspectApprovals(r1.nativeId).length, 0);

    await manager.close();
    assert.ok(existsSync(logFile));
    const logs = readFileSync(logFile, 'utf8');
    assert.match(logs, /closed:gen1/, 'manager.close() must await generation 1 reap completion');
    assert.match(logs, /closed:gen2/, 'manager.close() must await generation 2 reap completion');
  } finally {
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-01: SQLite WAL signature includes ctimeNs and invalidates cache when only WAL ctime changes', () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p2-01-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const db = createBaseSqlite(sqlitePath);
    const t0 = Date.UTC(2026, 11, 29, 11, 0, 0);
    try {
      db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
        'sess-wal-ctime',
        JSON.stringify({ version: 4, id: 'sess-wal-ctime', createdAt: t0, cwd: root }),
      );
      db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
        randomUUID(),
      );
      db.prepare(
        'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 100)',
      ).run();
      db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, 0, ?, ?, NULL, NULL, 0, 0, ?)',
      ).run(
        'user/message',
        t0 + 10,
        JSON.stringify({
          id: 'u1',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'hi' }],
        }),
      );

      const cfg = resolveDshConfig({ profile: root }, {});
      assert.equal(listStoredSessions(cfg).length, 1);
      assert.equal(getStorageCacheStatsForTests().sqliteListMisses, 1);

      const walPath = `${sqlitePath}-wal`;
      const beforeId = readSqliteFileIdentity(sqlitePath);
      assert.ok(beforeId && beforeId.walSig !== 'none');
      const stBefore = statSync(walPath);

      // Keep identical inode, size, and mtime, while advancing ctime via chmodSync.
      const nextMode = (stBefore.mode & 0o777) === 0o600 ? 0o640 : 0o600;
      chmodSync(walPath, nextMode);
      utimesSync(walPath, stBefore.atime, stBefore.mtime);

      const afterId = readSqliteFileIdentity(sqlitePath);
      assert.ok(afterId);
      assert.notEqual(afterId.walSig, beforeId.walSig, 'walSig must capture ctimeNs change');

      assert.equal(listStoredSessions(cfg).length, 1);
      assert.equal(
        getStorageCacheStatsForTests().sqliteListMisses,
        2,
        'list cache must invalidate when only WAL ctimeNs changes',
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-02: mixed text -> thought stream flushes buffered text before emitting thought update', () => {
  const turn: LiveTurnState = {
    turnId: 'turn-1',
    turnNumber: 1,
    localAttemptId: 'a1',
    startedAt: new Date().toISOString(),
    userText: 'hi',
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
  const session: LiveSessionState = {
    nativeId: 'sess-mixed-order',
    cwd: '/tmp',
    title: 'mixed',
    updatedAt: new Date().toISOString(),
    recencyAt: new Date().toISOString(),
    activatedOnClient: true,
    busy: false,
    consumedColdTurnCount: 0,
    activeTurn: turn,
    completedTurns: [],
  };
  const published: NativeChange[] = [];
  const publish = (c: NativeChange) => published.push(c);

  applyLiveSessionUpdate(
    session,
    {
      sessionId: session.nativeId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'A' },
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
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'B' },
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
      update: {
        sessionUpdate: 'agent_thought_chunk',
        messageId: 't1',
        content: { type: 'text', text: 'C' },
      },
    },
    'obs-1',
    publish,
    () => {},
  );
  turn.resolveCompletion();

  // Expect: liveText('A'), flushed liveText('AB'), then thought notification (liveText === undefined).
  const idxAB = published.findIndex((p) => p.liveText?.text === 'AB');
  const idxThought = published.findIndex((p, i) => i > 0 && p.liveText === undefined);
  assert.ok(idxAB >= 1, 'buffered text AB must be flushed');
  assert.ok(idxThought > idxAB, 'thought update must be emitted strictly AFTER flushed text AB');
});

test('P2-03: newSession() failure still schedules idle reap so ACP subprocess is not leaked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p2-03-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const scriptPath = join(root, 'mock-fail-new.mjs');
  writeCustomMockAcpScript(scriptPath);

  const config = resolveDshConfig(
    {
      executable: process.execPath,
      args: [scriptPath],
      profile: join(root, 'dsh-home'),
      env: { TEST_MOCK_MODE: 'fail_new' },
    },
    {},
  );
  const manager = new DshSessionManager({
    config: { ...config, idleTimeoutMs: 80 },
    publish: () => {},
  });
  try {
    await assert.rejects(() => manager.create(cwd, 'hello'), /mock newSession failure/);
    assert.equal(manager.hasActiveClient, true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      manager.hasActiveClient,
      false,
      'idle reaper must reclaim ACP subprocess after newSession() error',
    );
  } finally {
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-04 & Extra: read/readToolBody clone cached objects and lookup() recencyAt matches read()', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-r1-p2-04-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const db = createBaseSqlite(sqlitePath);
    const sid = 'sess-clone-and-recency';
    const t0 = Date.UTC(2026, 11, 29, 12, 0, 0);
    const turnStartMs = t0 + 1_000;
    const titleUpdateMs = t0 + 90_000;
    try {
      db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
        sid,
        JSON.stringify({ version: 4, id: sid, createdAt: t0, cwd: root }),
      );
      db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
        randomUUID(),
      );
      db.prepare(
        'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 100)',
      ).run();
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, 0, 0, ?)',
      );
      ins.run(0, 'turn/start', turnStartMs, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        turnStartMs + 10,
        JSON.stringify({
          id: 'u-1',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'original prompt' }],
        }),
      );
      ins.run(
        2,
        'tool/call',
        turnStartMs + 20,
        JSON.stringify({
          turn: 1,
          callId: 'c-1',
          name: 'bash',
          arguments: JSON.stringify({ command: 'echo ok', nested: { k: 'v1' } }),
        }),
      );
      ins.run(
        3,
        'turn/end',
        turnStartMs + 30,
        JSON.stringify({ turn: 1, reason: { kind: 'completed' } }),
      );
      ins.run(4, 'session/title', titleUpdateMs, JSON.stringify({ title: 'Renamed Later' }));

      const adapter = createDshAdapter({ profile: root, env: {} });
      try {
        // Extra: lookup().recencyAt must match read().session.recencyAt (and stay earlier than titleUpdateMs).
        const lookedUp = await adapter.lookup(sid);
        const detail1 = await adapter.read(sid);
        assert.equal(lookedUp.recencyAt, detail1.session.recencyAt);
        assert.equal(lookedUp.recencyAt, new Date(turnStartMs + 10).toISOString());
        assert.equal(lookedUp.updatedAt, new Date(titleUpdateMs).toISOString());

        // P2-04: mutating returned message/presentation/toolBody must never poison cached snapshot.
        const mutableUser = detail1.messages.find((m) => m.role === 'user') as { text: string };
        mutableUser.text = 'MUTATED_USER_TEXT';
        const mutableTool = detail1.messages.find((m) => m.presentation?.kind === 'tool');
        assert.ok(mutableTool && mutableTool.presentation?.kind === 'tool');
        const toolInput = mutableTool.presentation.input as { nested: { k: string } };
        toolInput.nested.k = 'MUTATED_INPUT';

        const onDemand = await adapter.read(sid, { toolBodies: 'on-demand' });
        const compactTool = onDemand.messages.find((m) => m.presentation?.kind === 'tool');
        assert.ok(compactTool?.presentation?.kind === 'tool' && compactTool.presentation.bodyRef);
        const body1 = await adapter.readToolBody!(sid, compactTool.presentation.bodyRef);
        (body1.body.input as { nested: { k: string } }).nested.k = 'MUTATED_TOOL_BODY';

        const detail2 = await adapter.read(sid);
        assert.equal(
          detail2.messages.find((m) => m.role === 'user')?.text,
          'original prompt',
          'mutating read() messages must not corrupt cached snapshot',
        );
        const tool2 = detail2.messages.find((m) => m.presentation?.kind === 'tool');
        assert.ok(tool2 && tool2.presentation?.kind === 'tool');
        assert.equal(
          (tool2.presentation.input as { nested: { k: string } }).nested.k,
          'v1',
          'mutating nested presentation.input must not corrupt cached snapshot',
        );
        const body2 = await adapter.readToolBody!(sid, compactTool.presentation.bodyRef);
        assert.equal(
          (body2.body.input as { nested: { k: string } }).nested.k,
          'v1',
          'mutating readToolBody() result must not corrupt cached tool body',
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

test('R2-01A: cold lookup(), read(), and hot lookup() agree on recencyAt even when >5 context user/message rows follow the real user prompt', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-r2-01a-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const db = createBaseSqlite(sqlitePath);
    const sid = 'sess-r2-01a-ctx';
    const t0 = Date.UTC(2026, 11, 29, 13, 0, 0);
    const turnStartMs = t0;
    const realUserMs = t0 + 1;
    try {
      db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
        sid,
        JSON.stringify({ version: 4, id: sid, createdAt: t0, cwd: root }),
      );
      db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
        randomUUID(),
      );
      db.prepare(
        'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 100)',
      ).run();
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, 0, 0, ?)',
      );
      ins.run(0, 'turn/start', turnStartMs, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        realUserMs,
        JSON.stringify({
          id: 'u-real',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Real prompt' }],
        }),
      );
      // 5 trailing context-sourced user/message events after the real user message.
      for (let i = 0; i < 5; i++) {
        ins.run(
          2 + i,
          'user/message',
          realUserMs + 1 + i,
          JSON.stringify({
            id: `u-ctx-${i}`,
            source: { kind: 'context' },
            content: [{ type: 'text', text: `Injected context ${i}` }],
          }),
        );
      }
      ins.run(
        7,
        'turn/end',
        realUserMs + 10,
        JSON.stringify({ turn: 1, reason: { kind: 'completed' } }),
      );

      const adapter = createDshAdapter({ profile: root, env: {} });
      try {
        const expected = new Date(realUserMs).toISOString();
        const coldLookup = await adapter.lookup(sid);
        const fullRead = await adapter.read(sid);
        const hotLookup = await adapter.lookup(sid);

        assert.equal(
          coldLookup.recencyAt,
          expected,
          'cold lookup must not be truncated by LIMIT 5',
        );
        assert.equal(fullRead.session.recencyAt, expected);
        assert.equal(hotLookup.recencyAt, expected);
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

test('R2-01B: >50k truncated session keeps recencyAt identical across cold lookup, full read, hot lookup, and proseOnly', async () => {
  clearSqliteTailCacheForTests();
  const root = mkdtempSync(join(tmpdir(), 'dsh-r2-01b-'));
  try {
    const segDir = join(root, 'sessions', '.segments');
    mkdirSync(segDir, { recursive: true });
    const sqlitePath = join(segDir, 'sessions.sqlite');
    const db = createBaseSqlite(sqlitePath);
    const sid = 'sess-r2-01b-50k';
    const t0 = Date.UTC(2026, 11, 29, 23, 20, 0);
    const tailTurnStartMs = t0 + 50_002;
    const tailUserMs = t0 + 50_003;
    try {
      db.prepare('INSERT INTO sessions (session_id, header, head_segment_id) VALUES (?, ?, 1)').run(
        sid,
        JSON.stringify({ version: 4, id: sid, createdAt: t0, cwd: root }),
      );
      db.prepare('INSERT INTO segments (segment_id, segment_uuid, base_seq) VALUES (1, ?, 0)').run(
        randomUUID(),
      );
      db.prepare(
        'INSERT INTO segment_paths (segment_id, member_id, end_seq) VALUES (1, 1, 60000)',
      ).run();
      const ins = db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, NULL, NULL, 0, 0, ?)',
      );
      db.exec('BEGIN');
      ins.run(0, 'turn/start', t0, JSON.stringify({ turn: 1 }));
      ins.run(
        1,
        'user/message',
        t0 + 1,
        JSON.stringify({
          id: 'u-1',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'early' }],
        }),
      );
      const toolPayload = JSON.stringify({ turn: 1, callId: 'c', name: 'bash', arguments: '{}' });
      for (let seq = 2; seq <= 50_005; seq++) {
        ins.run(seq, 'tool/call', t0 + seq, toolPayload);
      }
      ins.run(50_006, 'turn/start', tailTurnStartMs, JSON.stringify({ turn: 2 }));
      ins.run(
        50_007,
        'user/message',
        tailUserMs,
        JSON.stringify({
          id: 'u-2',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'latest user' }],
        }),
      );
      ins.run(
        50_008,
        'turn/end',
        tailUserMs + 10,
        JSON.stringify({ turn: 2, reason: { kind: 'completed' } }),
      );
      db.exec('COMMIT');

      const adapter = createDshAdapter({ profile: root, env: {} });
      try {
        const expected = new Date(tailUserMs).toISOString();
        const coldLookup = await adapter.lookup(sid);
        const fullRead = await adapter.read(sid);
        const hotLookup = await adapter.lookup(sid);
        const proseRead = await adapter.read(sid, { proseOnly: true, bypassCache: true });

        assert.equal(coldLookup.recencyAt, expected);
        assert.equal(fullRead.session.recencyAt, expected);
        assert.equal(
          hotLookup.recencyAt,
          expected,
          'hot lookup after truncated full read must not regress recencyAt',
        );
        assert.equal(proseRead.session.recencyAt, expected);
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

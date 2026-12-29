import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DshAcpClient } from '../src/acp-client.ts';
import { createDshAdapter } from '../src/index.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

function createSqliteWithSessions(
  sqlitePath: string,
  entries: Array<{
    sessionId: string;
    cwd: string;
    events: Array<{ seq: number; type: string; time: number; data: unknown; surfaceOp?: string }>;
  }>,
): void {
  const db = new DatabaseSync(sqlitePath);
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
    `);
    const insSeg = db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (?, ?, NULL, 0)',
    );
    const insSess = db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, 0)',
    );
    const insEv = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)',
    );
    entries.forEach((entry, index) => {
      const segId = index + 1;
      insSeg.run(segId, randomUUID());
      insSess.run(
        entry.sessionId,
        JSON.stringify({
          version: 4,
          id: entry.sessionId,
          createdAt: entry.events[0]?.time ?? Date.now(),
          cwd: entry.cwd,
          isSeeded: false,
        }),
        segId,
      );
      for (const ev of entry.events) {
        insEv.run(segId, ev.seq, ev.type, ev.time, ev.surfaceOp ?? null, JSON.stringify(ev.data));
      }
    });
  } finally {
    db.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (v: T) => boolean,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

test('P1-03 & P2-2: cold/live reconciliation avoids duplicate running user message, preserves unpersisted second turn, and retains interrupted terminal state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-reconcile-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const segDir = join(dshHome, 'sessions', '.segments');
  const sqlitePath = join(segDir, 'sessions.sqlite');
  await mkdir(workDir, { recursive: true });
  await mkdir(segDir, { recursive: true });

  const sessionId = 'dsh-reconcile-1';
  const t0 = Date.UTC(2026, 11, 29, 13, 0, 0);
  createSqliteWithSessions(sqlitePath, [
    {
      sessionId,
      cwd: workDir,
      events: [
        { seq: 0, type: 'turn/start', time: t0, data: { turn: 1 } },
        {
          seq: 1,
          type: 'user/message',
          time: t0 + 10,
          surfaceOp: 'append',
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Turn 1 cold' }],
          },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: t0 + 20,
          surfaceOp: 'append',
          data: {
            turn: 1,
            step: 1,
            message: {
              id: 'a1',
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
              content: [{ type: 'text', text: 'Answer 1 cold' }],
            },
            stream: [],
          },
        },
        {
          seq: 3,
          type: 'turn/end',
          time: t0 + 30,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ],
    },
  ]);

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    // Case 1: Running live turn whose user/message is ALREADY written to SQLite (no turn/end yet).
    const slowReceipt = await adapter.send(
      sessionId,
      'Running persisted user [SLOW]',
      [],
      undefined,
      {
        requestId: 'req-running-persisted',
      },
    );
    const beforePersist = await waitFor(
      () => adapter.read(sessionId),
      (d) => Boolean(d.interruptibleTurnId),
    );
    const stableInterruptId = beforePersist.interruptibleTurnId!;
    assert.equal(stableInterruptId, slowReceipt.turnId);
    assert.equal(stableInterruptId, 'turn-2');
    // Simulate DSH persisting turn 2 start + user/message mid-turn before turn/end.
    const db1 = new DatabaseSync(sqlitePath);
    try {
      const ins = db1.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, ?, NULL, NULL, 0, ?)',
      );
      ins.run(4, 'turn/start', t0 + 100, null, JSON.stringify({ turn: 2 }));
      ins.run(
        5,
        'user/message',
        t0 + 110,
        'append',
        JSON.stringify({
          id: 'u2',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Running persisted user [SLOW]' }],
        }),
      );
    } finally {
      db1.close();
    }

    const midDetail = await adapter.read(sessionId);
    const matchingUsers = midDetail.messages.filter(
      (m) => m.role === 'user' && m.text === 'Running persisted user [SLOW]',
    );
    assert.equal(
      matchingUsers.length,
      1,
      'running user prompt persisted in SQLite must not duplicate',
    );
    assert.equal(
      midDetail.interruptibleTurnId,
      stableInterruptId,
      'interruptibleTurnId must stay stable before and after mid-turn SQLite persistence',
    );

    // Case 3: Cancel turn using the pre-persistence interruptibleTurnId while cold storage still lacks turn/end.
    await adapter.interrupt!(sessionId, stableInterruptId);

    const afterInterrupt = await adapter.read(sessionId);
    assert.equal(afterInterrupt.session.activity?.state, 'interrupted');
    const turn2Summary = afterInterrupt.turns?.find((t) => t.id === 'turn-2');
    assert.equal(turn2Summary?.status, 'interrupted');

    // Persist turn 2 end in SQLite so turn 2 is now fully durable.
    const db2 = new DatabaseSync(sqlitePath);
    try {
      db2
        .prepare(
          'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, 6, ?, ?, NULL, NULL, NULL, 0, ?)',
        )
        .run('turn/end', t0 + 150, JSON.stringify({ turn: 2, reason: { kind: 'interrupted' } }));
    } finally {
      db2.close();
    }

    // Case 2: Two consecutive live turns with IDENTICAL user text (different requestIds) where ONLY the first
    // is persisted to SQLite -> repeated reads (3x) must NEVER re-consume turn 1 and drop turn 2!
    await adapter.send(sessionId, 'continue', [], undefined, { requestId: 'req-same-1' });
    await waitFor(
      () => adapter.read(sessionId),
      (d) => d.session.activity?.state === 'idle' && d.turns?.length === 3,
    );
    await adapter.send(sessionId, 'continue', [], undefined, { requestId: 'req-same-2' });
    await waitFor(
      () => adapter.read(sessionId),
      (d) => d.session.activity?.state === 'idle' && d.turns?.length === 4,
    );

    const db3 = new DatabaseSync(sqlitePath);
    try {
      const ins = db3.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, ?, NULL, NULL, 0, ?)',
      );
      ins.run(7, 'turn/start', t0 + 200, null, JSON.stringify({ turn: 3 }));
      ins.run(
        8,
        'user/message',
        t0 + 210,
        'append',
        JSON.stringify({
          id: 'u3',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'continue' }],
        }),
      );
      ins.run(
        9,
        'assistant/message',
        t0 + 220,
        'append',
        JSON.stringify({
          turn: 3,
          step: 1,
          message: {
            id: 'a3',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'Persisted continue answer 1' }],
          },
          stream: [],
        }),
      );
      ins.run(
        10,
        'turn/end',
        t0 + 230,
        null,
        JSON.stringify({ turn: 3, reason: { kind: 'completed' } }),
      );
    } finally {
      db3.close();
    }

    for (let readPass = 1; readPass <= 3; readPass++) {
      const repeated = await adapter.read(sessionId);
      const continueUsers = repeated.messages.filter(
        (m) => m.role === 'user' && m.text === 'continue',
      );
      assert.equal(
        continueUsers.length,
        2,
        `read #${readPass}: both identical-text turns must be preserved after pruning turn 1`,
      );
      assert.ok(
        repeated.messages.some(
          (m) => m.role === 'assistant' && m.text === 'Persisted continue answer 1',
        ),
      );
      assert.ok(
        repeated.messages.some((m) => m.role === 'assistant' && m.text.includes('continue')),
      );
    }
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('P1-04: synchronous interrupt inside turn.started, interrupt timeout rejects cleanly without locking session, and RPC timeout leaves zero pending/timers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-cancel-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  // Part A: Interrupt fired synchronously inside turn.started observer.
  const adapter1 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  let earlyInterruptPromise: Promise<void> | undefined;
  const stopObserve = await adapter1.observe!((hint) => {
    if (hint.transition?.type === 'turn.started' && !earlyInterruptPromise) {
      earlyInterruptPromise = adapter1.interrupt!(hint.nativeId, hint.transition.turnId);
    }
  });
  try {
    const created = await adapter1.create!(workDir, 'Immediate cancel [SLOW]');
    assert.ok(earlyInterruptPromise, 'turn.started observer must trigger interrupt');
    await earlyInterruptPromise;
    const detail = await adapter1.read(created.nativeId);
    assert.equal(detail.turns?.[0]?.status, 'interrupted');
  } finally {
    stopObserve();
    await adapter1.close?.();
  }

  // Part B: Hung subprocess ignoring session/cancel -> interrupt() rejects 504 interrupt_timeout and frees session lock.
  const adapter2 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    interruptTimeoutMs: 180,
  });
  try {
    const first = await adapter2.create!(workDir, 'Warmup ok');
    await waitFor(
      () => adapter2.read(first.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    const hungReceipt = await adapter2.send(
      first.nativeId,
      'Hang forever [IGNORE_CANCEL]',
      [],
      undefined,
      {
        requestId: 'req-hang',
      },
    );
    const running = await waitFor(
      () => adapter2.read(first.nativeId),
      (d) => Boolean(d.interruptibleTurnId),
    );
    assert.equal(running.interruptibleTurnId, hungReceipt.turnId);
    await assert.rejects(() => adapter2.interrupt!(first.nativeId, running.interruptibleTurnId!), {
      code: 'interrupt_timeout',
      status: 504,
    });

    // Session must NOT be permanently wedged on 409 session_in_use; next send reconnects cleanly!
    const recovered = await adapter2.send(
      first.nativeId,
      'Recovered after timeout',
      [],
      undefined,
      {
        requestId: 'req-recovered',
      },
    );
    assert.equal(recovered.nativeId, first.nativeId);
    await waitFor(
      () => adapter2.read(first.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
  } finally {
    await adapter2.close?.();
  }

  // Part C: Direct RPC timeout cleans both pending map and active timers to zero.
  const client = await DshAcpClient.connect({
    command: process.execPath,
    args: [mockScript],
    env: { ...process.env, DSH_HOME: dshHome },
    cwd: workDir,
    requestTimeoutMs: 100,
    handlers: {
      onUpdate: () => {},
      onPermissionRequest: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      onDisconnect: () => {},
    },
  });
  try {
    await assert.rejects(() => client.request('mock/hang', {}, z.unknown()), {
      code: 'request_timeout',
      status: 504,
    });
    assert.equal(client.pendingRequestCount, 0);
    assert.equal(client.activeTimerCount, 0);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('P1-07, P2-3 & P1-09: model catalog isolation across sessions, concurrent replyModels+send single-flight resume, zero probe pollution, and resume with legacy working-directory/change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-isolation-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const segDir = join(dshHome, 'sessions', '.segments');
  const recordFile = join(root, 'record.json');
  await mkdir(workDir, { recursive: true });
  await mkdir(segDir, { recursive: true });

  const t0 = Date.UTC(2026, 11, 29, 14, 0, 0);
  createSqliteWithSessions(join(segDir, 'sessions.sqlite'), [
    {
      sessionId: 'dsh-cold-b',
      cwd: workDir,
      events: [
        {
          seq: 0,
          type: 'working-directory/change',
          time: t0,
          data: { cwd: '/nonexistent/legacy' },
        },
        { seq: 1, type: 'turn/start', time: t0 + 10, data: { turn: 1 } },
        {
          seq: 2,
          type: 'user/message',
          time: t0 + 20,
          surfaceOp: 'append',
          data: {
            id: 'cb-u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Cold session B' }],
          },
        },
        {
          seq: 3,
          type: 'turn/end',
          time: t0 + 30,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ],
    },
  ]);

  // P2-3: createModels uses an isolated temporary DSH_HOME so MOCK_DSH_PERSIST_NEW never writes to real dshHome.
  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: { MOCK_DSH_RECORD_FILE: recordFile, MOCK_DSH_PERSIST_NEW: '1' },
  });
  try {
    const probed = await adapter.createModels!(workDir);
    assert.ok(probed.models.length >= 2);
    // Verify MOCK_DSH_PERSIST_NEW wrote only inside the isolated probe temp home, NEVER into user's real $DSH_HOME!
    assert.deepEqual((await readdir(segDir)).sort(), ['sessions.sqlite']);
    assert.equal(existsSync(recordFile), true);

    // Session A switches to deepseek-reasoner + high.
    const sessA = await adapter.create!(
      workDir,
      'Session A prompt',
      [],
      { model: 'deepseek-official/deepseek-reasoner', effort: 'high' },
      { requestId: 'req-a' },
    );
    const modelsA = await adapter.replyModels!(sessA.nativeId);
    assert.deepEqual(modelsA.current, {
      model: 'deepseek-official/deepseek-reasoner',
      effort: 'high',
    });

    // Concurrently call replyModels(B) + send(B): single-flight resume must happen exactly once (no session_in_use),
    // and B's current model must remain its own default (NOT leaked from Session A), while ignoring legacy working-directory/change!
    const [modelsB, receiptB] = await Promise.all([
      adapter.replyModels!('dsh-cold-b'),
      adapter.send('dsh-cold-b', 'Concurrent send on B', [], undefined, { requestId: 'req-b' }),
    ]);
    assert.equal(receiptB.nativeId, 'dsh-cold-b');
    assert.deepEqual(modelsB.current, {
      model: 'deepseek-official/deepseek-v4-flash',
      effort: 'medium',
    });

    const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
      resumedSessions: Array<{ sessionId: string }>;
    };
    const bResumes = record.resumedSessions.filter((r) => r.sessionId === 'dsh-cold-b');
    assert.equal(
      bResumes.length,
      1,
      'concurrent replyModels + send must single-flight session/resume',
    );
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('P1-08 & P1-10: allow_always never projected, raw stderr never leaked on disconnect, and invalid nativeId rejected on session/new', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-security-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  // P1-08a: Even if server advertises allow_always, only accept/decline are projected and 'always' fails closed.
  const adapter1 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  try {
    const created = await adapter1.create!(workDir, 'Warmup');
    await waitFor(
      () => adapter1.read(created.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    await adapter1.send(created.nativeId, 'Check [APPROVE] [ALLOW_ALWAYS]', [], undefined, {
      requestId: 'req-always',
    });
    const cards = await waitFor(
      () => adapter1.inspectApprovals!(created.nativeId),
      (list) => list.length === 1,
    );
    assert.deepEqual(cards[0]!.choices, ['accept', 'decline']);
    await assert.rejects(
      () => adapter1.decideApproval!(created.nativeId, cards[0]!.key, 'always'),
      {
        code: 'approval_choice_unsupported',
        status: 409,
      },
    );
    await adapter1.decideApproval!(created.nativeId, cards[0]!.key, 'accept');
    await waitFor(
      () => adapter1.read(created.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );

    // P1-08b: Subprocess crash after writing sensitive stderr must NOT leak stderr into failure detail.
    await adapter1.send(created.nativeId, 'Trigger [EMIT_STDERR_CRASH]', [], undefined, {
      requestId: 'req-stderr',
    });
    const failedDetail = await waitFor(
      () => adapter1.read(created.nativeId),
      (d) => d.session.activity?.state === 'failed' && Boolean(d.lastFailure),
    );
    assert.ok(failedDetail.lastFailure);
    assert.equal(failedDetail.lastFailure.detail.includes('SECRET_STDERR_MARKER_999'), false);
  } finally {
    await adapter1.close?.();
  }

  // P1-10: Invalid nativeId returned by session/new fails closed immediately at create() boundary,
  // and pierMcpAccess() rejects invalid nativeIds before reaching the injected MCP provider.
  let mcpAccessCalls = 0;
  const adapter2 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: { MOCK_DSH_BAD_SESSION_ID: 'foo.bar' },
    mcp: {
      servers: () => ({}),
      remember: () => {},
      access: () => {
        mcpAccessCalls++;
        return 'read';
      },
    },
  });
  try {
    assert.throws(() => adapter2.pierMcpAccess!('foo.bar'), {
      code: 'invalid_native_id',
      status: 400,
    });
    assert.throws(() => adapter2.pierMcpAccess!('../escape'), {
      code: 'invalid_native_id',
      status: 400,
    });
    assert.equal(mcpAccessCalls, 0, 'invalid nativeId must never reach mcp.access');
    assert.equal(adapter2.pierMcpAccess!('valid-session-1'), 'read');
    assert.equal(mcpAccessCalls, 1);

    await assert.rejects(() => adapter2.create!(workDir, 'Bad id test'), {
      code: 'invalid_native_id',
      status: 502,
    });
  } finally {
    await adapter2.close?.();
  }

  // P1-07: Explicit serviceTier values ('fast', '', null, false) fail closed with 409 upfront
  // on both create() and send() with ZERO side effects (0 session/new, 0 session/resume, 0 session/prompt,
  // and unchanged list() both before and after ACP connection is established).
  const tierHome = join(root, 'dsh-tier-home');
  const tierSegDir = join(tierHome, 'sessions', '.segments');
  const tierRecordFile = join(root, 'tier-record.json');
  await mkdir(tierSegDir, { recursive: true });
  const coldTierId = 'dsh-cold-tier-1';
  createSqliteWithSessions(join(tierSegDir, 'sessions.sqlite'), [
    {
      sessionId: coldTierId,
      cwd: workDir,
      events: [
        { seq: 0, type: 'turn/start', time: Date.UTC(2026, 11, 29, 16, 0, 0), data: { turn: 1 } },
        {
          seq: 1,
          type: 'user/message',
          time: Date.UTC(2026, 11, 29, 16, 0, 10),
          surfaceOp: 'append',
          data: {
            id: 'tier-u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Cold tier baseline' }],
          },
        },
        {
          seq: 2,
          type: 'turn/end',
          time: Date.UTC(2026, 11, 29, 16, 0, 20),
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ],
    },
  ]);

  const adapter3 = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: tierHome,
    extraEnv: { MOCK_DSH_RECORD_FILE: tierRecordFile },
  });
  try {
    const unsupportedTiers: unknown[] = ['fast', '', null, false];
    const listBeforeColdRejects = (await adapter3.list()).map((s) => s.nativeId).sort();
    assert.deepEqual(listBeforeColdRejects, [coldTierId]);

    // 8 rejections while cold (4 create + 4 send on cold session): zero ACP subprocess / RPC side effects.
    for (const tier of unsupportedTiers) {
      await assert.rejects(
        () =>
          adapter3.create!(workDir, 'Tier create rejected', [], {
            serviceTier: tier,
          } as Parameters<NonNullable<typeof adapter3.create>>[3]),
        { code: 'reply_settings_unavailable', status: 409 },
      );
      await assert.rejects(
        () =>
          adapter3.send(
            coldTierId,
            'Tier cold send rejected',
            [],
            { serviceTier: tier } as Parameters<typeof adapter3.send>[3],
            { requestId: `req-cold-tier-${String(tier)}` },
          ),
        { code: 'reply_settings_unavailable', status: 409 },
      );
    }
    assert.equal(
      existsSync(tierRecordFile),
      false,
      'static settings rejection must occur before spawning ACP subprocess or issuing session/new / session/resume',
    );
    assert.deepEqual((await adapter3.list()).map((s) => s.nativeId).sort(), listBeforeColdRejects);

    // Establish live connection with valid undefined serviceTier, then verify 8 more rejections add 0 RPCs & 0 sessions.
    const okCreated = await adapter3.create!(workDir, 'Allowed undefined tier', [], {
      serviceTier: undefined,
    } as Parameters<NonNullable<typeof adapter3.create>>[3]);
    await waitFor(
      () => adapter3.read(okCreated.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    const listAfterValidCreate = (await adapter3.list()).map((s) => s.nativeId).sort();
    const recordBaseline = JSON.parse(await readFile(tierRecordFile, 'utf8')) as {
      newSessions: unknown[];
      resumedSessions: unknown[];
      prompts: unknown[];
    };
    assert.equal(recordBaseline.newSessions.length, 1);
    assert.equal(recordBaseline.resumedSessions.length, 0);
    assert.equal(recordBaseline.prompts.length, 1);

    for (const tier of unsupportedTiers) {
      await assert.rejects(
        () =>
          adapter3.create!(workDir, 'Live tier create rejected', [], {
            serviceTier: tier,
          } as Parameters<NonNullable<typeof adapter3.create>>[3]),
        { code: 'reply_settings_unavailable', status: 409 },
      );
      await assert.rejects(
        () =>
          adapter3.send(
            okCreated.nativeId,
            'Live tier send rejected',
            [],
            { serviceTier: tier } as Parameters<typeof adapter3.send>[3],
            { requestId: `req-live-tier-${String(tier)}` },
          ),
        { code: 'reply_settings_unavailable', status: 409 },
      );
    }

    const recordAfterRejects = JSON.parse(await readFile(tierRecordFile, 'utf8')) as {
      newSessions: unknown[];
      resumedSessions: unknown[];
      prompts: unknown[];
    };
    assert.equal(
      recordAfterRejects.newSessions.length,
      1,
      'rejected create must send 0 session/new',
    );
    assert.equal(
      recordAfterRejects.resumedSessions.length,
      0,
      'rejected send must send 0 session/resume',
    );
    assert.equal(recordAfterRejects.prompts.length, 1, 'rejected calls must send 0 session/prompt');
    assert.deepEqual(
      (await adapter3.list()).map((s) => s.nativeId).sort(),
      listAfterValidCreate,
      'rejected calls must leave list() completely unchanged',
    );
  } finally {
    await adapter3.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

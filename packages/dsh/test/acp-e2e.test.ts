import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  NativeChange,
  NativeStreamUpdate,
  PierMcpAccess,
  SessionMcpProvider,
} from '@ai-pier/core';
import { createDshAdapter } from '../src/index.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

function createMockMcpProvider(): SessionMcpProvider {
  const remembered = new Map<string, PierMcpAccess>();
  return {
    servers(access, scope) {
      return {
        pier: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: {
            PIER_ACCESS: access,
            ...(scope?.requestId ? { PIER_REQ: scope.requestId } : {}),
            ...(scope?.nativeId ? { PIER_NATIVE: scope.nativeId } : {}),
          },
        },
      };
    },
    remember(nativeId, access) {
      remembered.set(nativeId, access);
    },
    access(nativeId) {
      return remembered.get(nativeId);
    },
  };
}

function seedColdSqliteSession(sqlitePath: string, sessionId: string, cwd: string) {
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
    const t0 = Date.UTC(2026, 11, 29, 7, 0, 0);
    db.prepare(
      'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (1, ?, NULL, 0)',
    ).run(randomUUID());
    db.prepare(
      'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, 1, 0)',
    ).run(
      sessionId,
      JSON.stringify({ version: 4, id: sessionId, createdAt: t0, cwd, isSeeded: false }),
    );
    const ins = db.prepare(
      'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, ?, ?, ?, ?, NULL, NULL, 0, ?)',
    );
    ins.run(0, 'turn/start', t0 + 10, null, JSON.stringify({ turn: 1 }));
    ins.run(
      1,
      'user/message',
      t0 + 20,
      'append',
      JSON.stringify({
        id: 'cold-u-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Persisted turn 1' }],
      }),
    );
    ins.run(
      2,
      'assistant/message',
      t0 + 30,
      'append',
      JSON.stringify({
        turn: 1,
        step: 1,
        message: {
          id: 'cold-a-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          content: [{ type: 'text', text: 'Persisted answer 1' }],
        },
        stream: [],
      }),
    );
    ins.run(
      3,
      'turn/end',
      t0 + 40,
      null,
      JSON.stringify({ turn: 1, reason: { kind: 'completed' } }),
    );
  } finally {
    db.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (v: T) => boolean,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ESRCH') return false;
    throw error;
  }
}

test('E2E ACP lifecycle: create + Pier MCP + model/effort + stream + approvals + interrupt + resume splice + zero orphan close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-e2e-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const recordFile = join(root, 'mock-record.json');
  await mkdir(workDir, { recursive: true });
  await mkdir(join(dshHome, 'sessions', '.segments'), { recursive: true });

  const coldSessionId = 'dsh-cold-resume-1';
  seedColdSqliteSession(
    join(dshHome, 'sessions', '.segments', 'sessions.sqlite'),
    coldSessionId,
    workDir,
  );

  const mcp = createMockMcpProvider();
  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
    extraEnv: { MOCK_DSH_RECORD_FILE: recordFile },
    mcp,
  });

  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((hint) => changes.push(hint));
  let childPid: number | undefined;

  try {
    assert.equal(adapter.supportsPierMcp, true);

    // 1. Lazy startup: cold list must not launch mock ACP child process yet.
    const coldList = await adapter.list();
    assert.equal(coldList.length, 1);
    assert.equal(coldList[0]!.nativeId, coldSessionId);
    await assert.rejects(() => readFile(recordFile, 'utf8'));

    // 2. createModels probes configOptions and closes the temporary probe session.
    const models = await adapter.createModels!(workDir);
    assert.ok(models.models.some((m) => m.id === 'deepseek-official/deepseek-reasoner'));
    assert.ok(models.models[0]!.efforts.some((e) => e.id === 'high'));
    assert.equal(models.controls?.model, true);
    assert.equal(models.controls?.effort, true);

    // 3. create() with Pier MCP injection + model/effort selection + non-blocking Receipt + liveText streaming.
    const streamUpdates: NativeStreamUpdate[] = [];
    const createdReceipt = await adapter.create!(
      workDir,
      'Hello DSH ACP',
      [],
      { model: 'deepseek-official/deepseek-reasoner', effort: 'high' },
      {
        pierMcp: 'read-write',
        requestId: 'req-create-1',
        onStream: (_nativeId, update) => streamUpdates.push(update),
      },
    );
    assert.ok(createdReceipt.nativeId.startsWith('dsh-live-'));
    assert.equal(createdReceipt.clientMessageId, 'req-create-1');
    assert.equal(createdReceipt.turnId, 'turn-1');
    assert.equal(adapter.pierMcpAccess!(createdReceipt.nativeId), 'read-write');

    const createdDetail = await waitFor(
      () => adapter.read(createdReceipt.nativeId),
      (d) =>
        d.session.activity?.state === 'idle' &&
        d.messages.some(
          (m) =>
            m.role === 'assistant' &&
            m.phase === 'final_answer' &&
            m.text.includes('Hello DSH ACP'),
        ),
    );
    // DSH streams exclusively via turn-anchored liveText (zero synthetic submission onStream rows).
    assert.equal(streamUpdates.length, 0);
    assert.ok(
      changes.some(
        (c) =>
          c.nativeId === createdReceipt.nativeId &&
          c.liveText?.turnId === 'turn-1' &&
          c.liveText.text.includes('Hello DSH ACP'),
      ),
    );

    const recordAfterCreate = JSON.parse(await readFile(recordFile, 'utf8')) as {
      pid: number;
      newSessions: Array<{ sessionId: string; mcpServers: Array<Record<string, unknown>> }>;
      configMutations: Array<{ configId: string; value: string }>;
    };
    childPid = recordAfterCreate.pid;
    const createdEntry = recordAfterCreate.newSessions.find(
      (entry) => entry.sessionId === createdReceipt.nativeId,
    );
    assert.ok(createdEntry);
    assert.equal(createdEntry.mcpServers.length, 1);
    assert.equal('type' in createdEntry.mcpServers[0]!, false);
    assert.equal(createdEntry.mcpServers[0]!.command, process.execPath);
    assert.ok(
      recordAfterCreate.configMutations.some(
        (m) =>
          m.configId === 'model' &&
          m.value === JSON.stringify(['deepseek-official', 'deepseek-reasoner']),
      ),
    );
    assert.ok(
      recordAfterCreate.configMutations.some(
        (m) => m.configId === 'reasoning_effort' && m.value === 'high',
      ),
    );

    assert.equal(createdDetail.canConfigureReply, true);
    assert.deepEqual(createdDetail.replySelection, {
      model: 'deepseek-official/deepseek-reasoner',
      effort: 'high',
    });
    assert.ok(
      createdDetail.messages.some(
        (m) => m.presentation?.kind === 'reasoning' && m.text.includes('deepseek-reasoner'),
      ),
    );
    assert.ok(
      createdDetail.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.phase === 'commentary' &&
          m.text === 'Running diagnostic step.',
      ),
    );
    assert.ok(
      createdDetail.messages.some(
        (m) =>
          m.role === 'assistant' && m.phase === 'final_answer' && m.text.includes('Hello DSH ACP'),
      ),
    );

    // 4. Native approval: approve flow + unsupported 'always' rejection.
    await adapter.send(createdReceipt.nativeId, 'Please run [APPROVE]', [], undefined, {
      requestId: 'req-approve-1',
    });
    const approvals1 = await waitFor(
      () => adapter.inspectApprovals!(createdReceipt.nativeId),
      (list) => list.length === 1,
    );
    assert.deepEqual(approvals1[0]!.choices, ['accept', 'decline']);
    const waitingDetail = await adapter.read(createdReceipt.nativeId);
    assert.equal(waitingDetail.session.activity?.state, 'waiting-approval');
    assert.equal(waitingDetail.canConfigureReply, true);

    await assert.rejects(
      () => adapter.decideApproval!(createdReceipt.nativeId, approvals1[0]!.key, 'always'),
      { code: 'approval_choice_unsupported', status: 409 },
    );
    await adapter.decideApproval!(createdReceipt.nativeId, approvals1[0]!.key, 'accept');

    const afterApprove = await waitFor(
      () => adapter.read(createdReceipt.nativeId),
      (d) =>
        d.session.activity?.state === 'idle' &&
        d.messages.some((m) => m.text === 'Command ran after approval.'),
    );
    assert.ok(afterApprove.messages.some((m) => m.text === 'Command ran after approval.'));

    // 5. Native approval: decline flow.
    await adapter.send(createdReceipt.nativeId, 'Try again [APPROVE]', [], undefined, {
      requestId: 'req-decline-1',
    });
    const approvals2 = await waitFor(
      () => adapter.inspectApprovals!(createdReceipt.nativeId),
      (list) => list.length === 1,
    );
    await adapter.decideApproval!(createdReceipt.nativeId, approvals2[0]!.key, 'decline');
    const afterDecline = await waitFor(
      () => adapter.read(createdReceipt.nativeId),
      (d) =>
        d.session.activity?.state === 'idle' &&
        d.messages.some((m) => m.text === 'Command was declined.'),
    );
    assert.ok(afterDecline.messages.some((m) => m.text === 'Command was declined.'));

    // 6. Running turn: send() returns immediately, canConfigureReply stays true, steer/concurrent send reject 409, interrupt cancels cleanly.
    const slowReceipt = await adapter.send(
      createdReceipt.nativeId,
      'Long task [SLOW]',
      [],
      undefined,
      {
        requestId: 'req-slow-1',
      },
    );
    const runningDetail = await waitFor(
      () => adapter.read(createdReceipt.nativeId),
      (d) => Boolean(d.interruptibleTurnId),
    );
    assert.equal(runningDetail.interruptibleTurnId, slowReceipt.turnId);
    assert.equal(runningDetail.session.activity?.state, 'running');
    assert.equal(runningDetail.canConfigureReply, true);

    // Unsupported native steer/queue rejects with 409 so host queue takes over.
    await assert.rejects(
      () =>
        adapter.send(createdReceipt.nativeId, 'steer attempt', [], undefined, {
          requestId: 'req-steer',
          delivery: { mode: 'steer', turnId: runningDetail.interruptibleTurnId },
        }),
      { code: 'turn_delivery_unavailable', status: 409 },
    );
    // Concurrent send while running rejects with 409 session_in_use.
    await assert.rejects(
      () =>
        adapter.send(createdReceipt.nativeId, 'concurrent attempt', [], undefined, {
          requestId: 'req-concurrent',
        }),
      { code: 'session_in_use', status: 409 },
    );
    // Interrupt with wrong turnId rejects with 409 turn_not_active.
    await assert.rejects(() => adapter.interrupt!(createdReceipt.nativeId, 'wrong-turn-id'), {
      code: 'turn_not_active',
      status: 409,
    });

    await adapter.interrupt!(createdReceipt.nativeId, runningDetail.interruptibleTurnId!);
    assert.ok(changes.some((c) => c.transition?.type === 'turn.interrupted'));

    // 7. Cross-process session/resume: cold persisted Turn 1 + live Turn 2 splice cleanly!
    const resumedReceipt = await adapter.send(
      coldSessionId,
      'Resumed live prompt',
      [],
      { effort: 'low' },
      { requestId: 'req-resume-1' },
    );
    assert.equal(resumedReceipt.nativeId, coldSessionId);
    assert.equal(resumedReceipt.turnId, 'turn-2');
    const spliced = await waitFor(
      () => adapter.read(coldSessionId),
      (d) =>
        d.session.activity?.state === 'idle' &&
        d.messages.some((m) => m.role === 'assistant' && m.text.includes('Resumed live prompt')),
    );
    assert.equal(spliced.turns?.length, 2);
    assert.ok(spliced.messages.some((m) => m.role === 'user' && m.text === 'Persisted turn 1'));
    assert.ok(
      spliced.messages.some((m) => m.role === 'assistant' && m.text === 'Persisted answer 1'),
    );
    assert.ok(spliced.messages.some((m) => m.role === 'user' && m.text === 'Resumed live prompt'));
    assert.ok(
      spliced.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('Resumed live prompt'),
      ),
    );

    const recordBeforeClose = JSON.parse(await readFile(recordFile, 'utf8')) as {
      resumedSessions: Array<{ sessionId: string }>;
    };
    assert.ok(recordBeforeClose.resumedSessions.some((s) => s.sessionId === coldSessionId));
  } finally {
    stopObserve();
    await adapter.close?.();
  }

  // 8. Verify zero orphan processes and session/close recorded.
  assert.ok(childPid !== undefined);
  await waitFor(
    () => isProcessAlive(childPid!),
    (alive) => !alive,
    3_000,
  );
  const finalRecord = JSON.parse(await readFile(recordFile, 'utf8')) as {
    closedSessions: string[];
  };
  assert.ok(finalRecord.closedSessions.includes(coldSessionId));

  await rm(root, { recursive: true, force: true });
});

test('unexpected ACP disconnect marks staleApproval and settles hanging prompt cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-crash-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  try {
    const first = await adapter.create!(workDir, 'Warmup turn');
    await waitFor(
      () => adapter.read(first.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    await adapter.send(first.nativeId, 'Trigger [CRASH_ON_APPROVAL]', [], undefined, {
      requestId: 'req-crash',
    });

    const afterCrash = await waitFor(
      () => adapter.read(first.nativeId),
      (d) => d.session.activity?.state === 'failed' && Boolean(d.staleApproval?.at),
    );
    assert.ok(afterCrash.staleApproval?.at);
    assert.equal(afterCrash.approvals, undefined);
    assert.equal(afterCrash.session.activity?.state, 'failed');
  } finally {
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('image input support, repeated identical user turns, and file-watcher observe sync', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-watch-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const sqliteDir = join(dshHome, 'sessions', '.segments');
  const sqlitePath = join(sqliteDir, 'sessions.sqlite');
  await mkdir(workDir, { recursive: true });
  await mkdir(sqliteDir, { recursive: true });

  const coldId = 'dsh-watch-sess-1';
  seedColdSqliteSession(sqlitePath, coldId, workDir);

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  const observed: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => observed.push(hint));
  try {
    // Send two identical prompts on the same live session; both turns must remain distinct.
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const created = await adapter.create!(
      workDir,
      'continue',
      [{ mediaType: 'image/png', data: pngBase64 }],
      undefined,
      { requestId: 'req-img-1' },
    );
    assert.equal(adapter.supportsImageInput, true);
    await waitFor(
      () => adapter.read(created.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );
    await adapter.send(created.nativeId, 'continue', [], undefined, { requestId: 'req-repeat-2' });
    const detail = await waitFor(
      () => adapter.read(created.nativeId),
      (d) => d.session.activity?.state === 'idle' && d.turns?.length === 2,
    );
    assert.equal(detail.turns?.length, 2);

    // External write to SQLite triggers chokidar storage observer and publishes NativeChange.
    const db = new DatabaseSync(sqlitePath);
    try {
      const tNow = Date.now();
      db.prepare(
        'INSERT INTO events (segment_id, seq, type, time, surface_op, source_seqs, ignorable, codec, data) VALUES (1, 4, ?, ?, NULL, NULL, NULL, 0, ?)',
      ).run(
        'session/title',
        tNow,
        JSON.stringify({ title: 'Updated Externally', messageSeqs: [], source: { kind: 'user' } }),
      );
    } finally {
      db.close();
    }
    await waitFor(
      () => observed.some((c) => c.nativeId === coldId && c.scope === 'messages'),
      (hit) => hit,
      3_000,
    );
    const updated = await adapter.lookup(coldId);
    assert.equal(updated.title, 'Updated Externally');
  } finally {
    stop();
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

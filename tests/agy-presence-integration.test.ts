import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createAgyAdapter, type AgyRpc } from '../packages/agy/src/index.ts';
import { heldAgyAppWriters, heldAgyWriters } from '../packages/agy/src/locks.ts';
import {
  invalidatePresence,
  resetPresenceSnapshotStore,
} from '../packages/agy/src/presence-snapshot.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

function seed716SummaryDb(profile: string, work: string, runningId: string) {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed)
     VALUES (?, ?, ?, 2, ?, ?, ?, '', ?, 0)`,
  );
  for (let i = 0; i < 716; i += 1) {
    const id = i === 0 ? runningId : `hist-${String(i).padStart(4, '0')}`;
    stmt.run(
      id,
      `Session ${i}`,
      `Session ${i}`,
      '2026-12-30T01:00:00Z',
      JSON.stringify(['file://' + work]),
      i === 0 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      i === 0 ? 1 : 0,
    );
  }
  db.close();
}

async function seedTranscript(profile: string, nativeId: string) {
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'transcript_full.jsonl'),
    `${JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-30T01:00:00Z',
      content: 'Initial prompt',
    })}\n`,
  );
}

test('HTTP daemon E2E: 716 sessions list/read and real flock idle -> running -> idle transitions', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  resetPresenceSnapshotStore();
  t.after(() => resetPresenceSnapshotStore());

  const root = await mkdtemp(join(tmpdir(), 'pier-agy-presence-e2e-'));
  const work = join(root, 'work');
  const profile = join(root, 'profile');
  const state = join(root, 'state');
  const presenceDir = join(profile, 'presence');
  await mkdir(work, { recursive: true });
  await mkdir(presenceDir, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const targetId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  seed716SummaryDb(profile, work, targetId);
  await seedTranscript(profile, targetId);
  const lockPath = join(presenceDir, `${targetId}.lock`);
  await writeFile(lockPath, '');

  const rpc: AgyRpc = {
    async request(method, params = {}) {
      if (method === 'session/resume' || method === 'session/close') {
        return { sessionId: String(params.sessionId ?? targetId) };
      }
      if (method === 'session/prompt') {
        return { stopReason: 'end_turn' };
      }
      return {};
    },
    notify() {},
    observe() {
      return () => {};
    },
    async close() {},
  };

  const journal = new SendJournal(state);
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
  });
  const service = new PierService([{ source: profile, adapter, label: 'Agy CLI' }], () => true);
  const server = buildServer({ journal, service });
  t.after(async () => {
    await server.close();
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  // 1) Idle state before lock acquisition: 716 sessions visible, target is idle and writable.
  const initialList = await client.list();
  assert.equal(initialList.sessions.length, 716);
  const targetSession = initialList.sessions.find((s) => s.nativeId === targetId);
  assert.ok(targetSession);
  assert.equal(targetSession.activity.state, 'idle');

  const idleDetail = await client.read(targetSession.id);
  assert.equal(idleDetail.session.activity.state, 'idle');
  assert.equal(idleDetail.access.mode, 'reply');

  // 2) Acquire real OS BSD flock on targetId.lock.
  const holder = spawn('python3', [
    '-c',
    [
      'import fcntl, os, sys',
      'fd = os.open(sys.argv[1], os.O_RDWR)',
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      'print("LOCKED", flush=True)',
      'sys.stdin.readline()',
      'fcntl.flock(fd, fcntl.LOCK_UN)',
      'os.close(fd)',
      'print("UNLOCKED", flush=True)',
    ].join('\n'),
    lockPath,
  ]);
  t.after(() => {
    try {
      holder.kill('SIGKILL');
    } catch {
      // Ignore already exited.
    }
  });
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once('data', () => resolve());
    holder.once('error', reject);
  });

  // Invalidate snapshot (simulating watcher event) and verify running + read-only write block.
  invalidatePresence(profile);
  const runningDetail = await client.read(targetSession.id);
  assert.equal(runningDetail.session.activity.state, 'running');
  assert.equal(runningDetail.access.mode, 'read-only');

  // Attempting to send while locked must be rejected (fresh strict check).
  await assert.rejects(() => client.send(targetSession.id, 'blocked while locked', randomUUID()));

  // 3) Release real flock -> returns to idle and reply mode.
  const unlocked = new Promise<void>((resolve) => {
    holder.stdout.once('data', () => resolve());
    holder.once('close', () => resolve());
  });
  holder.stdin.write('done\n');
  holder.stdin.end();
  await unlocked;

  invalidatePresence(profile);
  const afterDetail = await client.read(targetSession.id);
  assert.equal(afterDetail.session.activity.state, 'idle');
  assert.equal(afterDetail.access.mode, 'reply');

  // 4) Direct heldAgyWriters and heldAgyAppWriters regression check (daemon alive vs offline).
  const directAfter = await heldAgyWriters(profile, [targetId]);
  assert.equal(directAfter.size, 0);

  const daemonDir = join(profile, 'daemon');
  await mkdir(daemonDir, { recursive: true });
  await writeFile(join(daemonDir, 'ls_live.json'), JSON.stringify({ pid: process.pid }));
  const appDaemonHeld = await heldAgyAppWriters(profile, [targetId]);
  assert.equal(appDaemonHeld.has(targetId), true);
});

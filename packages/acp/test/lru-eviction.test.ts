import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { LRUCache } from 'lru-cache';
import { PierError } from '@ai-pier/core';
import { buildSnapshotFromAcpUpdates, normalizeTimestamp } from '../src/core.ts';
import { evictIdleSessions, type ManagedSession } from '../src/session.ts';
import { fixture } from './fixture.ts';

function seedNativeSessions(count: number, cwd: string) {
  const sessions: Record<
    string,
    { cwd: string; title: string; updates: Array<Record<string, unknown>> }
  > = {};
  for (let i = 1; i <= count; i++) {
    const id = `seed-${String(i).padStart(4, '0')}`;
    sessions[id] = {
      cwd,
      title: `Seed ${i}`,
      updates: [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `prompt-${i}` } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${i}` } },
      ],
    };
  }
  return { sessions };
}

test('E16: ACP manage() past 512 sessions evicts oldest idle entry, preserves active/new sessions, and routes updates/approvals', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
  });
  const runtime = await mount('lru-512', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'created-session' },
  });
  await writeFile(join(runtime.data, 'native.json'), JSON.stringify(seedNativeSessions(512, dir)));

  // Populate managed cache with 512 sessions (seed-0001 oldest .. seed-0512 newest).
  const listed = await runtime.adapter.list();
  assert.equal(listed.length, 512);

  // Make the oldest session (seed-0001) active via stream-hold (so it has an active turn).
  const holdReceipt = await runtime.adapter.send('seed-0001', 'stream-hold');
  assert.ok(holdReceipt.turnId);
  await t.waitFor(() => {
    const hasPartial = runtime.changes.some(
      (c) => c.nativeId === 'seed-0001' && c.liveText?.text === 'partial answer',
    );
    assert.ok(hasPartial, 'seed-0001 should receive live partial stream');
  });

  // Load seed-0002 so it becomes MRU and has historyComplete=true cached.
  // Now seed-0003 is the true oldest IDLE session.
  const detail2 = await runtime.adapter.read('seed-0002');
  assert.deepEqual(
    detail2.messages.map((m) => m.text),
    ['prompt-2', 'reply-2'],
  );
  const loadsBefore513 = runtime.frames('session/load').length;

  // Create session #513: MUST NOT self-evict, MUST route session/update, and MUST evict seed-0003 (not seed-0001 or seed-0002).
  const created513 = await runtime.adapter.create!(dir, 'hello-513');
  await runtime.finished(created513);
  const detail513 = await runtime.adapter.read(created513.nativeId);
  assert.deepEqual(
    detail513.messages.map((m) => m.text),
    ['hello-513', 'reply: hello-513'],
  );
  // Newly created session has historyComplete=true in memory; reading it must NOT trigger session/load.
  assert.equal(runtime.frames('session/load').length, loadsBefore513);

  // Create session #514 with approval flow: session/request_permission MUST NOT be cancelled due to ghost entry.
  const created514 = await runtime.adapter.create!(dir, 'approve');
  await t.waitFor(async () => {
    const approvals = await runtime.adapter.inspectApprovals!(created514.nativeId);
    assert.equal(approvals.length, 2);
  });
  const approvals514 = await runtime.adapter.inspectApprovals!(created514.nativeId);
  for (const card of approvals514) {
    await runtime.adapter.decideApproval!(created514.nativeId, card.key, card.choices[0]!);
  }
  await runtime.finished(created514);

  // Active session seed-0001 MUST still be in managed with its running turn intact.
  const detail1 = await runtime.adapter.read('seed-0001');
  assert.equal(detail1.session.activity?.state, 'running');
  assert.ok(detail1.interruptibleTurnId);

  // Recently used idle session seed-0002 MUST still be cached (reading it triggers 0 additional session/load).
  const loadsBeforeReRead2 = runtime.frames('session/load').length;
  const reRead2 = await runtime.adapter.read('seed-0002');
  assert.deepEqual(
    reRead2.messages.map((m) => m.text),
    ['prompt-2', 'reply-2'],
  );
  assert.equal(runtime.frames('session/load').length, loadsBeforeReRead2);

  // True oldest idle session seed-0003 WAS evicted, so reading it reloads via session/load cleanly.
  const loadsBeforeReRead3 = runtime.frames('session/load').length;
  const reRead3 = await runtime.adapter.read('seed-0003');
  assert.deepEqual(
    reRead3.messages.map((m) => m.text),
    ['prompt-3', 'reply-3'],
  );
  assert.equal(runtime.frames('session/load').length, loadsBeforeReRead3 + 1);
});

test('E16: ACP handles 1024+ sessions without evicting newly created sessions and preserves resume-only historyComplete contract', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
  });
  const runtime = await mount('lru-1024', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'created-1025' },
  });
  await writeFile(join(runtime.data, 'native.json'), JSON.stringify(seedNativeSessions(1024, dir)));

  const listed = await runtime.adapter.list();
  assert.equal(listed.length, 1024);

  // Session #1025 created after 1024 listed sessions must stay attached and receive all updates.
  const created1025 = await runtime.adapter.create!(dir, 'after-1024');
  await runtime.finished(created1025);
  const detail1025 = await runtime.adapter.read(created1025.nativeId);
  assert.deepEqual(
    detail1025.messages.map((m) => m.text),
    ['after-1024', 'reply: after-1024'],
  );

  // Resume-only agent past 512 sessions must NEVER mark historyComplete=true on session/resume.
  const resumeCaps = JSON.stringify({
    sessionCapabilities: { list: {}, resume: {} },
  });
  const resumeRuntime = await mount('lru-resume-only', {
    preset: 'gemini',
    env: { MOCK_CAPS: resumeCaps, MOCK_RESUME_META: '1' },
  });
  await writeFile(
    join(resumeRuntime.data, 'native.json'),
    JSON.stringify(seedNativeSessions(520, dir)),
  );
  const resumeList = await resumeRuntime.adapter.list();
  assert.equal(resumeList.length, 520);

  await assert.rejects(
    resumeRuntime.adapter.read('seed-0520'),
    (error: unknown) => error instanceof PierError && error.code === 'session_resume_unavailable',
  );
  const sent = await resumeRuntime.adapter.send('seed-0520', 'resume-after-520');
  await resumeRuntime.finished(sent);
  await assert.rejects(
    resumeRuntime.adapter.read('seed-0520'),
    (error: unknown) => error instanceof PierError && error.code === 'session_resume_unavailable',
  );
});

test('E16: evictIdleSessions retains all active entries under full capacity pressure and never evicts protectedKey', () => {
  const managed = new LRUCache<string, ManagedSession>({ max: 100_000 });
  const makeEntry = (id: string, active: boolean): ManagedSession => ({
    rawSessionId: id,
    info: { nativeId: id, cwd: '/tmp', title: '', updatedAt: normalizeTimestamp(null) },
    additionalDirectories: [],
    snapshot: buildSnapshotFromAcpUpdates(id, []),
    historyComplete: false,
    config: {},
    ...(active && { configuring: true }),
  });

  // Fill 512 active entries.
  for (let i = 1; i <= 512; i++) {
    managed.set(`active-${i}`, makeEntry(`active-${i}`, true));
  }
  evictIdleSessions(managed, 'new-513', 511);
  assert.equal(managed.size, 512, 'all 512 active entries must be retained');

  // Insert #513 (idle) and verify evictIdleSessions with protectedKey='new-513' never deletes it.
  managed.set('new-513', makeEntry('new-513', false));
  evictIdleSessions(managed, 'new-513', 511);
  assert.equal(managed.size, 513);
  assert.ok(managed.peek('new-513'));
  assert.ok(managed.peek('active-1'));

  // Once active-1 and active-2 become idle, LRU eviction removes active-1 first (not active-2 or new-513).
  managed.peek('active-1')!.configuring = false;
  managed.peek('active-2')!.configuring = false;
  evictIdleSessions(managed, 'new-513', 512);
  assert.equal(managed.size, 512);
  assert.equal(managed.peek('active-1'), undefined);
  assert.ok(managed.peek('active-2'));
  assert.ok(managed.peek('new-513'));
});

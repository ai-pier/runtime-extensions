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

async function loadRange(
  read: (id: string) => Promise<unknown>,
  from: number,
  to: number,
  batch = 16,
) {
  for (let i = from; i <= to; i += batch) {
    const chunk: Promise<unknown>[] = [];
    for (let j = i; j < i + batch && j <= to; j++) {
      chunk.push(read(`seed-${String(j).padStart(4, '0')}`));
    }
    await Promise.all(chunk);
  }
}

test('E16: ACP manage() past 512 truly loaded sessions evicts oldest idle entry, preserves active/new sessions, and routes updates/approvals', async (t) => {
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

  // list() registers all 512 locators WITHOUT polluting managed cache.
  const listed = await runtime.adapter.list();
  assert.equal(listed.length, 512);
  assert.equal(runtime.frames('session/load').length, 0);

  // Load seed-0001, seed-0002, seed-0003 first; prove seed-0003 is genuinely cached (0 extra session/load).
  await runtime.adapter.read('seed-0001');
  await runtime.adapter.read('seed-0002');
  await runtime.adapter.read('seed-0003');
  const loadsAfterSeed3 = runtime.frames('session/load').length;
  const cachedRead3 = await runtime.adapter.read('seed-0003');
  assert.deepEqual(
    cachedRead3.messages.map((m) => m.text),
    ['prompt-3', 'reply-3'],
  );
  assert.equal(
    runtime.frames('session/load').length,
    loadsAfterSeed3,
    'seed-0003 must hit managed cache before eviction',
  );

  // Load remaining 509 sessions (seed-0004..seed-0512) so managed reaches capacity 512.
  // LRU order (oldest -> newest): seed-0001, seed-0002, seed-0003, seed-0004..seed-0512.
  await loadRange((id) => runtime.adapter.read(id), 4, 512);

  // Touch seed-0002 (moves to MRU) and make seed-0001 active via stream-hold.
  // Now LRU order (oldest -> newest): seed-0001 (ACTIVE), seed-0003 (oldest IDLE), seed-0004..seed-0512, seed-0002 (MRU).
  const loadsBeforeTouch2 = runtime.frames('session/load').length;
  await runtime.adapter.read('seed-0002');
  assert.equal(runtime.frames('session/load').length, loadsBeforeTouch2);

  const holdReceipt = await runtime.adapter.send('seed-0001', 'stream-hold');
  assert.ok(holdReceipt.turnId);
  await t.waitFor(() => {
    const hasPartial = runtime.changes.some(
      (c) => c.nativeId === 'seed-0001' && c.liveText?.text === 'partial answer',
    );
    assert.ok(hasPartial, 'seed-0001 should receive live partial stream');
  });

  const loadsBefore513 = runtime.frames('session/load').length;

  // Create session #513: MUST NOT self-evict, MUST route session/update, MUST evict seed-0003 (not seed-0001 or seed-0002).
  const created513 = await runtime.adapter.create!(dir, 'hello-513');
  await runtime.finished(created513);
  const detail513 = await runtime.adapter.read(created513.nativeId);
  assert.deepEqual(
    detail513.messages.map((m) => m.text),
    ['hello-513', 'reply: hello-513'],
  );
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

  // Recently touched idle session seed-0002 MUST still be cached (0 additional session/load).
  const loadsBeforeReRead2 = runtime.frames('session/load').length;
  const reRead2 = await runtime.adapter.read('seed-0002');
  assert.deepEqual(
    reRead2.messages.map((m) => m.text),
    ['prompt-2', 'reply-2'],
  );
  assert.equal(runtime.frames('session/load').length, loadsBeforeReRead2);

  // True oldest idle session seed-0003 (proven cached earlier!) WAS evicted -> now triggers +1 session/load.
  const loadsBeforeReRead3 = runtime.frames('session/load').length;
  const reRead3 = await runtime.adapter.read('seed-0003');
  assert.deepEqual(
    reRead3.messages.map((m) => m.text),
    ['prompt-3', 'reply-3'],
  );
  assert.equal(runtime.frames('session/load').length, loadsBeforeReRead3 + 1);
});

test('E16/P1-1: setPermissionMode survives 513-session list(), real LRU eviction, and stays protected while RPC is in flight', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
  });
  const modeSettings = JSON.stringify({
    modes: {
      currentModeId: 'auto',
      availableModes: [
        { id: 'auto', name: 'Auto' },
        { id: 'ask', name: 'Ask' },
        { id: 'plan', name: 'Plan' },
      ],
    },
  });
  const runtime = await mount('perm-513', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: caps,
      MOCK_SETTINGS: modeSettings,
      MOCK_SET_MODE_DELAY_MS: '250',
    },
  });
  await writeFile(join(runtime.data, 'native.json'), JSON.stringify(seedNativeSessions(514, dir)));

  // 1. Discover 514 sessions, switch seed-0001 to 'ask', then refresh 514-session list().
  assert.equal((await runtime.adapter.list()).length, 514);
  assert.deepEqual(await runtime.adapter.setPermissionMode!('seed-0001', 'ask'), {
    permissionMode: 'ask',
  });
  assert.equal((await runtime.adapter.list()).length, 514);

  // Sending on seed-0001 after 514-session list() MUST retain 'ask' (and seed-0001 was NOT evicted by list()).
  const loadsBeforeSend1 = runtime.frames('session/load').length;
  const sent1 = await runtime.adapter.send('seed-0001', 'after-list');
  await runtime.finished(sent1);
  assert.equal(runtime.frames('session/load').length, loadsBeforeSend1);
  assert.equal((await runtime.adapter.read('seed-0001')).replySelection?.permissionMode, 'ask');

  // 2. Force genuine LRU eviction of seed-0001 by loading 512 OTHER sessions (seed-0002..seed-0513).
  await loadRange((id) => runtime.adapter.read(id), 2, 513);

  // Now send on seed-0001: it reloads (native default 'auto'), and MUST re-apply persisted preferredMode 'ask' before prompt!
  const setModeBefore = runtime.frames('session/set_mode').length;
  const sentAfterEvict = await runtime.adapter.send('seed-0001', 'after-eviction');
  await runtime.finished(sentAfterEvict);
  const newSetModeFrames = runtime.frames('session/set_mode').slice(setModeBefore);
  assert.ok(
    newSetModeFrames.some((f) => f.params.sessionId === 'seed-0001' && f.params.modeId === 'ask'),
    'persisted preferredMode ask must be re-applied after LRU eviction and reload',
  );

  // 3. In-flight setPermissionMode() protection right at the LRU tail:
  // Managed currently holds 512 entries: seed-0003..seed-0513 (511) + seed-0001 (1).
  // Start delayed setPermissionMode('seed-0003', 'plan') (250ms in-flight RPC).
  const pendingSwitch = runtime.adapter.setPermissionMode!('seed-0003', 'plan');
  await new Promise((r) => setTimeout(r, 15));
  // Touch all 511 OTHER cached entries in-memory so seed-0003 is pushed to the exact #1 LRU tail slot!
  await runtime.adapter.read('seed-0001');
  await loadRange((id) => runtime.adapter.read(id), 4, 513, 64);
  // Now load uncached seed-0514 while seed-0003's setPermissionMode RPC is STILL in flight:
  // eviction MUST skip protected seed-0003 (LRU tail #1) and evict seed-0001 (LRU tail #2) instead!
  await runtime.adapter.read('seed-0514');
  assert.deepEqual(await pendingSwitch, { permissionMode: 'plan' });

  // seed-0003 survived at the LRU tail -> 0 extra session/load!
  const loadsBeforeRead3 = runtime.frames('session/load').length;
  const detail3 = await runtime.adapter.read('seed-0003');
  assert.equal(runtime.frames('session/load').length, loadsBeforeRead3);
  assert.equal(detail3.replySelection?.permissionMode, 'plan');

  // seed-0001 WAS evicted as the oldest unprotected idle entry -> +1 session/load!
  const loadsBeforeRead1 = runtime.frames('session/load').length;
  await runtime.adapter.read('seed-0001');
  assert.equal(runtime.frames('session/load').length, loadsBeforeRead1 + 1);
});

test('E16/P1-2: non-loadable / non-resumable agent preserves created session across 513-session list() refreshes', async (t) => {
  const { dir, mount } = await fixture(t);

  // Case A: Agent supports NEITHER session/load NOR session/resume (only list + new).
  const noResumeRuntime = await mount('no-resume-513', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: JSON.stringify({ sessionCapabilities: { list: {} } }),
      MOCK_ID: 'fresh-no-resume',
    },
  });
  await writeFile(
    join(noResumeRuntime.data, 'native.json'),
    JSON.stringify(seedNativeSessions(512, dir)),
  );
  assert.equal((await noResumeRuntime.adapter.list()).length, 512);

  // Create a new session and complete its first turn.
  const created = await noResumeRuntime.adapter.create!(dir, 'turn-one');
  await noResumeRuntime.finished(created);

  // Refresh 513-session list(): MUST NOT evict the newly created unrecoverable session!
  const refreshed = await noResumeRuntime.adapter.list();
  assert.equal(refreshed.length, 513);

  const detailAfterList = await noResumeRuntime.adapter.read(created.nativeId);
  assert.deepEqual(
    detailAfterList.messages.map((m) => m.text),
    ['turn-one', 'reply: turn-one'],
  );

  // Subsequent send MUST also succeed without session_resume_unavailable.
  const followUp = await noResumeRuntime.adapter.send(created.nativeId, 'turn-two');
  await noResumeRuntime.finished(followUp);
  const detailAfterTurn2 = await noResumeRuntime.adapter.read(created.nativeId);
  assert.deepEqual(
    detailAfterTurn2.messages.map((m) => m.text),
    ['turn-one', 'reply: turn-one', 'turn-two', 'reply: turn-two'],
  );

  // Case B: Resume-only agent (no session/load) with 520 listed sessions + newly created session.
  const resumeRuntime = await mount('resume-only-520', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: JSON.stringify({ sessionCapabilities: { list: {}, resume: {} } }),
      MOCK_ID: 'fresh-resume-only',
      MOCK_RESUME_META: '1',
    },
  });
  await writeFile(
    join(resumeRuntime.data, 'native.json'),
    JSON.stringify(seedNativeSessions(520, dir)),
  );
  assert.equal((await resumeRuntime.adapter.list()).length, 520);

  const createdResume = await resumeRuntime.adapter.create!(dir, 'keep-history');
  await resumeRuntime.finished(createdResume);
  assert.equal((await resumeRuntime.adapter.list()).length, 521);

  // Newly created session retains its full authoritative history across list() refreshes.
  const createdDetail = await resumeRuntime.adapter.read(createdResume.nativeId);
  assert.deepEqual(
    createdDetail.messages.map((m) => m.text),
    ['keep-history', 'reply: keep-history'],
  );

  // Cold historical session on resume-only agent still refuses authoritative read() (historyComplete stays false).
  await assert.rejects(
    resumeRuntime.adapter.read('seed-0520'),
    (error: unknown) => error instanceof PierError && error.code === 'session_resume_unavailable',
  );
  const resumedSend = await resumeRuntime.adapter.send('seed-0520', 'resume-after-520');
  await resumeRuntime.finished(resumedSend);
  await assert.rejects(
    resumeRuntime.adapter.read('seed-0520'),
    (error: unknown) => error instanceof PierError && error.code === 'session_resume_unavailable',
  );
});

test('E16: ACP handles 1024+ listed sessions without evicting newly created sessions', async (t) => {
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

  const created1025 = await runtime.adapter.create!(dir, 'after-1024');
  await runtime.finished(created1025);
  const detail1025 = await runtime.adapter.read(created1025.nativeId);
  assert.deepEqual(
    detail1025.messages.map((m) => m.text),
    ['after-1024', 'reply: after-1024'],
  );
});

test('E16: evictIdleSessions protects active, permissionSwitching, and unrecoverable entries under capacity pressure', () => {
  const managed = new LRUCache<string, ManagedSession>({ max: 100_000 });
  const makeEntry = (id: string, overrides: Partial<ManagedSession> = {}): ManagedSession => ({
    rawSessionId: id,
    info: { nativeId: id, cwd: '/tmp', title: '', updatedAt: normalizeTimestamp(null) },
    additionalDirectories: [],
    snapshot: buildSnapshotFromAcpUpdates(id, []),
    historyComplete: false,
    config: {},
    ...overrides,
  });

  // 1. All 512 entries active (including permissionSwitching): none evicted.
  for (let i = 1; i <= 511; i++) {
    managed.set(`active-${i}`, makeEntry(`active-${i}`, { configuring: true }));
  }
  managed.set('perm-512', makeEntry('perm-512', { permissionSwitching: 1 }));
  evictIdleSessions(managed, 'new-513', 511, { supportsLoadSession: true });
  assert.equal(managed.size, 512);

  // 2. Insert #513 and verify protectedKey is never evicted.
  managed.set('new-513', makeEntry('new-513'));
  evictIdleSessions(managed, 'new-513', 511, { supportsLoadSession: true });
  assert.equal(managed.size, 513);
  assert.ok(managed.peek('new-513'));
  assert.ok(managed.peek('perm-512'));

  // 3. Without supportsLoadSession, an idle entry with historyComplete=true is protected,
  // while an idle cold/resumed entry (historyComplete=false) IS evicted first.
  managed.clear();
  managed.set('created-unreplayable', makeEntry('created-unreplayable', { historyComplete: true }));
  managed.set('resumed-evictable', makeEntry('resumed-evictable', { historyComplete: false }));
  evictIdleSessions(managed, 'incoming', 1, {
    supportsLoadSession: false,
    supportsResumeSession: true,
  });
  assert.equal(managed.size, 1);
  assert.ok(managed.peek('created-unreplayable'));
  assert.equal(managed.peek('resumed-evictable'), undefined);
});

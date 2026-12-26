import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AcpLocatorStore } from '../src/locator.ts';
import { fixture } from './fixture.ts';

const MODE_SETTINGS = JSON.stringify({
  modes: {
    currentModeId: 'ask',
    availableModes: [
      { id: 'ask', name: 'Ask' },
      { id: 'auto', name: 'Auto' },
      { id: 'plan', name: 'Plan' },
    ],
  },
});

test('R2/P1-1: session/new reusing an old rawSessionId in a new workspace never inherits old preferred_mode', async (t) => {
  const { dir, mount } = await fixture(t);
  const wsA = join(dir, 'ws-a');
  const wsB = join(dir, 'ws-b');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });

  const caps = JSON.stringify({ loadSession: true });

  // 1. Instance 1 creates session n0 in /A and sets preferred_mode = 'auto'.
  const rtA = await mount('reuse-id', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'n0', MOCK_SETTINGS: MODE_SETTINGS },
  });
  const createdA = await rtA.adapter.create!(wsA, 'hello in A');
  await rtA.finished(createdA);
  assert.equal(createdA.nativeId, 'n0');
  assert.deepEqual(await rtA.adapter.setPermissionMode!('n0', 'auto'), { permissionMode: 'auto' });
  await rtA.close();

  // Confirm DB has persisted preferred_mode='auto' for n0.
  const checkBefore = new AcpLocatorStore(join(dir, 'state'));
  assert.equal(checkBefore.findByPublicId(rtA.source, 'n0')?.preferredMode, 'auto');
  checkBefore.close();

  // 2. Wipe native.json (simulating a fresh agent store reusing rawSessionId 'n0') and restart in /B.
  await writeFile(join(rtA.data, 'native.json'), JSON.stringify({ sessions: {} }));
  const rtB = await mount('reuse-id', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'n0', MOCK_SETTINGS: MODE_SETTINGS },
  });
  const createdB = await rtB.adapter.create!(wsB, 'fresh in B');
  await rtB.finished(createdB);
  assert.equal(createdB.nativeId, 'n0');

  // MUST NOT have auto-applied old 'auto' mode on create or follow-up send!
  assert.equal(rtB.frames('session/set_mode').length, 0);
  const followUpB = await rtB.adapter.send('n0', 'second in B');
  await rtB.finished(followUpB);
  assert.equal(rtB.frames('session/set_mode').length, 0);
  assert.equal((await rtB.adapter.read('n0')).replySelection?.permissionMode, 'ask');

  const checkAfter = new AcpLocatorStore(join(dir, 'state'));
  assert.equal(checkAfter.findByPublicId(rtB.source, 'n0')?.preferredMode, undefined);
  assert.equal(checkAfter.findByPublicId(rtB.source, 'n0')?.cwd, wsB);
  checkAfter.close();
});

test('R2/P1-2: preferred_mode uses SQLite as single source of truth, never swallows write errors, and replay never overwrites DB', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true, sessionCapabilities: { list: {} } });

  // Mount two independent instances sharing the exact same stateDir and profile.
  const rtA = await mount('shared-db', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'shared-1', MOCK_SETTINGS: MODE_SETTINGS },
  });
  const created = await rtA.adapter.create!(dir, 'seed shared');
  await rtA.finished(created);

  // Instance A sets preferred_mode = 'auto'.
  assert.deepEqual(await rtA.adapter.setPermissionMode!('shared-1', 'auto'), {
    permissionMode: 'auto',
  });

  // Instance B shares the same SQLite stateDir and switches preferred_mode to 'plan'.
  const rtB = await mount('shared-db', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_ID: 'shared-1', MOCK_SETTINGS: MODE_SETTINGS },
  });
  assert.deepEqual(await rtB.adapter.setPermissionMode!('shared-1', 'plan'), {
    permissionMode: 'plan',
  });

  // Now Instance A sends without explicit permissionMode:
  // It MUST read 'plan' from DB (not stale 'auto') and replay 'plan' WITHOUT overwriting DB!
  const setModesBeforeA = rtA.frames('session/set_mode').length;
  const sentA = await rtA.adapter.send('shared-1', 'from A after B changed mode');
  await rtA.finished(sentA);
  const replayFramesA = rtA.frames('session/set_mode').slice(setModesBeforeA);
  assert.ok(
    replayFramesA.some((f) => f.params.sessionId === 'shared-1' && f.params.modeId === 'plan'),
    'Instance A must adopt DB mode plan set by Instance B instead of stale cached auto',
  );

  // Verify replay never writes back to DB even if we attach a write-blocking trigger before send.
  const dbPath = join(dir, 'state', 'acp', 'locators.sqlite');
  const guardDb = new DatabaseSync(dbPath);
  t.after(() => guardDb.close());
  guardDb.exec(`
    CREATE TRIGGER block_preferred_mode_write
    BEFORE UPDATE OF preferred_mode ON acp_locators
    BEGIN
      SELECT RAISE(ABORT, 'injected preferred_mode write failure');
    END;
  `);

  // Auto-replay during send() MUST NOT write preferred_mode, so it succeeds cleanly even with the trigger!
  const sentNoWrite = await rtA.adapter.send('shared-1', 'replay without db write');
  await rtA.finished(sentNoWrite);

  // Explicit setPermissionMode() MUST fail loudly when DB persistence fails (never swallow error or report success).
  await assert.rejects(
    rtA.adapter.setPermissionMode!('shared-1', 'ask'),
    /injected preferred_mode write failure/,
  );

  // DB still retains 'plan'.
  const verifyStore = new AcpLocatorStore(join(dir, 'state'));
  assert.equal(verifyStore.findByPublicId(rtA.source, 'shared-1')?.preferredMode, 'plan');
  verifyStore.close();
});

test('R2/P2-1: load-only agent with 513 locators does not repeatedly reload all 513 or evict already-read first session', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true });
  const rt = await mount('load-only-513', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps },
  });

  // Seed 513 native sessions AND pre-register 513 locators (simulating cold restart of load-only agent).
  const sessions: Record<
    string,
    { cwd: string; title: string; updates: Array<Record<string, unknown>> }
  > = {};
  const locators = new AcpLocatorStore(join(dir, 'state'));
  for (let i = 1; i <= 513; i++) {
    const id = `lo-${String(i).padStart(4, '0')}`;
    sessions[id] = {
      cwd: dir,
      title: `LoadOnly ${i}`,
      updates: [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `lo-prompt-${i}` } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `lo-reply-${i}` } },
      ],
    };
    locators.register(rt.source, id, dir, []);
  }
  locators.close();
  await writeFile(join(rt.data, 'native.json'), JSON.stringify({ sessions }));

  // First explicitly read lo-0001 so it is admitted to managed cache.
  const firstRead = await rt.adapter.read('lo-0001');
  assert.deepEqual(
    firstRead.messages.map((m) => m.text),
    ['lo-prompt-1', 'lo-reply-1'],
  );
  assert.equal(rt.frames('session/load').length, 1);

  // 1st list(): probes the 512 uncached cold records WITHOUT evicting lo-0001.
  const list1 = await rt.adapter.list();
  assert.equal(list1.length, 513);
  const loadsAfterList1 = rt.frames('session/load').length;
  assert.equal(loadsAfterList1, 513);

  // 2nd & 3rd list(): MUST NOT trigger another 513 serial session/load calls!
  const list2 = await rt.adapter.list();
  const list3 = await rt.adapter.list();
  assert.equal(list2.length, 513);
  assert.equal(list3.length, 513);
  assert.equal(rt.frames('session/load').length, loadsAfterList1);

  // Already-read lo-0001 MUST NOT have been evicted by 513-item list() (0 extra session/load).
  const reReadFirst = await rt.adapter.read('lo-0001');
  assert.deepEqual(
    reReadFirst.messages.map((m) => m.text),
    ['lo-prompt-1', 'lo-reply-1'],
  );
  assert.equal(rt.frames('session/load').length, loadsAfterList1);
});

test('R2/P2-2: cold list preserves native title and updatedAt on first lookup/read without 1970 fallback or redundant reload', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true, sessionCapabilities: { list: {} } });
  const rt = await mount('cold-meta', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps },
  });

  const nativeUpdatedAt = '2026-12-26T12:34:56.789Z';
  const nativeTitle = 'Custom Native Title From List';
  await writeFile(
    join(rt.data, 'native.json'),
    JSON.stringify({
      sessions: {
        'meta-1': {
          cwd: dir,
          title: nativeTitle,
          updatedAt: nativeUpdatedAt,
          updates: [
            {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'first prompt text' },
            },
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'first reply text' },
            },
          ],
        },
      },
    }),
  );

  // 1. Cold list discovers session metadata without putting it in managed cache.
  const listed1 = await rt.adapter.list();
  assert.equal(listed1.length, 1);
  assert.equal(listed1[0]!.title, nativeTitle);
  assert.equal(listed1[0]!.updatedAt, nativeUpdatedAt);
  assert.equal(rt.frames('session/load').length, 0);

  // 2. First lookup() and read() MUST preserve nativeTitle and nativeUpdatedAt (never 1970-01-01!).
  const lookedUp = await rt.adapter.lookup!('meta-1');
  assert.equal(lookedUp.title, nativeTitle);
  assert.equal(lookedUp.updatedAt, nativeUpdatedAt);
  assert.equal(rt.frames('session/load').length, 1);

  const detail1 = await rt.adapter.read('meta-1');
  assert.equal(detail1.session.title, nativeTitle);
  assert.equal(detail1.session.updatedAt, nativeUpdatedAt);
  assert.equal(rt.frames('session/load').length, 1);

  // 3. Subsequent list() + read() with unchanged updatedAt MUST NOT invalidate cache or trigger a 2nd session/load!
  await rt.adapter.list();
  const detail2 = await rt.adapter.read('meta-1');
  assert.equal(detail2.session.title, nativeTitle);
  assert.equal(detail2.session.updatedAt, nativeUpdatedAt);
  assert.equal(
    rt.frames('session/load').length,
    1,
    'unchanged native updatedAt must not trigger a redundant second session/load',
  );
});

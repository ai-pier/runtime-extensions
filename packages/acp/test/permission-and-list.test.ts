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

test('R3/P1-1: concurrent cold list() probe and read() share a single session/load without duplicating replayed history', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true });
  const rt = await mount('single-flight-load', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: caps,
      MOCK_LOAD_DELAY_MS: '120',
      MOCK_LOAD_SESSION_INFO: '1',
    },
  });

  const targetUpdatedAt = '2026-12-26T15:00:00.500Z';
  const locators = new AcpLocatorStore(join(dir, 'state'));
  locators.register(rt.source, 'sf-1', dir, []);
  locators.close();
  await writeFile(
    join(rt.data, 'native.json'),
    JSON.stringify({
      sessions: {
        'sf-1': {
          cwd: dir,
          title: 'Single Flight Title',
          updatedAt: targetUpdatedAt,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
          ],
        },
      },
    }),
  );

  // Start cold list() probe (takes 120ms), then immediately issue concurrent read() on the same session!
  const listPromise = rt.adapter.list();
  await new Promise((r) => setTimeout(r, 15));
  const readPromise = rt.adapter.read('sf-1');

  const [listed, detail] = await Promise.all([listPromise, readPromise]);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.title, 'Single Flight Title');
  assert.equal(listed[0]!.updatedAt, targetUpdatedAt);

  // MUST have sent ONLY ONE session/load RPC, and history MUST be exact [Q, A] (never [Q, A, Q, A])!
  assert.equal(rt.frames('session/load').length, 1);
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['Q', 'A'],
  );
  assert.equal(detail.session.title, 'Single Flight Title');
  assert.equal(detail.session.updatedAt, targetUpdatedAt);
});

test('R3/P1-2: dual-instance shared SQLite locator advancing updatedAt invalidates Instance A stale snapshot instead of masking it', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true, sessionCapabilities: { list: {} } });

  const rtA = await mount('shared-ts', { preset: 'gemini', env: { MOCK_CAPS: caps } });
  const rtB = await mount('shared-ts', { preset: 'gemini', env: { MOCK_CAPS: caps } });

  const t1 = '2026-12-26T12:34:56.789Z';
  const t2 = '2026-12-26T12:34:56.790Z';
  const nativeFile = join(rtA.data, 'native.json');
  await writeFile(
    nativeFile,
    JSON.stringify({
      sessions: {
        'dual-1': {
          cwd: dir,
          title: 'Dual Session',
          updatedAt: t1,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
          ],
        },
      },
    }),
  );

  // 1. Instance A lists & caches [Q, A] at .789Z.
  await rtA.adapter.list();
  const detailA1 = await rtA.adapter.read('dual-1');
  assert.deepEqual(
    detailA1.messages.map((m) => m.text),
    ['Q', 'A'],
  );
  assert.equal(detailA1.session.updatedAt, t1);
  assert.equal(rtA.frames('session/load').length, 1);

  // 2. Native client appends [Q2, A2] with newer updatedAt .790Z, and Instance B runs list() (writing .790Z to shared SQLite).
  await writeFile(
    nativeFile,
    JSON.stringify({
      sessions: {
        'dual-1': {
          cwd: dir,
          title: 'Dual Session',
          updatedAt: t2,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q2' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A2' } },
          ],
        },
      },
    }),
  );
  await rtB.adapter.list();

  // 3. Instance A reads directly -> MUST detect shared SQLite updatedAt (.790Z > .789Z), invalidate stale snapshot, and reload [Q, A, Q2, A2]!
  const detailA2 = await rtA.adapter.read('dual-1');
  assert.deepEqual(
    detailA2.messages.map((m) => m.text),
    ['Q', 'A', 'Q2', 'A2'],
  );
  assert.equal(detailA2.session.updatedAt, t2);
  assert.equal(rtA.frames('session/load').length, 2);

  // 4. Subsequent list() + read() on Instance A with unchanged .790Z stays cached (no redundant 3rd session/load).
  await rtA.adapter.list();
  const detailA3 = await rtA.adapter.read('dual-1');
  assert.deepEqual(
    detailA3.messages.map((m) => m.text),
    ['Q', 'A', 'Q2', 'A2'],
  );
  assert.equal(rtA.frames('session/load').length, 2);
});

test('R3/3: load-only cold probe captures session_info_update title and non-1970 updatedAt and persists to locator', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true });
  const rt = await mount('cold-probe-info', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_LOAD_SESSION_INFO: '1' },
  });

  const expectedUpdatedAt = '2026-12-26T18:20:30.456Z';
  const expectedTitle = 'Native Info Update Title';
  const locators = new AcpLocatorStore(join(dir, 'state'));
  locators.register(rt.source, 'probe-info-1', dir, []);
  locators.close();
  await writeFile(
    join(rt.data, 'native.json'),
    JSON.stringify({
      sessions: {
        'probe-info-1': {
          cwd: dir,
          title: expectedTitle,
          updatedAt: expectedUpdatedAt,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'raw prompt' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'raw reply' } },
          ],
        },
      },
    }),
  );

  // Cold list() probe captures session_info_update title + updatedAt (never 1970!).
  const listed = await rt.adapter.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.title, expectedTitle);
  assert.equal(listed[0]!.updatedAt, expectedUpdatedAt);
  assert.notEqual(listed[0]!.updatedAt, '1970-01-01T00:00:00.000Z');

  // Persisted to locator SQLite as well.
  const verifyLocators = new AcpLocatorStore(join(dir, 'state'));
  const stored = verifyLocators.findByPublicId(rt.source, 'probe-info-1');
  verifyLocators.close();
  assert.equal(stored?.title, expectedTitle);
  assert.equal(stored?.updatedAt, expectedUpdatedAt);
});

test('R4/P1-1: external locator timestamp advance during initial in-flight load (before entry.rpc binds) does not mask stale snapshot', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true, sessionCapabilities: { list: {} } });

  const rtA = await mount('inflight-ts', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps, MOCK_LOAD_DELAY_MS: '180' },
  });
  const rtB = await mount('inflight-ts', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps },
  });

  const t1 = '2026-12-26T12:34:56.789Z';
  const t2 = '2026-12-26T12:34:56.790Z';
  const nativeFile = join(rtA.data, 'native.json');
  await writeFile(
    nativeFile,
    JSON.stringify({
      sessions: {
        'inflight-1': {
          cwd: dir,
          title: 'InFlight Session',
          updatedAt: t1,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
          ],
        },
      },
    }),
  );

  // 1. Instance A discovers session at .789Z (cold, not in managed yet).
  await rtA.adapter.list();

  // 2. Start Instance A's initial read() (180ms delayed session/load; entry.loading is set, entry.rpc is NOT bound yet!).
  const firstReadPromise = rtA.adapter.read('inflight-1');
  await new Promise((r) => setTimeout(r, 25));

  // 3. While Instance A's initial load is STILL in flight, native appends [Q2, A2] at .790Z,
  //    Instance B updates shared SQLite via list(), AND Instance A runs list() observing .790Z!
  await writeFile(
    nativeFile,
    JSON.stringify({
      sessions: {
        'inflight-1': {
          cwd: dir,
          title: 'InFlight Session',
          updatedAt: t2,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A' } },
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q2' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A2' } },
          ],
        },
      },
    }),
  );
  await rtB.adapter.list();
  await rtA.adapter.list();

  // Initial read resolves with the older [Q, A] snapshot that was in flight at .789Z.
  const firstRead = await firstReadPromise;
  assert.deepEqual(
    firstRead.messages.map((m) => m.text),
    ['Q', 'A'],
  );
  assert.equal(rtA.frames('session/load').length, 1);

  // 4. Subsequent read() on Instance A MUST observe shared locator .790Z > entry.info.updatedAt (.789Z),
  //    invalidate the stale snapshot, and reload complete [Q, A, Q2, A2]!
  const afterRead = await rtA.adapter.read('inflight-1');
  assert.deepEqual(
    afterRead.messages.map((m) => m.text),
    ['Q', 'A', 'Q2', 'A2'],
  );
  assert.equal(afterRead.session.updatedAt, t2);
  assert.equal(rtA.frames('session/load').length, 2);
});

test('R4/P1-2: session/load applies replay mode/config updates in received order before final load response', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true, sessionCapabilities: { list: {} } });
  const loadResponseSettings = JSON.stringify({
    configOptions: [
      {
        id: 'policy',
        category: 'mode',
        type: 'select',
        currentValue: 'ask',
        options: [
          { value: 'ask', name: 'Ask' },
          { value: 'plan', name: 'Plan' },
          { value: 'auto', name: 'Auto' },
        ],
      },
    ],
  });
  const rt = await mount('replay-order', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: caps,
      MOCK_ID: 'order-1',
      MOCK_SETTINGS: loadResponseSettings,
    },
  });

  await writeFile(
    join(rt.data, 'native.json'),
    JSON.stringify({
      sessions: {
        'order-1': {
          cwd: dir,
          title: 'Order Check',
          updatedAt: '2026-12-26T16:00:00.000Z',
          updates: [
            { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
            {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  id: 'policy',
                  category: 'mode',
                  type: 'select',
                  currentValue: 'ask',
                  options: [
                    { value: 'ask', name: 'Ask' },
                    { value: 'plan', name: 'Plan' },
                    { value: 'auto', name: 'Auto' },
                  ],
                },
              ],
            },
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } },
          ],
        },
      },
    }),
  );

  await rt.adapter.list();
  const detail = await rt.adapter.read('order-1');
  assert.equal(
    detail.replySelection?.permissionMode,
    'ask',
    'current_mode_update(plan) -> config_option_update(ask) -> load response(ask) must settle on ask, not inverted plan',
  );
});

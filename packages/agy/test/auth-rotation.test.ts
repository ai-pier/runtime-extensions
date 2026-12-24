import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import { UNIFIED_OAUTH_SESSION_FILENAME, readAgyAuthFingerprint } from '../src/auth-fingerprint.ts';
import { createAgyAdapter, type AgyRpc } from '../src/index.ts';
import { UNIFIED_OAUTH_FILENAME } from '../src/quota-identity.ts';
import { createTransportSlot } from '../src/transport-slot.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

async function writeUnifiedOAuth(
  profile: string,
  email: string,
  token: string,
  unified = true,
): Promise<void> {
  await writeFile(
    join(profile, UNIFIED_OAUTH_FILENAME),
    JSON.stringify({
      token,
      auth_method: 'consumer',
      unified,
      id_token_email: email,
    }),
  );
}

function makeClosableRpc(
  handler: Parameters<typeof mockRpc>[0],
  onClose?: () => void,
): {
  rpc: AgyRpc;
  calls: ReturnType<typeof mockRpc>['calls'];
  emit: ReturnType<typeof mockRpc>['emit'];
  isClosed: () => boolean;
  closeCount: () => number;
} {
  let closed = false;
  let closes = 0;
  const mocked = mockRpc(handler);
  const rpc: AgyRpc = {
    ...mocked.rpc,
    get closed() {
      return closed;
    },
    async close() {
      if (closed) return;
      closed = true;
      closes += 1;
      mocked.emit(null);
      onClose?.();
    },
  };
  return {
    rpc,
    calls: mocked.calls,
    emit: mocked.emit,
    isClosed: () => closed,
    closeCount: () => closes,
  };
}

test('readAgyAuthFingerprint detects account switches, re-logins, logouts, and rejects symlinks without leaking secrets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-fp-'));
  const profile = join(dir, 'profile');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missingDirFp1 = readAgyAuthFingerprint(profile);
  const missingDirFp2 = readAgyAuthFingerprint(profile);
  assert.match(missingDirFp1, /^[0-9a-f]{64}$/);
  assert.equal(missingDirFp1, missingDirFp2);

  await mkdir(profile, { recursive: true });
  const emptyProfileFp = readAgyAuthFingerprint(profile);
  assert.notEqual(emptyProfileFp, missingDirFp1);

  const secretA = 'ya29.super-secret-token-account-a';
  const emailA = 'AlphaUser@Example.COM';
  await writeUnifiedOAuth(profile, emailA, secretA);
  const fpA = readAgyAuthFingerprint(profile);
  assert.match(fpA, /^[0-9a-f]{64}$/);
  assert.notEqual(fpA, emptyProfileFp);
  assert.equal(fpA.includes('alphauser'), false);
  assert.equal(fpA.includes(secretA), false);
  assert.equal(fpA.includes(profile), false);

  // Same-length email overwrite immediately changes fingerprint even within same tick.
  await writeUnifiedOAuth(profile, 'BravoUser@Example.COM', 'ya29.super-secret-token-account-b');
  const fpB = readAgyAuthFingerprint(profile);
  assert.notEqual(fpB, fpA);

  // Companion session marker update also changes fingerprint (same-account re-login).
  const sessionPath = join(profile, UNIFIED_OAUTH_SESSION_FILENAME);
  await writeFile(sessionPath, '');
  const fpBWithSession = readAgyAuthFingerprint(profile);
  assert.notEqual(fpBWithSession, fpB);

  const future = new Date(Date.now() + 10_000);
  await utimes(sessionPath, future, future);
  const fpBRelogin = readAgyAuthFingerprint(profile);
  assert.notEqual(fpBRelogin, fpBWithSession);

  // Logout (unlink OAuth file) rotates fingerprint.
  await unlink(join(profile, UNIFIED_OAUTH_FILENAME));
  const fpLoggedOut = readAgyAuthFingerprint(profile);
  assert.notEqual(fpLoggedOut, fpBRelogin);

  // Symlink target must never be read or throw.
  const outsideTarget = join(dir, 'outside-secret.json');
  await writeFile(
    outsideTarget,
    JSON.stringify({ token: 'ya29.outside', unified: true, id_token_email: 'leak@example.com' }),
  );
  await symlink(outsideTarget, join(profile, UNIFIED_OAUTH_FILENAME));
  const fpSymlink = readAgyAuthFingerprint(profile);
  assert.match(fpSymlink, /^[0-9a-f]{64}$/);
  assert.notEqual(fpSymlink, fpLoggedOut);
});

test('account switch rotates both idle standard and full-access agy acp processes without leaking credentials', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-rotate-idle-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const secretOld = 'ya29.old-exhausted-secret';
  const secretNew = 'ya29.new-ultra-secret';
  await writeUnifiedOAuth(profile, 'exhausted@example.com', secretOld);

  let currentAccount = 'old';
  const spawned: Array<{
    id: number;
    skipPermissions: boolean;
    accountAtSpawn: string;
    isClosed: () => boolean;
  }> = [];

  const diagEvents: unknown[] = [];
  const onDiag = (message: unknown) => diagEvents.push(message);
  subscribe('ai-pier.agy.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy.observation', onDiag));

  const sidStd = randomUUID();
  const sidBypass = randomUUID();
  const sidNew = randomUUID();
  seedSummaryDb(profile, [
    { id: sidStd, cwd: work, title: 'Std Chat', updatedAt: '2026-12-24 17:17:00+00:00' },
    { id: sidBypass, cwd: work, title: 'Bypass Chat', updatedAt: '2026-12-24 18:05:00+00:00' },
  ]);

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts, onClose) => {
      const id = spawned.length + 1;
      const accountAtSpawn = currentAccount;
      const handle = makeClosableRpc((method) => {
        if (method === 'session/resume') {
          return { sessionId: opts.skipPermissions ? sidBypass : sidStd };
        }
        if (method === 'session/new') {
          return { sessionId: sidNew };
        }
        if (method === 'session/prompt') {
          if (accountAtSpawn === 'old' && currentAccount === 'new') {
            throw new PierError('agy_protocol', 'QUOTA_EXHAUSTED (stale old account)', 502);
          }
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/set_mode' || method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      spawned.push({
        id,
        skipPermissions: Boolean(opts.skipPermissions),
        accountAtSpawn,
        isClosed: handle.isClosed,
      });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Warm up both standard and bypass resident agy acp processes under the old account.
  await adapter.send(sidStd, 'turn on old std');
  await adapter.send(sidBypass, 'turn on old bypass', [], { permissionMode: 'full-access' });
  await delay(30);
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].skipPermissions, false);
  assert.equal(spawned[0].accountAtSpawn, 'old');
  assert.equal(spawned[1].skipPermissions, true);
  assert.equal(spawned[1].accountAtSpawn, 'old');

  // 2. Switch on-disk account to the new Ultra account while both processes are idle.
  currentAccount = 'new';
  await writeUnifiedOAuth(profile, 'ultra@example.com', secretNew);

  // 3. Continuing the old standard session must close stale standard + sibling bypass processes
  //    and spawn a fresh standard process bound to the new account.
  await adapter.send(sidStd, 'follow-up after account rotation');
  await delay(30);
  assert.equal(spawned[0].isClosed(), true, 'stale idle standard process must close');
  assert.equal(spawned[1].isClosed(), true, 'stale idle sibling bypass process must also close');
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].skipPermissions, false);
  assert.equal(spawned[2].accountAtSpawn, 'new');

  // 4. Creating a new full-access session must spawn a fresh bypass process on the new account.
  const created = await adapter.create!(work, 'fresh ultra task', [], {
    permissionMode: 'full-access',
  });
  assert.equal(created.nativeId, sidNew);
  assert.equal(spawned.length, 4);
  assert.equal(spawned[3].skipPermissions, true);
  assert.equal(spawned[3].accountAtSpawn, 'new');

  // 5. Diagnostics record rotation without leaking raw tokens or emails.
  const serializedDiag = JSON.stringify(diagEvents);
  assert.ok(
    diagEvents.some(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        (event as Record<string, unknown>).stage === 'transport-rotation' &&
        (event as Record<string, unknown>).reason === 'auth_changed',
    ),
  );
  assert.equal(serializedDiag.includes(secretOld), false);
  assert.equal(serializedDiag.includes(secretNew), false);
  assert.equal(serializedDiag.includes('exhausted@example.com'), false);
  assert.equal(serializedDiag.includes('ultra@example.com'), false);
});

test('account switch during an active turn never kills the active turn, serves new sessions on fresh process, and closes stale process once idle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-rotate-drain-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'old@example.com', 'ya29.old');

  const sidActive = randomUUID();
  const sidFresh = randomUUID();
  let finishActiveTurn!: (value: unknown) => void;
  const activePrompt = new Promise((resolve) => {
    finishActiveTurn = resolve;
  });

  const handles: Array<{ id: number; isClosed: () => boolean }> = [];
  const loadCallsByProcess: number[] = [];
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const handle = makeClosableRpc((method) => {
        if (method === 'session/new') {
          return { sessionId: id === 1 ? sidActive : sidFresh };
        }
        if (method === 'session/load') {
          loadCallsByProcess.push(id);
          return { sessionId: sidActive };
        }
        if (method === 'session/prompt') {
          return id === 1 ? activePrompt : { stopReason: 'end_turn' };
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({ id, isClosed: handle.isClosed });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Start an active turn on process #1 (old account).
  const first = await adapter.create!(work, 'long running task');
  assert.equal(first.nativeId, sidActive);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].isClosed(), false);

  // 2. Rotate account on disk while process #1 is mid-turn.
  await writeUnifiedOAuth(profile, 'new@example.com', 'ya29.new');

  // 3. New session creation must not be blocked and must run on brand-new process #2,
  //    while process #1 stays alive to finish its active turn.
  const second = await adapter.create!(work, 'new account session');
  assert.equal(second.nativeId, sidFresh);
  assert.equal(handles.length, 2);
  assert.equal(handles[0].isClosed(), false, 'active turn process must not be killed mid-turn');
  assert.equal(handles[1].isClosed(), false);

  const running = await adapter.read(sidActive);
  assert.equal(running.session.activity?.state, 'running');

  // 4. Finish the active turn on process #1 -> draining process #1 closes automatically.
  finishActiveTurn({ stopReason: 'end_turn' });
  await delay(40);
  assert.equal(handles[0].isClosed(), true, 'draining stale process must close once turn settles');
  assert.equal(handles[1].isClosed(), false, 'fresh process must stay healthy');

  const settled = await adapter.read(sidActive);
  assert.equal(settled.session.activity?.state, 'idle');
  assert.deepEqual(loadCallsByProcess, [2]);
});

test('QUOTA_EXHAUSTED after mid-turn account switch invalidates stale process without blind retries, while unchanged auth keeps process intact', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-quota-fail-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'old@example.com', 'ya29.old');

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Quota Session', updatedAt: '2026-12-24 22:40:00+00:00' },
  ]);

  let rejectTurn1!: (error: unknown) => void;
  const turn1Promise = new Promise((_resolve, reject) => {
    rejectTurn1 = reject;
  });
  let promptCallsOnProc1 = 0;
  let promptCallsOnProc2 = 0;
  const handles: Array<{ id: number; isClosed: () => boolean }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const handle = makeClosableRpc((method) => {
        if (method === 'session/resume') return { sessionId: sid };
        if (method === 'session/prompt') {
          if (id === 1) {
            promptCallsOnProc1 += 1;
            return turn1Promise;
          }
          promptCallsOnProc2 += 1;
          if (promptCallsOnProc2 === 1) {
            return { stopReason: 'end_turn' };
          }
          // Unchanged account genuine QUOTA_EXHAUSTED failure.
          return Promise.reject(
            new PierError('agy_protocol', 'QUOTA_EXHAUSTED (new account)', 502),
          );
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({ id, isClosed: handle.isClosed });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Start turn under old account on process #1.
  await adapter.send(sid, 'prompt before switch');
  assert.equal(handles.length, 1);

  // 2. Account switches while turn is in flight, then process #1 fails with QUOTA_EXHAUSTED.
  await writeUnifiedOAuth(profile, 'new@example.com', 'ya29.new');
  rejectTurn1(new PierError('agy_protocol', 'QUOTA_EXHAUSTED (old account)', 502));
  await delay(40);

  // Must NOT blindly retry session/prompt; stale process #1 must be retired & closed immediately.
  assert.equal(promptCallsOnProc1, 1);
  assert.equal(
    handles[0].isClosed(),
    true,
    'stale process must close when turn fails after switch',
  );

  // 3. User retries explicitly -> automatically launches fresh process #2 on new account.
  await adapter.send(sid, 'retry after switch');
  await delay(30);
  assert.equal(handles.length, 2);
  assert.equal(promptCallsOnProc2, 1);
  assert.equal(handles[1].isClosed(), false);

  // 4. Genuine QUOTA_EXHAUSTED without any disk account change must NOT kill or retry process #2.
  await assert.rejects(() => adapter.send(sid, 'genuine quota hit'), /QUOTA_EXHAUSTED/);
  await delay(30);
  assert.equal(promptCallsOnProc2, 2);
  assert.equal(handles.length, 2);
  assert.equal(handles[1].isClosed(), false);
});

test('transport slot guards in-flight connect race and active lease drain during auth rotation', async () => {
  let fingerprint = 'fp-a';
  let connectCount = 0;
  const handles: Array<{ id: number; isClosed: () => boolean }> = [];

  const slot = createTransportSlot({
    readAuthFingerprint: () => fingerprint,
    onFrame: () => {},
    connect: async (onClose) => {
      connectCount += 1;
      const id = connectCount;
      const handle = makeClosableRpc(() => ({}), onClose);
      handles.push({ id, isClosed: handle.isClosed });
      // Rotate credentials while connect #1 is still establishing -> must reopen once with fp-b.
      if (id === 1) {
        await delay(15);
        fingerprint = 'fp-b';
      }
      return handle.rpc;
    },
  });

  // 1. Connect #1 sees auth drift before resolving -> discarded, reopened once as connect #2.
  const leased = await slot.acquire();
  assert.equal(connectCount, 2);
  assert.equal(handles[0].isClosed(), true);
  assert.equal(handles[1].isClosed(), false);

  // 2. While `leased` holds an active in-flight lease on connect #2, auth rotates to fp-c.
  //    Another caller acquires connect #3 immediately, while connect #2 stays alive until release().
  fingerprint = 'fp-c';
  const fresh = await slot.acquire();
  assert.equal(connectCount, 3);
  assert.notEqual(fresh.rpc, leased.rpc);
  assert.equal(handles[1].isClosed(), false, 'in-flight leased RPC must not be closed prematurely');
  assert.equal(handles[2].isClosed(), false);

  leased.release();
  assert.equal(
    handles[1].isClosed(),
    true,
    'retired RPC must close as soon as last lease releases',
  );
  fresh.release();
  await slot.close();
});

test('reused connection hitting agy_auth_required retries once only when disk auth rotated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-required-retry-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'acct1@example.com', 'ya29.1');
  let connectCount = 0;
  let listCalls = 0;

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount += 1;
      const id = connectCount;
      const handle = makeClosableRpc(async (method) => {
        assert.equal(method, 'session/list');
        listCalls += 1;
        if (id === 1 && listCalls === 1) return { sessions: [] };
        if (id === 1 && listCalls === 2) {
          // Account rotates right during the in-flight RPC before it rejects with auth_required.
          await writeUnifiedOAuth(profile, 'acct2@example.com', 'ya29.2');
          throw new PierError('agy_auth_required', 'Agy CLI 未登录或凭据已失效。', 503);
        }
        if (id === 2 && listCalls === 3) return { sessions: [] };
        // Subsequent auth_required WITHOUT disk change must NOT retry or reconnect.
        throw new PierError('agy_auth_required', 'Agy CLI 未登录或凭据已失效。', 503);
      }, onClose);
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  await adapter.list(undefined, 'reconcile');
  assert.equal(connectCount, 1);

  // Mid-RPC rotation + auth_required on reused connection -> recovers once on process #2.
  const issues1: PierError[] = [];
  await adapter.list((err) => issues1.push(err), 'reconcile');
  assert.deepEqual(issues1, []);
  assert.equal(connectCount, 2);

  // Auth failure with unchanged disk state -> fails immediately without spawning process #3.
  const issues2: PierError[] = [];
  await adapter.list((err) => issues2.push(err), 'reconcile');
  assert.equal(issues2.length, 1);
  assert.equal(issues2[0].code, 'agy_auth_required');
  assert.equal(connectCount, 2);
});

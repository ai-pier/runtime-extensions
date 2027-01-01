import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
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

test('5 concurrent callers after account switch coalesce onto exactly one fresh process', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-5way-'));
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'acct1@example.com', 'ya29.1');
  let connectCount = 0;
  const handles: Array<{ id: number; isClosed: () => boolean }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount += 1;
      const id = connectCount;
      await delay(20);
      const handle = makeClosableRpc(() => ({ sessions: [] }), onClose);
      handles.push({ id, isClosed: handle.isClosed });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  await adapter.list(undefined, 'reconcile');
  assert.equal(connectCount, 1);

  await writeUnifiedOAuth(profile, 'acct2@example.com', 'ya29.2');
  const results = await Promise.all(
    Array.from({ length: 5 }, () => adapter.list(undefined, 'reconcile')),
  );
  assert.equal(results.length, 5);
  assert.equal(connectCount, 2, '5 concurrent post-rotation callers must spawn only 1 new process');
  assert.equal(handles[0].isClosed(), true);
  assert.equal(handles[1].isClosed(), false);
});

test('continuous auth churn during connect retries up to bound and never silently returns stale RPC', async () => {
  // Case A: 2 mid-connect rotations recover cleanly within maxReopens=3 and emit rotation callback.
  let fpA = 'fp-1';
  let connectsA = 0;
  let rotateEventsA = 0;
  const closedA: boolean[] = [];

  const slotA = createTransportSlot({
    readAuthFingerprint: () => fpA,
    onFrame: () => {},
    onAuthRotate: () => {
      rotateEventsA += 1;
    },
    connect: async (onClose) => {
      connectsA += 1;
      const idx = connectsA - 1;
      const handle = makeClosableRpc(() => ({}), onClose);
      closedA[idx] = false;
      const wrapped: AgyRpc = {
        ...handle.rpc,
        get closed() {
          return handle.isClosed();
        },
        async close() {
          await handle.rpc.close?.();
          closedA[idx] = true;
        },
      };
      await delay(10);
      if (connectsA === 1) fpA = 'fp-2';
      if (connectsA === 2) fpA = 'fp-3';
      return wrapped;
    },
  });

  const acquiredA = await slotA.acquire();
  assert.equal(connectsA, 3);
  assert.equal(rotateEventsA, 2);
  assert.equal(closedA[0], true);
  assert.equal(closedA[1], true);
  assert.equal(closedA[2], false);
  acquiredA.release();
  await slotA.close();

  // Case B: Unbounded churn exhausts reopen budget and throws instead of returning stale RPC.
  let fpB = 0;
  let connectsB = 0;
  const handlesB: Array<{ isClosed: () => boolean }> = [];
  const slotB = createTransportSlot({
    readAuthFingerprint: () => `churn-${fpB}`,
    onFrame: () => {},
    connect: async (onClose) => {
      connectsB += 1;
      const handle = makeClosableRpc(() => ({}), onClose);
      handlesB.push({ isClosed: handle.isClosed });
      await delay(5);
      fpB += 1;
      return handle.rpc;
    },
  });

  await assert.rejects(() => slotB.acquire(), { code: 'runtime_unavailable', status: 503 });
  assert.equal(connectsB, 4, 'initial connect + 3 bounded reopens');
  await slotB.close();
  assert.ok(
    handlesB.every((h) => h.isClosed()),
    'every abandoned stale connection must close',
  );
});

test('500ms slow close of stale idle process never blocks fresh session creation and converges on close()', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-slow-close-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'old@example.com', 'ya29.old');

  let connectCount = 0;
  let slowCloseStarted = false;
  let slowCloseFinished = false;
  const sid1 = randomUUID();
  const sid2 = randomUUID();

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount += 1;
      const id = connectCount;
      const base = makeClosableRpc((method) => {
        if (method === 'session/new') return { sessionId: id === 1 ? sid1 : sid2 };
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      if (id === 1) {
        let isClosed = false;
        const slowRpc: AgyRpc = {
          ...base.rpc,
          get closed() {
            return isClosed;
          },
          async close() {
            if (slowCloseStarted) return;
            slowCloseStarted = true;
            isClosed = true;
            base.emit(null);
            onClose?.();
            await delay(500);
            slowCloseFinished = true;
          },
        };
        return slowRpc;
      }
      return base.rpc;
    },
  });

  await adapter.create!(work, 'first session');
  await delay(30);
  assert.equal(connectCount, 1);

  await writeUnifiedOAuth(profile, 'new@example.com', 'ya29.new');
  const startedAt = Date.now();
  const created = await adapter.create!(work, 'fresh session must not wait 500ms');
  const elapsedMs = Date.now() - startedAt;

  assert.equal(created.nativeId, sid2);
  assert.equal(connectCount, 2);
  assert.equal(slowCloseStarted, true);
  assert.ok(elapsedMs < 350, `expected non-blocking creation (<350ms), got ${elapsedMs}ms`);
  assert.equal(slowCloseFinished, false, '500ms close should still be settling in background');

  await adapter.close?.();
  assert.equal(slowCloseFinished, true, 'adapter.close() must await all background closes');
});

test('readAgyAuthFingerprint enforces profile symlink fail-closed, handles atomic rename, 0-byte, chmod 000, and ignores ctime-only chmod', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-fs-edge-'));
  const realProfile = join(dir, 'real-profile');
  const profileLink = join(dir, 'profile-symlink');
  const ancestorTarget = join(dir, 'ancestor-real');
  const ancestorLink = join(dir, 'ancestor-link');
  const nestedProfile = join(ancestorTarget, 'cli-profile');
  await mkdir(realProfile, { recursive: true });
  await mkdir(nestedProfile, { recursive: true });
  await symlink(realProfile, profileLink);
  await symlink(ancestorTarget, ancestorLink);
  t.after(async () => {
    await chmod(join(realProfile, UNIFIED_OAUTH_FILENAME), 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Profile directory itself being a symlink fails closed and ignores target credential edits.
  await writeUnifiedOAuth(realProfile, 'target1@example.com', 'ya29.1');
  const symFp1 = readAgyAuthFingerprint(profileLink);
  await writeUnifiedOAuth(realProfile, 'target2@example.com', 'ya29.2');
  const symFp2 = readAgyAuthFingerprint(profileLink);
  assert.equal(symFp1, symFp2, 'symlinked profile directory must never read target OAuth file');

  // 2. Ancestor directory symlink (like /home -> /mnt/home) remains supported.
  const viaAncestorLink = join(ancestorLink, 'cli-profile');
  await writeUnifiedOAuth(nestedProfile, 'ancestor1@example.com', 'ya29.a1');
  const ancFp1 = readAgyAuthFingerprint(viaAncestorLink);
  await writeUnifiedOAuth(nestedProfile, 'ancestor2@example.com', 'ya29.a2');
  const ancFp2 = readAgyAuthFingerprint(viaAncestorLink);
  assert.notEqual(ancFp1, ancFp2);

  // 3. Atomic write+rename cleanly rotates fingerprint without transient unreadable state.
  const tmpFile = join(realProfile, '.oauth.tmp');
  await writeFile(
    tmpFile,
    JSON.stringify({
      token: 'ya29.atomic',
      unified: true,
      id_token_email: 'atomic@example.com',
    }),
  );
  const beforeRename = readAgyAuthFingerprint(realProfile);
  await rename(tmpFile, join(realProfile, UNIFIED_OAUTH_FILENAME));
  const afterRename = readAgyAuthFingerprint(realProfile);
  assert.notEqual(afterRename, beforeRename);

  // 4. ctime-only chmod change must NOT churn fingerprint.
  await chmod(join(realProfile, UNIFIED_OAUTH_FILENAME), 0o600);
  const fpChmod600 = readAgyAuthFingerprint(realProfile);
  await chmod(join(realProfile, UNIFIED_OAUTH_FILENAME), 0o640);
  const fpChmod640 = readAgyAuthFingerprint(realProfile);
  assert.equal(fpChmod640, fpChmod600, 'ctime-only chmod must not trigger false auth rotation');

  // 5. 0-byte file stays deterministic and never throws.
  await writeFile(join(realProfile, UNIFIED_OAUTH_FILENAME), '');
  const fpZero1 = readAgyAuthFingerprint(realProfile);
  const fpZero2 = readAgyAuthFingerprint(realProfile);
  assert.match(fpZero1, /^[0-9a-f]{64}$/);
  assert.equal(fpZero1, fpZero2);
  assert.notEqual(fpZero1, fpChmod640);

  // 6. chmod 000 (non-root) fails closed deterministically without throwing.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    await chmod(join(realProfile, UNIFIED_OAUTH_FILENAME), 0o000);
    const fpUnreadable = readAgyAuthFingerprint(realProfile);
    assert.match(fpUnreadable, /^[0-9a-f]{64}$/);
    assert.notEqual(fpUnreadable, fpZero1);
    await chmod(join(realProfile, UNIFIED_OAUTH_FILENAME), 0o600);
    assert.equal(readAgyAuthFingerprint(realProfile), fpZero1);
  }
});

test('pendingApprovals prevent premature kill, stale entry.rpc is skipped by setPermissionMode/loadReplaySnapshot, and drain-settled emits diagnostics', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-approval-drain-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'old@example.com', 'ya29.old');

  const sidApproval = randomUUID();
  const sidIdle = randomUUID();
  const sidFresh = randomUUID();
  seedSummaryDb(profile, [
    { id: sidIdle, cwd: work, title: 'Idle Loaded', updatedAt: '2026-12-24 22:00:00+00:00' },
  ]);

  let resolveApprovalPrompt!: (value: unknown) => void;
  const approvalPrompt = new Promise((resolve) => {
    resolveApprovalPrompt = resolve;
  });

  const diagEvents: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    if (message && typeof message === 'object') diagEvents.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.agy.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy.observation', onDiag));

  const setModeCallsByProcess: number[] = [];
  const loadCallsByProcess: number[] = [];
  const handles: Array<{
    id: number;
    emit: ReturnType<typeof mockRpc>['emit'];
    isClosed: () => boolean;
  }> = [];

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      const id = handles.length + 1;
      const handle = makeClosableRpc((method, params) => {
        if (method === 'session/new') {
          return { sessionId: id === 1 ? sidApproval : sidFresh };
        }
        if (method === 'session/resume') return { sessionId: String(params.sessionId) };
        if (method === 'session/set_mode') {
          setModeCallsByProcess.push(id);
          return {};
        }
        if (method === 'session/load') {
          loadCallsByProcess.push(id);
          return { sessionId: String(params.sessionId) };
        }
        if (method === 'session/prompt') {
          if (params.sessionId === sidApproval) {
            queueMicrotask(() => {
              handle.emit({
                jsonrpc: '2.0',
                id: 'perm-drain-1',
                method: 'session/request_permission',
                params: {
                  sessionId: sidApproval,
                  toolCall: { toolCallId: 'tc-1', name: 'run_command', title: 'echo hi' },
                  options: [
                    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
                  ],
                },
              });
            });
            return approvalPrompt;
          }
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      handles.push({ id, emit: handle.emit, isClosed: handle.isClosed });
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Load an idle session and start an approval-waiting session on process #1.
  await adapter.send(sidIdle, 'warm idle session');
  await delay(20);
  await adapter.create!(work, 'needs approval');
  const approvals = await adapter.inspectApprovals!(sidApproval);
  assert.equal(approvals.length, 1);

  // 2. Rotate account -> new session spawns process #2 immediately, while process #1 stays alive.
  await writeUnifiedOAuth(profile, 'new@example.com', 'ya29.new');
  const created = await adapter.create!(work, 'fresh session');
  assert.equal(created.nativeId, sidFresh);
  assert.equal(handles.length, 2);
  assert.equal(handles[0].isClosed(), false, 'process owning pending approval must not be killed');

  // 3. setPermissionMode and read(loadReplaySnapshot) on stale loaded sidIdle must NOT reuse stale process #1.
  await adapter.setPermissionMode!(sidIdle, 'accept-edits');
  assert.deepEqual(setModeCallsByProcess, [], 'must not send session/set_mode to stale process #1');

  await adapter.read(sidIdle);
  assert.deepEqual(loadCallsByProcess, [2], 'loadReplaySnapshot must move to fresh process #2');

  // 4. Decide approval on process #1 and finish turn -> process #1 reaps automatically with drain diagnostics.
  await adapter.decideApproval!(sidApproval, approvals[0].key, 'accept');
  assert.equal(handles[0].isClosed(), false, 'turn is still running after approval response');
  resolveApprovalPrompt({ stopReason: 'end_turn' });
  await delay(40);

  assert.equal(
    handles[0].isClosed(),
    true,
    'draining process must close once turn + approval settle',
  );
  assert.ok(
    diagEvents.some(
      (event) =>
        event.stage === 'transport-drain-settled' &&
        event.slot === 'standard' &&
        event.drainingCount === 0 &&
        typeof event.residedMs === 'number',
    ),
  );
});

test('send session/resume agy_auth_required retries once with draining=false only after rotation, and idle rotation invalidates modelCache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-send-resume-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'acct1@example.com', 'ya29.1');
  const sid1 = randomUUID();
  const sid2 = randomUUID();
  seedSummaryDb(profile, [
    { id: sid1, cwd: work, title: 'Session 1', updatedAt: '2026-12-24 22:10:00+00:00' },
    { id: sid2, cwd: work, title: 'Session 2', updatedAt: '2026-12-24 22:11:00+00:00' },
  ]);

  const diagEvents: Array<Record<string, unknown>> = [];
  const onDiag = (message: unknown) => {
    if (message && typeof message === 'object') diagEvents.push(message as Record<string, unknown>);
  };
  subscribe('ai-pier.agy.observation', onDiag);
  t.after(() => unsubscribe('ai-pier.agy.observation', onDiag));

  let connectCount = 0;
  let resumeCallsOn2 = 0;

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (_opts, onClose) => {
      connectCount += 1;
      const id = connectCount;
      const handle = makeClosableRpc(async (method, params) => {
        if (method === 'session/resume') {
          if (id === 1 && params.sessionId === sid1) return { sessionId: sid1 };
          if (id === 1 && params.sessionId === sid2) {
            // Account rotates during in-flight resume before rejecting with agy_auth_required.
            await writeUnifiedOAuth(profile, 'acct2@example.com', 'ya29.2');
            throw new PierError('agy_auth_required', 'Agy CLI 未登录或凭据已失效。', 503);
          }
          if (id === 2) {
            resumeCallsOn2 += 1;
            if (resumeCallsOn2 === 1) return { sessionId: sid2 };
            // Unchanged disk state -> must NOT retry.
            throw new PierError('agy_auth_required', 'Agy CLI 未登录或凭据已失效。', 503);
          }
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        if (method === 'session/close') return {};
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // Establish process #1 via sid1.
  await adapter.send(sid1, 'warm up');
  await delay(20);
  assert.equal(connectCount, 1);

  // Send to sid2 triggers mid-resume rotation + agy_auth_required -> releases lease before retiring (draining=false) and retries once on process #2.
  await adapter.send(sid2, 'resume on new account');
  await delay(20);
  assert.equal(connectCount, 2);
  const rotationEvent = diagEvents.find((event) => event.stage === 'transport-rotation');
  assert.ok(rotationEvent);
  assert.equal(rotationEvent.draining, false, 'self-lease must be released before retiring');

  // Unchanged disk auth hitting agy_auth_required on sid1 must NOT spawn process #3.
  await assert.rejects(() => adapter.send(sid1, 'no retry without rotation'), {
    code: 'agy_auth_required',
  });
  assert.equal(connectCount, 2);

  // Idle account rotation immediately invalidates modelCache before createModels reads it.
  const modelsCli = join(dir, 'mock-agy-models.mjs');
  const countFile = join(dir, 'models-calls.txt');
  await writeFile(
    modelsCli,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, '1\\n');
process.stdout.write('  gemini-4-neon (Gemini 4 Neon)\\n');
`,
    { mode: 0o755 },
  );
  const modelAdapter = createAgyAdapter({
    profile,
    executable: modelsCli,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => modelAdapter.close?.());

  await modelAdapter.createModels!(work);
  await modelAdapter.createModels!(work);
  const { readFile } = await import('node:fs/promises');
  assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);

  await writeUnifiedOAuth(profile, 'acct3@example.com', 'ya29.3');
  await modelAdapter.createModels!(work);
  assert.equal(
    (await readFile(countFile, 'utf8')).trim().split('\n').length,
    2,
    'idle account switch must invalidate modelCache immediately on next createModels()',
  );
});

test('slot.close() awaits slow in-flight connect retired mid-flight and its rpc.close(), and sync close errors never suppress onAuthRotate', async () => {
  // Case 1: Slow connect #1 retired before arrival must be fully awaited by slot.close().
  let fingerprint = 'fp-1';
  let connectCount = 0;
  let releaseConnect1!: () => void;
  const connect1Gate = new Promise<void>((resolve) => {
    releaseConnect1 = resolve;
  });
  let connect1Returned = false;
  let rpc1CloseFinished = false;
  let closeResolved = false;

  const slot = createTransportSlot({
    readAuthFingerprint: () => fingerprint,
    onFrame: () => {},
    connect: async (onClose) => {
      connectCount += 1;
      const id = connectCount;
      const base = makeClosableRpc(() => ({}), onClose);
      if (id === 1) {
        await connect1Gate;
        connect1Returned = true;
        let isClosed = false;
        return {
          ...base.rpc,
          get closed() {
            return isClosed;
          },
          async close() {
            if (isClosed) return;
            isClosed = true;
            base.emit(null);
            onClose?.();
            await delay(80);
            rpc1CloseFinished = true;
          },
        };
      }
      return base.rpc;
    },
  });

  // Start slow connect #1 under fp-1, then rotate to fp-2 and start caller #2 (retires in-flight #1).
  const firstAcquire = slot.acquire().catch((error: unknown) => error);
  await delay(10);
  assert.equal(connectCount, 1);

  fingerprint = 'fp-2';
  const secondAcquire = await slot.acquire();
  assert.equal(connectCount, 2);
  secondAcquire.release();

  // Call slot.close() while retired connect #1 is still in flight.
  const closing = slot.close().then(() => {
    closeResolved = true;
  });
  await delay(30);
  assert.equal(connect1Returned, false);
  assert.equal(closeResolved, false, 'slot.close() must wait for retired in-flight connect #1');

  // Release connect #1 -> slot.close() must also wait for rpc1.close() (80ms) before resolving.
  releaseConnect1();
  await delay(20);
  assert.equal(connect1Returned, true);
  assert.equal(rpc1CloseFinished, false);
  assert.equal(closeResolved, false, 'slot.close() must wait for rpc1.close() after late arrival');

  await closing;
  assert.equal(rpc1CloseFinished, true);
  assert.equal(closeResolved, true);
  const firstResult = await firstAcquire;
  assert.ok(firstResult instanceof PierError || (firstResult && typeof firstResult === 'object'));

  // Case 2: Synchronous throw inside rpc.close() during mid-connect rotation must NOT bypass onAuthRotate.
  let fp2 = 'sync-1';
  let rotateCalls = 0;
  let connects2 = 0;
  const slot2 = createTransportSlot({
    readAuthFingerprint: () => fp2,
    onFrame: () => {},
    onAuthRotate: () => {
      rotateCalls += 1;
    },
    connect: async (onClose) => {
      connects2 += 1;
      const base = makeClosableRpc(() => ({}), onClose);
      if (connects2 === 1) {
        await delay(10);
        fp2 = 'sync-2';
        return {
          ...base.rpc,
          close() {
            throw new Error('sync close boom');
          },
        };
      }
      return base.rpc;
    },
  });

  const acquired2 = await slot2.acquire();
  assert.equal(connects2, 2);
  assert.equal(rotateCalls, 1, 'synchronous rpc.close() throw must not skip onAuthRotate');
  acquired2.release();
  await slot2.close();
});

test('direct read() on a stale loaded session replays on fresh process with empty mcpServers, closes it after replay, and preserves currentSettings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-auth-stale-replay-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeUnifiedOAuth(profile, 'old@example.com', 'ya29.old');

  const sid = randomUUID();
  seedSummaryDb(profile, [
    { id: sid, cwd: work, title: 'Loaded Stale Replay', updatedAt: '2026-12-24 23:00:00+00:00' },
  ]);

  const loadCalls: Array<{ processId: number; mcpServers: unknown }> = [];
  const closeCalls: Array<{ processId: number; sessionId: unknown }> = [];
  let connectCount = 0;

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    mcp: {
      servers: () => ({ pier: { command: '/usr/bin/env', args: ['node', 'mcp.js'] } }),
      remember: () => {},
      access: () => 'read-write',
    },
    connectRpc: async (_opts, onClose) => {
      connectCount += 1;
      const id = connectCount;
      const handle = makeClosableRpc((method, params) => {
        if (method === 'session/resume') {
          return {
            sessionId: sid,
            modes: { currentModeId: 'accept-edits', availableModes: [] },
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              ],
            },
          };
        }
        if (method === 'session/set_mode') return {};
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        if (method === 'session/load') {
          loadCalls.push({ processId: id, mcpServers: params.mcpServers });
          return {
            sessionId: sid,
            modes: { currentModeId: 'default', availableModes: [] },
            models: {
              currentModelId: 'gemini-4-neon-low',
              availableModels: [
                { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              ],
            },
          };
        }
        if (method === 'session/close') {
          closeCalls.push({ processId: id, sessionId: params.sessionId });
          return {};
        }
        throw new Error('Unexpected method: ' + method);
      }, onClose);
      return handle.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // 1. Load session on process #1 with accept-edits + high model settings.
  await adapter.send(sid, 'initial prompt', [], { permissionMode: 'accept-edits' });
  await delay(20);
  assert.equal(connectCount, 1);

  // 2. Rotate account and call adapter.read(sid) DIRECTLY (no prior setPermissionMode).
  await writeUnifiedOAuth(profile, 'new@example.com', 'ya29.new');
  const detail = await adapter.read(sid);

  assert.equal(connectCount, 2, 'read() must fall back to fresh process #2');
  assert.deepEqual(loadCalls, [{ processId: 2, mcpServers: [] }]);
  assert.ok(
    closeCalls.some((c) => c.processId === 2 && c.sessionId === sid),
    'fresh process #2 must receive session/close after read-only replay',
  );
  assert.equal(
    detail.replySelection?.permissionMode,
    'accept-edits',
    'cold replay on process #2 must not clobber remembered permissionMode with default',
  );
  assert.equal(
    detail.replySelection?.effort,
    'high',
    'cold replay on process #2 must not clobber remembered effort with cold replay default',
  );
});

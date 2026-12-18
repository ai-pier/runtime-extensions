import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '@ai-pier/core/service';
import { AcpLocatorStore } from '../src/locator.ts';

import { fixture } from './fixture.ts';

test('round-2 review regressions: OpenCode MCP tier process isolation, native continuation cache invalidation, and additionalDirectories protection', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    mcpCapabilities: {},
  });

  // 1. OpenCode isolates child processes per MCP access tier (none vs read vs read-write) on the SAME cwd.
  const openOpts = { preset: 'opencode', env: { MOCK_CAPS: caps } };
  const open1 = await mount('opencode-iso', openOpts);
  const svc1 = new PierService([open1], () => true);

  const rw = await (
    await svc1.prepareCreate(
      'acp-opencode',
      dir,
      randomUUID(),
      'rw turn',
      undefined,
      undefined,
      'read-write',
    )
  ).deliver();
  await open1.finished(rw);
  const plain = await (
    await svc1.prepareCreate('acp-opencode', dir, randomUUID(), 'plain turn')
  ).deliver();
  await open1.finished(plain);
  const ro = await (
    await svc1.prepareCreate(
      'acp-opencode',
      dir,
      randomUUID(),
      'ro turn',
      undefined,
      undefined,
      'read',
    )
  ).deliver();
  await open1.finished(ro);

  const newFrames = open1.frames('session/new');
  assert.equal(newFrames.length, 3);
  const pids = new Set(newFrames.map((f) => f.pid));
  assert.equal(
    pids.size,
    3,
    `expected 3 distinct OpenCode PIDs for read-write/none/read tiers, got ${JSON.stringify(newFrames.map((f) => f.pid))}`,
  );
  await open1.close();

  // After cold restart, read-write and none sessions STILL reopen in separate OpenCode processes with exact mcpServers!
  const open2 = await mount('opencode-iso', openOpts);
  const svc2 = new PierService([open2], () => true);
  await svc2.read(rw.sessionId);
  await svc2.read(plain.sessionId);
  const loadFrames = open2.frames('session/load');
  assert.equal(loadFrames.length, 2);
  assert.notEqual(
    loadFrames[0]!.pid,
    loadFrames[1]!.pid,
    'reopened read-write and plain OpenCode sessions must stay in separate child processes',
  );
  assert.equal((loadFrames[0]!.params.mcpServers as unknown[]).length, 1);
  assert.equal((loadFrames[1]!.params.mcpServers as unknown[]).length, 0);
  await open2.close();

  // 2. Native CLI appending a new turn + advancing updatedAt invalidates Pier's cached snapshot on next list().
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const gem = await mount('native-refresh', gemOpts);
  const gemSvc = new PierService([gem], () => true);
  const g1 = await (
    await gemSvc.prepareCreate('acp-gemini', dir, randomUUID(), 'first from pier')
  ).deliver();
  await gem.finished(g1);
  const beforeNative = await gemSvc.read(g1.sessionId);
  assert.equal(beforeNative.messages.length, 2);

  // Simulate native CLI appending turn 2 to native.json with a newer updatedAt timestamp.
  const nativeFile = join(gem.data, 'native.json');
  const nativeStore = JSON.parse(await readFile(nativeFile, 'utf8')) as {
    sessions: Record<
      string,
      { cwd: string; updatedAt?: string; updates: unknown[]; additionalDirectories?: string[] }
    >;
  };
  const nativeEntry = nativeStore.sessions['session-1']!;
  nativeEntry.updates.push(
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'second from native cli' },
    },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native cli answer' } },
  );
  nativeEntry.updatedAt = new Date(Date.now() + 60_000).toISOString();
  // Also seed an external multi-directory session to verify additionalDirectories guard!
  nativeStore.sessions['ext-multidir'] = {
    cwd: dir,
    updatedAt: new Date(Date.now() + 60_000).toISOString(),
    additionalDirectories: ['/external/authorized-elsewhere'],
    updates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'external turn' } },
    ],
  };
  await writeFile(nativeFile, JSON.stringify(nativeStore));

  // Directory refresh picks up the newer updatedAt and invalidates idle snapshot cache.
  const listed = await gemSvc.list();
  assert.ok(listed.sessions.some((s) => s.nativeId === 'ext-multidir'));

  const afterNative = await gemSvc.read(g1.sessionId);
  assert.deepEqual(
    afterNative.messages.map((m) => m.text),
    ['first from pier', 'reply: first from pier', 'second from native cli', 'native cli answer'],
  );

  // 3. External session with additionalDirectories MUST NOT trigger destructive session/load before OR after restart.
  const extPublicId = listed.sessions.find((s) => s.nativeId === 'ext-multidir')!.id;
  const loadsBeforeExt = gem.frames('session/load').length;
  await assert.rejects(() => gemSvc.read(extPublicId), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  await assert.rejects(() => gemSvc.prepareSend(extPublicId, 'try send').then((p) => p.deliver()), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  assert.equal(
    gem.frames('session/load').length,
    loadsBeforeExt,
    'must NEVER send session/load for sessions carrying unauthorized additionalDirectories',
  );
  await gem.close();

  // After cold restart (without calling list() first!), persisted additionalDirectories STILL guards against session/load!
  const gemReopened = await mount('native-refresh', gemOpts);
  const gemSvc2 = new PierService([gemReopened], () => true);
  await assert.rejects(() => gemSvc2.read(extPublicId), {
    code: 'session_additional_directories_unsupported',
    status: 409,
  });
  assert.equal(gemReopened.frames('session/load').length, 0);
  await gemReopened.close();

  // 4. Without session/list (e.g. Gemini CLI), a single expired/broken locator returning -32603 must NOT break listing healthy or new sessions.
  const gemNoListCaps = JSON.stringify({ loadSession: true });
  const gemNoList1 = await mount('gemini-broken-record', {
    preset: 'gemini',
    env: { MOCK_CAPS: gemNoListCaps },
  });
  const gemNoListSvc1 = new PierService([gemNoList1], () => true);
  const expiredSession = await (
    await gemNoListSvc1.prepareCreate('acp-gemini', dir, randomUUID(), 'old expired session')
  ).deliver();
  await gemNoList1.finished(expiredSession);
  const healthySession = await (
    await gemNoListSvc1.prepareCreate('acp-gemini', dir, randomUUID(), 'healthy session')
  ).deliver();
  await gemNoList1.finished(healthySession);
  await gemNoList1.close();

  // Restart with the first session failing session/load with Gemini-style -32603 Internal error.
  const gemNoList2 = await mount('gemini-broken-record', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: gemNoListCaps,
      MOCK_LOAD_ERRORS: JSON.stringify({
        [expiredSession.nativeId]: {
          code: -32603,
          message: 'Internal error',
          data: { details: `Invalid session identifier: ${expiredSession.nativeId}` },
        },
      }),
    },
  });
  const gemNoListSvc2 = new PierService([gemNoList2], () => true);
  const partialList = await gemNoListSvc2.list();
  assert.deepEqual(
    partialList.sessions.map((s) => s.id),
    [healthySession.sessionId],
    'healthy session must still appear when another locator fails with -32603',
  );
  assert.equal(partialList.issues.length, 1);
  assert.equal(partialList.issues[0]!.code, 'acp_protocol');

  // Creating a brand-new session still shows up in list alongside the healthy session!
  const brandNew = await (
    await gemNoListSvc2.prepareCreate('acp-gemini', dir, randomUUID(), 'brand new session')
  ).deliver();
  await gemNoList2.finished(brandNew);
  const listWithNew = await gemNoListSvc2.list();
  assert.deepEqual(
    listWithNew.sessions.map((s) => s.id).sort(),
    [brandNew.sessionId, healthySession.sessionId].sort(),
  );
  // Generic -32603 must NOT have auto-deleted the locator record; direct strict list() without reportIssue still throws!
  const locatorsAfter = new AcpLocatorStore(join(dir, 'state'));
  assert.ok(locatorsAfter.findByPublicId(gemNoList2.source, expiredSession.nativeId));
  locatorsAfter.close();
  await assert.rejects(() => gemNoList2.adapter.list(), { code: 'acp_protocol', status: 502 });
});

test('ACP forwards SessionMcpScope across create & restart load, and propagates early session/prompt rejections', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    mcpCapabilities: {},
  });
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const first = await mount('mcp-scope', gemOpts);
  const svc1 = new PierService([first], () => true);

  const createReqId = randomUUID();
  const created = await (
    await svc1.prepareCreate(
      'acp-gemini',
      dir,
      createReqId,
      'scoped hello',
      undefined,
      undefined,
      'read-write',
    )
  ).deliver();
  await first.finished(created);

  assert.ok(
    first.mcpCalls.some(
      (c) =>
        c.kind === 'servers' && c.access === 'read-write' && c.scope?.requestId === createReqId,
    ),
    'session/new must pass { requestId } to mcp.servers',
  );
  assert.ok(
    first.mcpCalls.some(
      (c) =>
        c.kind === 'remember' &&
        c.key === created.nativeId &&
        c.access === 'read-write' &&
        c.scope?.requestId === createReqId,
    ),
    'create must pass { requestId } to mcp.remember',
  );

  // Immediate -32602 rejection on session/prompt must reject deliver() rather than returning a fake Receipt
  await assert.rejects(
    () => svc1.prepareSend(created.sessionId, 'reject-prompt').then((p) => p.deliver()),
    { code: 'invalid_request', status: 400 },
  );
  // Session remains healthy and accepts subsequent prompts cleanly after an early rejection
  const followUp = await (await svc1.prepareSend(created.sessionId, 'after reject')).deliver();
  await first.finished(followUp);
  await first.close();

  // After cold restart without session/list, list() calls session/load and MUST forward { nativeId } to mcp.servers
  const second = await mount('mcp-scope', gemOpts);
  const svc2 = new PierService([second], () => true);
  const catalog = await svc2.list();
  assert.equal(catalog.sessions.length, 1);
  assert.ok(
    second.mcpCalls.some(
      (c) =>
        c.kind === 'servers' && c.access === 'read-write' && c.scope?.nativeId === created.nativeId,
    ),
    'cold-restart session/load must pass { nativeId } to mcp.servers to preserve restricted MCP scope',
  );
});

import assert from 'node:assert/strict';
import { randomUUID as uid } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, appendAttachmentsToText, type ReplyImage } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCodexAdapter, type CodexRpc } from '../packages/codex/src/index.ts';
import { createClaudeCompatibleAdapter, type Registration } from '../packages/claude/src/index.ts';
import { createAgyAdapter } from '../packages/agy/src/index.ts';
import { createAgyAppAdapter } from '../packages/agy/src/app.ts';
import type { AgyAppBridge } from '../packages/agy/src/app-bridge.ts';
import { createPiAdapter } from '../packages/pi/src/index.ts';
import { createZCodeAdapter } from '../packages/zcode/src/index.ts';
import { createDshAdapter } from '../packages/dsh/src/index.ts';
import { fixture as acpFixture } from '../packages/acp/test/fixture.ts';
import { seedAppDb } from '../packages/agy/test/app-fixture.ts';
import { mockRpc } from '../packages/agy/test/mock-rpc.ts';
import { mockPi } from '../packages/pi/test/mock-pi.ts';
import { sqliteFixture } from '../packages/zcode/test/sqlite-fixture.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const dshMock = fileURLToPath(new URL('../packages/dsh/test/mock-dsh-acp.mjs', import.meta.url));
const zcodeMock = fileURLToPath(new URL('../packages/zcode/test/mock-zcode.mjs', import.meta.url));
const tinyPng: ReplyImage = {
  mediaType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
};

async function waitFor(check: () => Promise<boolean> | boolean, label: string, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(30)) if (await check()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

const claudeCli = `#!/usr/bin/env node
import { randomUUID as u } from 'node:crypto'; import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
const sid = process.argv[process.argv.indexOf('--resume') + 1], f = 'projects/project/' + sid + '.jsonl', reg = 'sessions/' + process.pid + '.json';
const sr = (s) => writeFileSync(reg, JSON.stringify({ sessionId: sid, pid: process.pid, startedAt: 1, status: s })), out = (r) => console.log(JSON.stringify({ session_id: sid, ...r }));
const put = (type, message, uuid = u()) => { const p = JSON.parse(readFileSync(f, 'utf8').trim().split('\\n').at(-1)); appendFileSync(f, JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), isSidechain: false, parentUuid: p.uuid, type, uuid, message }) + '\\n'); };
sr('idle'); process.on('exit', () => rmSync(reg, { force: true }));
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line); if (m.type === 'control_request') { console.log(JSON.stringify({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success' } })); sr('idle'); out({ type: 'result', uuid: u(), subtype: 'error_during_execution', is_error: true }); continue; }
  const c = m.message.content, txt = Array.isArray(c) ? c.map((p) => (p.type === 'text' ? p.text : '[img]')).join(' ') : String(c);
  appendFileSync('writes.jsonl', JSON.stringify({ uuid: m.uuid, txt }) + '\\n'); sr('busy'); out({ type: 'system', subtype: 'init' }); put('user', m.message, m.uuid); out({ ...m, isReplay: true }); put('assistant', { role: 'assistant', model: 'fixture', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ack:' + txt }] }); sr('idle'); out({ type: 'result', uuid: u(), subtype: 'success', is_error: false });
}
`;

function createCodexFixture(cwd: string) {
  const nativeId = uid();
  type Turn = {
    id: string;
    status: 'completed' | 'inProgress' | 'interrupted';
    items: Array<Record<string, unknown>>;
  };
  const turns: Turn[] = [
    {
      id: 'turn-seed',
      status: 'completed',
      items: [
        { id: 'u0', type: 'userMessage', content: [{ type: 'text', text: 'seed' }] },
        { id: 'a0', type: 'agentMessage', text: 'reply' },
      ],
    },
  ];
  const state = {
    statusType: 'idle' as 'idle' | 'active',
    activeFlags: [] as string[],
    turns,
    queued: [] as Array<{ id: string; clientUserMessageId: string; text: string }>,
    calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  };
  const listeners = new Set<(f: unknown) => void>();
  const emit = (f: unknown) => listeners.forEach((fn) => fn(f));
  const hdr = () => ({
    id: nativeId,
    cwd,
    updatedAt: Math.floor(Date.now() / 1000),
    preview: 'Codex E2',
    status: {
      type: state.statusType,
      ...(state.activeFlags.length ? { activeFlags: state.activeFlags } : {}),
    },
  });
  const rpc: CodexRpc = {
    experimentalApi: true,
    observe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    async respond(id) {
      emit({ method: 'serverRequest/resolved', params: { threadId: nativeId, requestId: id } });
      state.activeFlags = [];
      state.statusType = 'idle';
      const cur = turns.find((x) => x.status === 'inProgress');
      if (cur) cur.status = 'completed';
    },
    async request(method, params = {}) {
      state.calls.push({ method, params });
      if (method === 'thread/list') return { data: [hdr()] };
      if (method === 'thread/loaded/list') return { data: [nativeId], nextCursor: null };
      const qEntries = () =>
        state.queued.map((q) => ({
          id: q.id,
          clientUserMessageId: q.clientUserMessageId,
          input: [{ type: 'text', text: q.text }],
        }));
      if (method === 'thread/queue/list') return { data: qEntries(), nextCursor: null };
      if (method === 'thread/read')
        return { thread: { ...hdr(), turns, queuedSubmissions: qEntries() } };
      const input = (params.input as Array<{ type: string; text?: string }>) ?? [];
      const cid =
        typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId : uid();
      if (method === 'thread/queue/add') {
        const text = input.find((p) => p.type === 'text')?.text ?? '';
        const q = { id: `nq-${state.queued.length + 1}`, clientUserMessageId: cid, text };
        state.queued.push(q);
        return {
          queuedSubmission: { id: q.id, clientUserMessageId: cid, input: [{ type: 'text', text }] },
        };
      }
      if (method === 'turn/start') {
        const turnId = `turn-${turns.length}`;
        const items = [
          { id: `u-${cid}`, type: 'userMessage', sourceMessageId: cid, content: input },
          { id: `a-${cid}`, type: 'agentMessage', text: `ok:${turnId}` },
        ];
        turns.push({ id: turnId, status: 'completed', items });
        emit({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: turnId } } });
        return { turn: { id: turnId, status: 'completed', items } };
      }
      if (method === 'turn/steer') {
        const turnId = String(params.expectedTurnId ?? '');
        const t = turns.find((x) => x.id === turnId && x.status === 'inProgress');
        if (!t) throw new PierError('turn_changed', 'turn ended', 409);
        t.items.push({ id: `s-${cid}`, type: 'userMessage', sourceMessageId: cid, content: input });
        emit({ method: 'item/completed', params: { threadId: nativeId, turnId } });
        return { turnId };
      }
      if (method === 'turn/interrupt') {
        const turnId = String(params.turnId ?? '');
        const t = turns.find((x) => x.id === turnId && x.status === 'inProgress');
        if (!t) throw new PierError('turn_changed', 'turn ended', 409);
        t.status = 'interrupted';
        state.statusType = 'idle';
        state.activeFlags = [];
        emit({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: turnId } } });
        return {};
      }
      throw new Error(`Unexpected Codex RPC: ${method}`);
    },
  };
  return {
    nativeId,
    state,
    emit,
    openAdapter: () => createCodexAdapter({ home: cwd, rpc }),
    startTurn(turnId: string, flags: string[] = []) {
      state.statusType = 'active';
      state.activeFlags = flags;
      turns.push({
        id: turnId,
        status: 'inProgress',
        items: [
          { id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: turnId }] },
        ],
      });
      emit({ method: 'turn/started', params: { threadId: nativeId, turn: { id: turnId } } });
    },
  };
}

async function mountEightRuntimes(t: TestContext, root: string) {
  const at = (...s: string[]) => join(root, ...s);
  const agyAppId = uid();
  const agyAppLogs = at('agy-app', 'brain', agyAppId, '.system_generated', 'logs');
  const [codexDir, claudeDir, agyDir, agyAppDir] = [
    at('codex'),
    at('claude'),
    at('agy'),
    at('agy-app'),
  ];
  const relDirs =
    'codex claude/sessions claude/projects/project agy agy-app-work dsh/repo dsh/home/sessions/.segments';
  await Promise.all(
    [...relDirs.split(' ').map((p) => at(p)), agyAppLogs].map((d) => mkdir(d, { recursive: true })),
  );

  const codex = createCodexFixture(codexDir);
  const claudeExe = join(claudeDir, 'claude-cli.mjs');
  const claudeId = uid();
  const nowIso = new Date().toISOString();
  await writeFile(claudeExe, claudeCli, { mode: 0o700 });
  const cRow = {
    type: 'user',
    uuid: uid(),
    sessionId: claudeId,
    cwd: claudeDir,
    timestamp: nowIso,
  };
  const cMsg = { role: 'user', content: 'seed' };
  await writeFile(
    join(claudeDir, 'projects/project', `${claudeId}.jsonl`),
    `${JSON.stringify({ ...cRow, isSidechain: false, parentUuid: null, message: cMsg })}\n`,
  );
  const claude = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile: claudeDir,
    executable: claudeExe,
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => {
      const rows: Registration[] = readdirSync(join(claudeDir, 'sessions')).map((n) =>
        JSON.parse(readFileSync(join(claudeDir, 'sessions', n), 'utf8')),
      );
      return {
        reportsStatus: false,
        sessions: rows.length ? new Map([[claudeId, rows]]) : new Map(),
      };
    },
  });

  const agyId = uid();
  const agyPrompts: number[] = [];
  const agyMock = mockRpc((m, p) =>
    m === 'session/new'
      ? { sessionId: agyId }
      : m === 'session/prompt'
        ? (agyPrompts.push(((p.prompt as unknown[]) ?? []).length), { stopReason: 'end_turn' })
        : {},
  );
  const agy = createAgyAdapter({
    profile: agyDir,
    rpc: agyMock.rpc,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  await agy.create!(agyDir, 'agy seed', [], undefined, { requestId: uid() });

  seedAppDb(agyAppDir, [
    {
      id: agyAppId,
      title: 'Agy App E2',
      cwd: at('agy-app-work'),
      updatedAt: nowIso,
      appDataDir: basename(agyAppDir),
    },
  ]);
  const appLog = join(agyAppLogs, 'transcript_full.jsonl');
  const appRow = (step_index: number, text: string) =>
    JSON.stringify({
      step_index,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    });
  await writeFile(appLog, `${appRow(0, 'seed')}\n`);
  const agyAppSent: string[] = [];
  const bridge: AgyAppBridge = {
    health: async () => ({ ok: true, protocolVersion: 1, canSend: true, canCreate: true }),
    send: async (input) => {
      agyAppSent.push(input.text);
      await writeFile(
        appLog,
        `${readFileSync(appLog, 'utf8')}${appRow(agyAppSent.length, input.text)}\n`,
      );
      return { conversationId: input.conversationId };
    },
    create: async () => {
      throw new Error('unexpected create');
    },
  };
  const agyApp = createAgyAppAdapter({
    profile: agyAppDir,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });

  const acp = await acpFixture(t);
  const acpCaps =
    '{"loadSession":true,"sessionCapabilities":{"list":{}},"promptCapabilities":{"image":true}}';
  const acpRt = await acp.mount('e2-acp', { preset: 'gemini', env: { MOCK_CAPS: acpCaps } });
  await acpRt.finished(await acpRt.adapter.create!(acp.dir, 'acp seed'));

  const piMock = await mockPi();
  const pi = createPiAdapter({ ...piMock.options, authorizeResume: async () => true });
  await pi.create!(piMock.cwd, 'pi seed', [], undefined, { requestId: uid() });

  const zf = await sqliteFixture();
  const zcodeExe = join(zf.root, 'zcode');
  await copyFile(zcodeMock, zcodeExe);
  await chmod(zcodeExe, 0o755);
  zf.writer.prepare('UPDATE session SET directory=? WHERE id=?').run(zf.root, 's');
  const zcode = createZCodeAdapter({
    dbPath: zf.dbPath,
    executable: zcodeExe,
    env: { PATH: process.env.PATH },
  });

  const dsh = createDshAdapter({
    executable: process.execPath,
    args: [dshMock],
    profile: at('dsh/home'),
  });
  const dshSeed = await dsh.create!(at('dsh/repo'), 'dsh seed', [], undefined, {
    requestId: uid(),
  });
  await waitFor(
    async () => (await dsh.read(dshSeed.nativeId)).session.activity?.state === 'idle',
    'dsh',
  );
  const otherBindings = [
    ...[claude, agy, agyApp, pi, zcode, dsh].map((adapter) => ({
      adapter,
      source: `e2-${adapter.agent}`,
      identityNamespace: adapter.agent,
    })),
    acpRt,
  ];
  const makeBindings = () => [
    { adapter: codex.openAdapter(), source: 'e2-codex', identityNamespace: 'codex' },
    ...otherBindings,
  ];
  t.after(async () => {
    for (const b of [...otherBindings].reverse()) await b.adapter.close?.();
    await Promise.all([piMock.close(), zf.close()]);
  });
  return { codexDir, codex, claudeDir, agyPrompts, agyAppSent, acpRt, zcode, makeBindings };
}

test(
  'E2-01/E2-03/E2-04/E2-05 (W+H+N+R): 8-runtime send/non-merge, Steer/Queue/Steer & non-steer gate, queue coexist/FIFO/restart, and stale-turn guards',
  { timeout: 150_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-runtime-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDir = join(root, 'hub-state');
    const env = await mountEightRuntimes(t, root);

    const bootHub = async () => {
      const bindings = env.makeBindings();
      const journal = new SendJournal(stateDir);
      const app = buildServer({ service: new PierService(bindings, () => true), journal, webRoot });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      const client = new PierClient({ baseUrl, token: journal.token });
      const close = async () => {
        await app.close();
        await bindings[0]!.adapter.close?.();
        journal.close();
      };
      return { app, journal, baseUrl, client, close };
    };
    let hub = await bootHub();
    t.after(() => hub.close());

    const rpcCount = (m: string) => env.codex.state.calls.filter((x) => x.method === m).length;
    const qOpt = { delivery: { mode: 'queue' as const } };
    const byAgent = new Map((await hub.client.list()).sessions.map((s) => [s.agent, s.id]));
    assert.equal(byAgent.size, 8, `Expected 8 runtimes, got ${[...byAgent.keys()].join(',')}`);
    const attach = { id: 'a1', name: 'notes.txt', path: join(root, 'notes.txt'), size: 12 };
    const attachText = appendAttachmentsToText(
      'payload-with-attachment',
      [{ ...attach, mediaType: 'text/plain', sha256: 'a'.repeat(64) }],
      'en',
    );
    const imgCapable = new Set(['codex', 'claude', 'agy', 'agy-app', 'acp-gemini', 'pi']);
    for (const [agent, sid] of byAgent) {
      const settle = async (r: Awaited<ReturnType<PierClient['send']>>) => {
        if (agent === 'acp-gemini') await env.acpRt.finished(r);
        if (agent === 'dsh')
          await waitFor(
            async () => (await hub.client.read(sid)).session.activity.state === 'idle',
            'dsh',
          );
      };
      const [req1, req2] = [uid(), uid()];
      const r1 = await hub.client.send(sid, attachText, req1, {
        images: imgCapable.has(agent) ? [tinyPng] : undefined,
      });
      await settle(r1);
      const r2 = await hub.client.send(sid, attachText, req2);
      await settle(r2);
      if (r1.clientMessageId || r2.clientMessageId)
        assert.notEqual(r1.clientMessageId, r2.clientMessageId);
      assert.equal((await hub.client.operation(req1)).state, 'completed');
      assert.equal((await hub.client.operation(req2)).state, 'completed');
    }
    const zcodeId = byAgent.get('zcode')!;
    await assert.rejects(hub.client.send(zcodeId, 'img-reject', uid(), { images: [tinyPng] }), {
      code: 'image_input_unavailable',
      status: 409,
    });
    assert.equal(rpcCount('turn/start'), 2);
    assert.equal(
      readFileSync(join(env.claudeDir, 'writes.jsonl'), 'utf8').trim().split('\n').length,
      2,
    );
    assert.deepEqual(
      [env.agyPrompts.length, env.agyAppSent.length, env.acpRt.frames('session/prompt').length],
      [3, 2, 3],
    );

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript(
      (tok) => sessionStorage.setItem('ai-pier.token', tok),
      hub.journal.token,
    );

    const codexId = byAgent.get('codex')!;
    const sendInUi = async (text: string) => {
      const done = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().includes('/messages'),
      );
      await page.getByTestId('reply-input').fill(text);
      await page.getByTestId('send').click();
      assert.equal((await done).status(), 200);
    };
    await page.goto(`${hub.baseUrl}/#session=${encodeURIComponent(codexId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });
    for (let i = 1; i <= 2; i += 1) {
      await sendInUi('identical web prompt');
      await page.waitForFunction(
        (n) =>
          [...document.querySelectorAll('.flow-msg-user, [data-role="user"]')].filter((el) =>
            (el.textContent ?? '').includes('identical web prompt'),
          ).length >= n,
        i,
        { timeout: 10_000 },
      );
    }
    assert.equal(rpcCount('turn/start'), 4);
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);

    // E2-03: Running Steer -> Queue -> Steer; non-steer runtimes reject explicit steer
    env.codex.startTurn('turn-live-1');
    await page.reload();
    await page.getByTestId('composer-delivery-pill').waitFor({ state: 'visible' });
    assert.equal(
      await page.getByTestId('composer-delivery-pill').getAttribute('data-delivery-kind'),
      'steer-queue',
    );
    for (const [text, mode] of [
      ['steer-1', 'direct'],
      ['queue-1', 'queue'],
      ['steer-2', 'direct'],
    ] as const) {
      await page.getByTestId(`composer-delivery-${mode}`).click();
      await sendInUi(text);
    }
    const steers = env.codex.state.calls.filter((x) => x.method === 'turn/steer');
    assert.deepEqual(
      steers.map((s) => s.params.expectedTurnId),
      ['turn-live-1', 'turn-live-1'],
    );
    assert.equal(rpcCount('turn/start'), 4);

    const zHold = env.zcode.send('s', 'hold', [], undefined, { requestId: uid() });
    await waitFor(async () => Boolean((await hub.client.read(zcodeId)).interruptibleTurnId), 'z');
    await page.goto(`${hub.baseUrl}/#session=${encodeURIComponent(zcodeId)}`);
    await page.getByTestId('composer-delivery-pill').waitFor({ state: 'visible' });
    assert.equal(
      await page.getByTestId('composer-delivery-pill').getAttribute('data-delivery-kind'),
      'interrupt-queue',
    );
    assert.equal(await page.getByTestId('composer-delivery-direct').count(), 0);
    assert.equal(await page.getByTestId('composer-delivery-interrupt').count(), 1);
    const badCodes = new Set([
      'delivery_unavailable',
      'turn_delivery_unavailable',
      'pi_delivery_unsupported',
    ]);
    for (const agent of ['dsh', 'pi', 'zcode'] as const) {
      const steerOpt = { delivery: { mode: 'steer' as const, turnId: 'turn-live-1' } };
      await assert.rejects(
        hub.client.send(byAgent.get(agent)!, `bad-${agent}`, uid(), steerOpt),
        (err: unknown) => err instanceof Error && 'code' in err && badCodes.has(String(err.code)),
      );
    }
    const zTurn = (await hub.client.read(zcodeId)).interruptibleTurnId!;
    await hub.client.interrupt(zcodeId, zTurn, uid());
    await zHold;

    // E2-04: Native + Daemon queue coexist, dedup, FIFO, cancel middle, sendNow, cold restart on dispatching unknown
    const sharedId = uid();
    env.codex.state.queued.push({ id: 'nq-shared', clientUserMessageId: sharedId, text: 'shared' });
    const dDup = await hub.client.send(codexId, 'shared', sharedId, qOpt);
    const dMid = await hub.client.send(codexId, 'daemon-mid', uid(), qOpt);
    const dNow = await hub.client.send(codexId, 'daemon-sendnow', uid(), qOpt);
    assert.ok(dDup.queuedId && dMid.queuedId && dNow.queuedId);
    const coexist = await hub.client.read(codexId);
    const qm = coexist.queuedMessages ?? [];
    assert.equal(qm.filter((q) => q.clientMessageId === sharedId).length, 1);
    assert.equal(coexist.session.activity.queuedCount, qm.length);
    const dIds = qm.filter((q) => q.source === 'daemon').map((q) => q.id);
    assert.ok(dIds.indexOf(dMid.queuedId) < dIds.indexOf(dNow.queuedId));
    await hub.client.cancelQueuedMessage(codexId, dMid.queuedId);
    assert.ok(!(await hub.client.sessionQueue(codexId)).items.some((q) => q.id === dMid.queuedId));

    const steersBefore = rpcCount('turn/steer');
    const nowIntent = { intent: { mode: 'steer' as const, turnId: 'turn-live-1' } };
    assert.equal(
      (await hub.client.sendQueuedMessageNow(codexId, dNow.queuedId, nowIntent)).mode,
      'steered',
    );
    assert.equal(rpcCount('turn/steer'), steersBefore + 1);

    const rReq = uid();
    const dR = await hub.client.send(codexId, 'dispatching-unknown', rReq, qOpt);
    assert.ok(dR.queuedId);
    assert.equal(
      (await hub.journal.sessionQueue.claimById(codexId, dR.queuedId, rReq)).outcome,
      'claimed',
    );
    const boom = async () => {
      throw new PierError('delivery_unknown', 'crash mid-send', 502);
    };
    await assert.rejects(
      hub.journal.dispatch(codexId, 'dispatching-unknown', rReq, boom, {
        cwd: env.codexDir,
        kind: 'message',
      }),
      { code: 'delivery_unknown' },
    );
    await hub.close();
    hub = await bootHub();
    const c = hub.client;
    assert.ok(!(await c.sessionQueue(codexId)).items.some((q) => q.id === dR.queuedId));
    const rRow = await hub.journal.sessionQueue.findById(codexId, dR.queuedId);
    assert.deepEqual(
      [rRow?.status, rRow?.errorCode, rpcCount('turn/steer')],
      ['failed', 'delivery_unknown', steersBefore + 1],
    );

    // E2-05: running / waiting-approval / waiting-input + stale-turn late op rejection
    const rej409 = (p: Promise<unknown>, code: string) => assert.rejects(p, { code, status: 409 });
    const tid = env.codex.nativeId;
    await c.interrupt(codexId, 'turn-live-1', uid());
    env.codex.startTurn('turn-live-2', ['waitingOnApproval']);
    await rej409(c.interrupt(codexId, 'turn-live-1', uid()), 'turn_changed');
    env.codex.emit({
      id: 'req-a1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: tid, turnId: 'turn-live-2', itemId: 'cmd-1', command: 'echo ok' },
    });
    const appKey = (await c.read(codexId)).approvals![0]!.key;
    await c.decide(codexId, appKey, 'decline', uid());
    assert.equal((await c.read(codexId)).approvals, undefined);
    await rej409(c.decide(codexId, appKey, 'accept', uid()), 'approval_stale');
    env.codex.startTurn('turn-live-3', ['waitingOnUserInput']);
    const qs = [
      {
        id: 'env',
        header: 'Env',
        question: 'Env?',
        isSecret: false,
        isOther: false,
        options: [
          { label: 'staging', description: 'Staging' },
          { label: 'prod', description: 'Prod' },
        ],
      },
    ];
    env.codex.emit({
      id: 'req-q1',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: tid,
        turnId: 'turn-live-3',
        itemId: 'q-1',
        isBlocking: true,
        questions: qs,
      },
    });
    const qKey = (await c.read(codexId)).pendingQuestions![0]!.key;
    const ans = (v: string) => ({ key: qKey, action: 'submit' as const, answers: { env: [v] } });
    await c.answerQuestion(codexId, ans('staging'), uid());
    assert.equal((await c.read(codexId)).pendingQuestions, undefined);
    await rej409(c.answerQuestion(codexId, ans('prod'), uid()), 'question_stale');
    await rej409(
      env.zcode.decideApproval!('s', 'any-key', 'always'),
      'approval_choice_unsupported',
    );
    assert.deepEqual(pageErrors, []);
  },
);

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { connectCodex } from '../packages/codex/src/transport.ts';
import { createCodexAdapter } from '../packages/codex/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
test(
  'a browser joins an external Codex turn, refreshes during streaming and sees the completed native answer',
  { skip: process.env.PIER_NATIVE_CODEX !== '1', timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-codex-delta-')),
      home = join(dir, 'codex');
    await mkdir(home);
    const release = gate(),
      first = gate(),
      second = gate(),
      third = gate(),
      finishBrowserReply = gate();
    let resumedOriginal = false;
    const model = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text),
        modelName = body.model;
      const followup = JSON.stringify(body.input).includes('browser follow-up');
      const latestInput = body.input.findLast((item: { role?: string }) => item.role === 'user');
      const seed = /历史第(\d+)轮/.exec(JSON.stringify(latestInput ?? ''));
      if (followup) resumedOriginal = JSON.stringify(body.input).includes('hello');
      const suffix = followup ? '2' : '1';
      const msg = {
        id: 'msg_' + suffix,
        type: 'message',
        role: 'assistant',
        status: 'in_progress',
        content: [],
      };
      const response = {
        id: 'resp_' + suffix,
        object: 'response',
        model: modelName,
        status: 'in_progress',
        output: [],
        created_at: 1,
      };
      const send = (event: Record<string, unknown>) =>
        res.write('data: ' + JSON.stringify(event) + '\n\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send({ type: 'response.created', response, sequence_number: 0 });
      send({ type: 'response.output_item.added', output_index: 0, item: msg, sequence_number: 1 });
      send({
        type: 'response.content_part.added',
        item_id: msg.id,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
        sequence_number: 2,
      });
      let sequence = 3,
        answer = '';
      const delta = (part: string) => {
        answer += part;
        send({
          type: 'response.output_text.delta',
          item_id: msg.id,
          output_index: 0,
          content_index: 0,
          delta: part,
          sequence_number: sequence++,
        });
      };
      if (seed) {
        delta(`历史回答 ${seed[1]}\n\n` + `第 ${seed[1]} 轮的可见历史。\n\n`.repeat(12));
      } else if (followup) {
        delta('browser-first');
        await finishBrowserReply.promise;
        delta('-finished');
      } else {
        delta('first-fragment');
        first.resolve();
        await second.promise;
        delta('second-fragment');
        await third.promise;
        delta('-third-fragment');
        await release.promise;
      }
      const completed = {
        ...msg,
        status: 'completed',
        content: [{ type: 'output_text', text: answer, annotations: [] }],
      };
      send({
        type: 'response.output_item.done',
        output_index: 0,
        item: completed,
        sequence_number: sequence++,
      });
      send({
        type: 'response.completed',
        response: {
          ...response,
          status: 'completed',
          output: [completed],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
        sequence_number: sequence,
      });
      res.end();
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const addr = model.address();
    assert.ok(addr && typeof addr !== 'string');
    await writeFile(
      join(home, 'config.toml'),
      `model_provider = "fixture"\nmodel = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${addr.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
    );
    const socket = join(dir, 'control.sock'),
      endpoint = 'unix://' + socket;
    const owner = spawn('codex', ['app-server', '--listen', endpoint], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, CODEX_HOME: home },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let ownerLog = '';
    owner.stderr!.on('data', (chunk) => {
      ownerLog = (ownerLog + chunk).slice(-1000);
    });
    t.after(async () => {
      second.resolve();
      third.resolve();
      release.resolve();
      finishBrowserReply.resolve();
      if (owner.exitCode === null) {
        const closed = once(owner, 'exit');
        owner.kill('SIGKILL');
        await closed;
      }
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    });
    for (let i = 0; i < 200; i++) {
      if (
        await stat(socket).then(
          (s) => s.isSocket(),
          () => false,
        )
      )
        break;
      if (owner.exitCode !== null) throw Error(ownerLog);
      await delay(50);
    }
    const rpc = await connectCodex(
      { home, endpoint, executable: 'codex', experimentalApi: true },
      () => {},
    );
    t.after(() => rpc.close?.());
    const created = (await rpc.request('thread/start', { cwd: dir, historyMode: 'paginated' })) as {
      thread: { id: string };
    };
    const threadId = created.thread.id;
    for (let i = 1; i <= 6; i++) {
      const completed = gate();
      const unobserve = rpc.observe?.((frame) => {
        const event = frame as { method?: string; params?: { threadId?: string } };
        if (event.method === 'turn/completed' && event.params?.threadId === threadId)
          completed.resolve();
      });
      await rpc.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: `历史第${i}轮`, text_elements: [] }],
      });
      await completed.promise;
      unobserve?.();
    }
    const deltas: string[] = [];
    const stop = rpc.observe?.((frame) => {
      const v = frame as { method?: string; params?: { delta?: string } } | null;
      if (v?.method === 'item/agentMessage/delta' && v.params?.delta) deltas.push(v.params.delta);
    });
    t.after(() => stop?.());
    await rpc.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
    });
    await first.promise;
    for (let i = 0; i < 100 && !deltas.length; i++) await delay(20);
    assert.equal(deltas.join(''), 'first-fragment');
    const turns = await rpc.request('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'full',
    });
    assert.equal(
      JSON.stringify(turns).includes('first-fragment'),
      false,
      'partial text must be consumed from native delta events',
    );
    const viewer = await connectCodex(
      { home, endpoint, executable: 'codex', experimentalApi: true },
      () => {},
    );
    t.after(() => viewer.close?.());
    const attached = gate();
    const adapter = createCodexAdapter({
      home,
      rpc: {
        ...viewer,
        async openObserver(disconnected) {
          const observer = await viewer.openObserver!(disconnected);
          return {
            ...observer,
            async request(method, params) {
              const result = await observer.request(method, params);
              if (method === 'thread/resume' && params.threadId === threadId) attached.resolve();
              return result;
            },
          };
        },
      },
    });
    async function workspace(
      name: string,
      bindings: ConstructorParameters<typeof FederatedService>[0],
    ) {
      const state = join(dir, name);
      const journal = new SendJournal(state);
      const store = new DevicesStore(state, name);
      const hub = new DeviceHub(store);
      const service = new FederatedService(bindings, ({ cwd }) => cwd === dir, hub, journal);
      const node = new DeviceNode(store, service, journal);
      const daemon = buildServer({
        service,
        journal,
        hub,
        node,
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      const address = await daemon.listen({ host: '127.0.0.1', port: 0 });
      t.after(() => daemon.close());
      return { address, journal };
    }
    const source = await workspace('Source', [{ adapter, source: home }]);
    const center = await workspace('Center', [
      {
        source: 'empty-center',
        adapter: {
          agent: 'codex',
          async list() {
            return [];
          },
          async lookup() {
            throw new Error('The center does not own a native session');
          },
          async read() {
            throw new Error('The center does not own a native session');
          },
          async send() {
            throw new Error('The center does not own a native session');
          },
        },
      },
    ]);
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const remote = await browser.newPage();
    const vue = await browser.newPage();
    page.setDefaultTimeout(10000);
    remote.setDefaultTimeout(10000);
    vue.setDefaultTimeout(10000);
    const access = ({ address, journal }: typeof source) =>
      address + '/?open=1#invite=' + journal.issueAccessLink();
    await page.goto(access(source));
    await remote.goto(access(center));
    await remote.getByRole('button', { name: '设备', exact: true }).click();
    await remote.getByRole('button', { name: '生成设备配对链接' }).click();
    const invitation = await remote.getByLabel('设备配对链接', { exact: true }).inputValue();
    await page.getByRole('button', { name: '设备', exact: true }).click();
    await page.getByLabel('输入设备配对链接').fill(invitation);
    await page.getByRole('button', { name: '加入工作区' }).click();
    await page.getByText('已加入工作区：', { exact: false }).waitFor();
    await page.getByRole('button', { name: '关闭' }).click();
    await remote.getByRole('button', { name: '关闭' }).click();
    await page.getByTestId('session-row').first().click();
    await remote.getByTestId('session-row').first().click();
    const transcript = page.getByTestId('transcript');
    const remoteTranscript = remote.getByTestId('transcript');
    await transcript.getByText('hello', { exact: true }).waitFor();
    await attached.promise;
    second.resolve();
    const partial = transcript.getByText('second-fragment', { exact: true });
    await partial.waitFor();
    await remoteTranscript.getByText('second-fragment', { exact: true }).waitFor();
    await transcript.getByText('显示接入后收到的片段').waitFor();
    assert.equal(await transcript.getByText('first-fragment', { exact: true }).count(), 0);
    await page.reload();
    await partial.waitFor();

    await vue.goto(access(center));
    await vue.getByTestId('session-row').first().click();
    await vue.getByLabel('会话信息', { exact: true }).click();
    await vue.getByRole('link', { name: '用 Vue 版查看' }).click();
    const vueTranscript = vue.getByRole('region', { name: '会话记录' });
    await vueTranscript.getByText('second-fragment', { exact: true }).waitFor();
    const oldestVuePrompt = vueTranscript.getByText('历史第1轮', { exact: true });
    assert.equal(
      await oldestVuePrompt.count(),
      0,
      'the Vue detail starts with the newest four turns',
    );
    const earlierVue = vueTranscript.getByRole('button', { name: '查看更早的消息', exact: true });
    await earlierVue.scrollIntoViewIfNeeded();
    const vueBoundary = vueTranscript.getByText('历史第4轮', { exact: true });
    const vuePosition = await vueBoundary.boundingBox();
    await earlierVue.click();
    await oldestVuePrompt.waitFor({ state: 'attached' });
    const vueRestored = await vueBoundary.boundingBox();
    assert.ok(
      vuePosition && vueRestored && Math.abs(vuePosition.y - vueRestored.y) < 8,
      'loading earlier through Vue preserves the visible prompt',
    );

    const historyRequested = gate(),
      releaseHistory = gate();
    let detailRequests = 0;
    const detailUrl = /\/api\/sessions\/[^/?]+(?:\?.*)?$/;
    await remote.route(detailUrl, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      detailRequests++;
      historyRequested.resolve();
      await releaseHistory.promise;
      await route.continue();
    });
    try {
      await remote.getByRole('button', { name: '刷新', exact: true }).click();
      await historyRequested.promise;
      const liveResponse = remote.waitForResponse(
        async (response) =>
          response.url().endsWith('/live') &&
          response.status() === 200 &&
          (await response.json()).messages.some(
            (message: { text: string }) => message.text === 'second-fragment-third-fragment',
          ),
      );
      third.resolve();
      await transcript.getByText('second-fragment-third-fragment', { exact: true }).waitFor();
      await remoteTranscript.getByText('second-fragment-third-fragment', { exact: true }).waitFor();
      await vueTranscript.getByText('second-fragment-third-fragment', { exact: true }).waitFor();
      assert.ok(
        (await (await liveResponse).body()).length < 2048,
        'a delta refresh reads only live text and identity metadata',
      );
      assert.equal(detailRequests, 1, 'only the explicitly requested history read is pending');
    } finally {
      releaseHistory.resolve();
      await remote.unrouteAll({ behavior: 'wait' });
    }
    release.resolve();
    const complete = transcript.getByText('first-fragmentsecond-fragment-third-fragment', {
      exact: true,
    });
    await complete.waitFor();
    await remoteTranscript
      .getByText('first-fragmentsecond-fragment-third-fragment', { exact: true })
      .waitFor();
    await vueTranscript
      .getByText('first-fragmentsecond-fragment-third-fragment', { exact: true })
      .waitFor();
    assert.equal(
      await vueTranscript.getByText('second-fragment-third-fragment', { exact: true }).count(),
      0,
    );
    await partial.waitFor({ state: 'detached' });
    assert.equal(await complete.count(), 1);
    assert.equal(await remoteTranscript.getByText('历史第1轮', { exact: true }).count(), 0);
    const earlier = remoteTranscript.getByRole('button', { name: '查看更早的消息', exact: true });
    await earlier.scrollIntoViewIfNeeded();
    const boundary = remoteTranscript.getByText('历史第4轮', { exact: true });
    const before = await boundary.boundingBox();
    const earlierResponse = remote.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith('/history') && response.status() === 200,
    );
    await earlier.click();
    assert.equal((await (await earlierResponse).json()).turns.length, 3);
    await remoteTranscript.getByText('历史第1轮', { exact: true }).waitFor({ state: 'attached' });
    const after = await boundary.boundingBox();
    assert.ok(
      before && after && Math.abs(before.y - after.y) < 8,
      'load earlier preserves the reading position',
    );
    await remote.getByTestId('reply-input').fill('browser follow-up');
    await remote.getByTestId('send').click();
    await remoteTranscript.getByText('browser-first', { exact: true }).waitFor();
    await transcript.getByText('browser-first', { exact: true }).waitFor();
    await vueTranscript.getByText('browser-first', { exact: true }).waitFor();
    assert.equal(resumedOriginal, true);
    assert.equal(await remoteTranscript.getByText('显示接入后收到的片段').count(), 0);
    finishBrowserReply.resolve();
    await remoteTranscript.getByText('browser-first-finished', { exact: true }).waitFor();
    await vueTranscript.getByText('browser-first-finished', { exact: true }).waitFor();
    assert.equal(await oldestVuePrompt.count(), 1);
    assert.equal(await remoteTranscript.getByText('browser follow-up', { exact: true }).count(), 1);
    for (let i = 1; i <= 6; i++)
      assert.equal(await remoteTranscript.getByText(`历史第${i}轮`, { exact: true }).count(), 1);

    // Change history through the originating native app-server and verify both open views follow it.
    await remote.locator('.run-interrupt').waitFor({ state: 'hidden' });
    const {
      data: [lastTurn],
    } = (await rpc.request('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    })) as { data: { id: string; status: string }[] };
    assert.equal(lastTurn.status, 'completed');
    await rpc.request('thread/revert', { threadId, beforeTurnId: lastTurn.id });
    await remoteTranscript
      .getByText('browser-first-finished', { exact: true })
      .waitFor({ state: 'detached' });
    await transcript
      .getByText('browser-first-finished', { exact: true })
      .waitFor({ state: 'detached' });
    await vueTranscript
      .getByText('browser-first-finished', { exact: true })
      .waitFor({ state: 'detached' });
    assert.equal(await oldestVuePrompt.count(), 1);
    assert.equal(await remoteTranscript.getByText('历史第1轮', { exact: true }).count(), 1);
    await remoteTranscript
      .getByText('first-fragmentsecond-fragment-third-fragment', { exact: true })
      .waitFor();

    const importedId = randomUUID();
    const timestamp = new Date().toISOString();
    const imports = join(home, 'sessions', ...timestamp.slice(0, 10).split('-'));
    const importedTitle = '离线迁入的 Codex 历史';
    await mkdir(imports, { recursive: true });
    await writeFile(
      join(imports, `rollout-${timestamp.slice(0, 19).replaceAll(':', '-')}-${importedId}.jsonl`),
      [
        {
          timestamp,
          type: 'session_meta',
          payload: {
            id: importedId,
            timestamp,
            cwd: dir,
            originator: 'codex_cli_rs',
            cli_version: '0.110.0',
            source: 'cli',
            model_provider: 'fixture',
          },
        },
        { timestamp, type: 'event_msg', payload: { type: 'user_message', message: importedTitle } },
        {
          timestamp,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: importedTitle }],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const { thread: indexed } = (await rpc.request('thread/start', {
      cwd: dir,
      historyMode: 'paginated',
    })) as { thread: { id: string } };
    await rpc.request('turn/start', {
      threadId: indexed.id,
      input: [{ type: 'text', text: '历史第7轮', text_elements: [] }],
    });
    await page.getByTestId('session-row').filter({ hasText: '历史第7轮' }).waitFor();
    await remote.getByTestId('session-row').filter({ hasText: '历史第7轮' }).waitFor();
    assert.equal(
      await page.getByTestId('session-row').filter({ hasText: importedTitle }).count(),
      0,
      'routine indexing does not scan arbitrary transcripts',
    );
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && response.url().endsWith('/sessions/refresh'),
    );
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    assert.equal((await refreshed).status(), 200);
    await page.getByTestId('session-row').filter({ hasText: importedTitle }).waitFor();
    await remote.getByTestId('session-row').filter({ hasText: importedTitle }).waitFor();
    await remote.getByTestId('session-row').filter({ hasText: importedTitle }).click();
    await remote.getByTestId('transcript').getByText(importedTitle, { exact: true }).waitFor();
  },
);

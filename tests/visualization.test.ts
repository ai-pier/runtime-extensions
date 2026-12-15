import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import { selectExchanges } from '../packages/core/src/timeline.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createCodexAdapter } from '../packages/codex/src/index.ts';
import type { FullThread } from '../packages/codex/src/protocol.ts';

const mark = (path: string, mode?: string, title?: string) =>
  '\uE200visualize\uE202' + JSON.stringify({ path, mode, title }) + '\uE201';
test('native Codex markers produce ordered in-answer fragments with scoped opaque references and private JSON retrieval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-viz-'));
  const home = join(dir, 'codex');
  const state = join(dir, 'state');
  const id = randomUUID(),
    other = randomUUID(),
    child = randomUUID();
  const ownDir = join(home, 'visualizations', '2026', '12', '02', id);
  const otherDir = join(home, 'visualizations', '2026', '12', '02', other);
  await mkdir(ownDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  const good = join(ownDir, 'chart.html'),
    foreign = join(otherDir, 'foreign.html'),
    linked = join(ownDir, 'symlink.html');
  const original = '<script>window.fixtureRan=true</script><p>private diagram</p>';
  await writeFile(good, original);
  await writeFile(foreign, 'other project');
  await symlink(foreign, linked);
  const oversized = join(ownDir, 'oversized.html');
  await writeFile(oversized, Buffer.alloc((1 << 20) + 1));
  const stray = join(dir, 'outside.html');
  await writeFile(stray, 'foreign outside');
  const paths = [foreign, linked, oversized, stray];
  const thread: FullThread = {
    id,
    cwd: dir,
    updatedAt: 1,
    preview: 'visualization',
    status: { type: 'notLoaded' },
    turns: [
      {
        id: 'turn1',
        status: 'completed',
        items: [
          {
            id: 'native',
            type: 'agentMessage',
            phase: 'final_answer',
            text: 'Before\n' + mark(good, 'wide', 'Chart') + '\nAfter',
          },
        ],
      },
      {
        id: 'turn2',
        status: 'completed',
        items: paths.map((p, i) => ({ id: 'bad' + i, type: 'agentMessage', text: mark(p) })),
      },
    ],
  };
  const available = [
    thread,
    { ...thread, id: other, cwd: '/forbidden' },
    { ...thread, id: child, parentThreadId: id, sessionId: id },
  ];
  let app: ReturnType<typeof buildServer> | undefined;
  async function start() {
    const adapter = createCodexAdapter({
      home,
      rpc: {
        async request(method, p) {
          if (method === 'thread/list') return { data: available };
          if (method === 'thread/read')
            return { thread: available.find((t) => t.id === p.threadId) };
          throw Error(method);
        },
      },
    });
    const journal = new SendJournal(state);
    app = buildServer({
      journal,
      service: new PierService([{ source: 'vizProfile', adapter }], (s) => s.cwd === dir),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return {
      client: new PierClient({ baseUrl, token: journal.token }),
      baseUrl,
      token: journal.token,
    };
  }
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const first = await start();
  const publicId = (await first.client.list()).sessions.find((s) => s.nativeId === id)!.id;
  const detail = await first.client.read(publicId);
  assert.ok(!JSON.stringify(detail.messages).includes(dir));
  assert.deepEqual(
    selectExchanges(detail.messages)[0].answer.map((m) => m.text),
    ['Before', 'Chart', 'After'],
  );
  const refs = detail.messages.flatMap((m) =>
    m.presentation?.kind === 'visualization' ? [m.presentation] : [],
  );
  assert.equal(refs[0].mode, 'wide');
  assert.equal(refs[1].mode, 'regular');
  assert.match(refs[0].htmlKey, /^[a-f0-9]{64}$/);
  await app!.close();
  app = undefined;
  const second = await start();
  assert.equal(await second.client.html(publicId, refs[0].htmlKey), original);
  const api = '/api/sessions/' + publicId + '/visualizations/' + refs[0].htmlKey;
  const raw = await fetch(second.baseUrl + api, {
    headers: { Authorization: 'Bearer ' + second.token },
  });
  assert.match(raw.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal((await raw.json()).html, original);
  assert.equal((await fetch(second.baseUrl + api)).status, 401);
  await assert.rejects(second.client.html(publicId.replace(id, other), refs[0].htmlKey), {
    status: 404,
  });
  for (const i of [1, 2, 4])
    await assert.rejects(second.client.html(publicId, refs[i].htmlKey), {
      code: 'visualization_unavailable',
    });
  await assert.rejects(second.client.html(publicId, refs[3].htmlKey), { status: 413 });
  const childId = publicId.replace(id, child);
  await assert.rejects(second.client.html(childId, refs[0].htmlKey), { status: 404 });
  const childRef = (await second.client.read(childId)).messages.find(
    (m) => m.presentation?.kind === 'visualization',
  )!.presentation;
  assert.ok(childRef?.kind === 'visualization');
  assert.notEqual(childRef.htmlKey, refs[0].htmlKey);
  assert.equal(await second.client.html(childId, childRef.htmlKey), original);
});

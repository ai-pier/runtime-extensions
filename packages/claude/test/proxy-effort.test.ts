import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplyModels, SessionProviderResolver } from '@ai-pier/core';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

function proxyCatalog(currentModel?: string): ReplyModels {
  return {
    controls: { model: true, effort: true },
    current: { model: currentModel ?? 'proxy-reasoner' },
    models: [
      {
        id: 'proxy-reasoner',
        name: 'Proxy Reasoner',
        isDefault: true,
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: '' },
          { id: 'medium', description: '' },
          { id: 'high', description: '' },
          { id: 'xhigh', description: '' },
        ],
        acceptsImages: true,
      },
      {
        id: 'proxy-plain',
        name: 'Proxy Plain',
        efforts: [],
        acceptsImages: true,
      },
    ],
  };
}

test('Claude proxy replyModels preserves catalog efforts and create/send/fork pass --effort only when supported by selected model', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-proxy-effort-'));
  const profile = join(dir, 'profile');
  const project = join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const executable = join(dir, 'claude-effort-stub.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'agents') { console.log('[]'); process.exit(0); }
const isFork = args.includes('--fork-session');
const isResume = args.includes('--resume');

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const id = isFork ? randomUUID() : frame.session_id;
  writeFileSync(join(${JSON.stringify(dir)}, frame.uuid + '.args.json'), JSON.stringify({ args }));
  const row = {
    type: 'user',
    uuid: frame.uuid,
    parentUuid: null,
    sessionId: id,
    cwd: process.cwd(),
    timestamp: new Date().toISOString(),
    isSidechain: false,
    message: frame.message,
  };
  appendFileSync(join(${JSON.stringify(project)}, id + '.jsonl'), JSON.stringify(row) + '\\n');
  console.log(JSON.stringify({ session_id: id, type: 'system', subtype: 'init' }));
  console.log(JSON.stringify({ session_id: id, type: 'user', uuid: frame.uuid }));
  console.log(JSON.stringify({ session_id: id, type: 'result', subtype: 'success', user_message_uuid: frame.uuid }));
  if (!isResume) break;
}
`,
    { mode: 0o700 },
  );

  const assigned = new Map<string, string>();
  const modelCalls: Array<{ providerId: string; options?: Record<string, unknown> }> = [];
  const providers: SessionProviderResolver = {
    list: () => [
      {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19999',
        defaultModel: 'proxy-reasoner',
        hasCredentials: true,
      },
    ],
    assigned: (id) => assigned.get(id),
    remember: (id, p) => {
      assigned.set(id, p);
    },
    resolve: async () => ({
      profile: {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19999',
        defaultModel: 'proxy-reasoner',
        hasCredentials: true,
      },
      apiKey: 'secret',
    }),
    models: async (providerId, options) => {
      modelCalls.push({ providerId, options });
      return proxyCatalog(options?.currentModel);
    },
  };

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    permissionMode: 'dontAsk',
    env: process.env,
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    providers,
  });
  t.after(() => adapter.close?.());

  const readArgs = async (requestId: string): Promise<string[]> =>
    JSON.parse(await readFile(join(dir, requestId + '.args.json'), 'utf8')).args;

  // 1. Create on reasoning model with effort -> CLI receives --effort high
  const createReq = randomUUID();
  const created = await adapter.create!(
    dir,
    'create with effort',
    [],
    { provider: 'proxy-gw', model: 'proxy-reasoner', effort: 'high' },
    { requestId: createReq },
  );
  const createArgs = await readArgs(createReq);
  assert.equal(createArgs[createArgs.indexOf('--model') + 1], 'proxy-reasoner');
  assert.equal(createArgs[createArgs.indexOf('--effort') + 1], 'high');

  // 2. replyModels preserves controls.effort=true & efforts, and forwards refresh
  const catalog = await adapter.replyModels!(created.nativeId, { refresh: true });
  assert.deepEqual(catalog.controls, { model: true, effort: true });
  assert.deepEqual(
    catalog.models.find((m) => m.id === 'proxy-reasoner')?.efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.equal(modelCalls.at(-1)?.options?.refresh, true);

  const waitIdle = async (nativeId: string) => {
    for (let i = 0; i < 40; i++) {
      const info = await adapter.lookup!(nativeId);
      if (info.activity?.state === 'idle') return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('session did not become idle');
  };

  // 3. Send on reasoning model with xhigh -> CLI receives --effort xhigh
  await waitIdle(created.nativeId);
  const sendHighReq = randomUUID();
  await adapter.send!(
    created.nativeId,
    'send xhigh',
    [],
    { model: 'proxy-reasoner', effort: 'xhigh' },
    { requestId: sendHighReq },
  );
  const sendHighArgs = await readArgs(sendHighReq);
  assert.equal(sendHighArgs[sendHighArgs.indexOf('--effort') + 1], 'xhigh');

  // 4. Send switching to proxy-plain with stale effort -> --effort omitted
  await waitIdle(created.nativeId);
  const sendPlainReq = randomUUID();
  await adapter.send!(
    created.nativeId,
    'send plain',
    [],
    { model: 'proxy-plain', effort: 'xhigh' },
    { requestId: sendPlainReq },
  );
  const sendPlainArgs = await readArgs(sendPlainReq);
  assert.equal(sendPlainArgs[sendPlainArgs.indexOf('--model') + 1], 'proxy-plain');
  assert.equal(sendPlainArgs.includes('--effort'), false);

  // 5. Fork onto proxy-reasoner with medium -> --effort medium passed
  await waitIdle(created.nativeId);
  const forkReasonReq = randomUUID();
  await adapter.fork!(created.nativeId, {
    text: 'fork reasoner',
    requestId: forkReasonReq,
    settings: { provider: 'proxy-gw', model: 'proxy-reasoner', effort: 'medium' },
  });
  const forkReasonArgs = await readArgs(forkReasonReq);
  assert.equal(forkReasonArgs[forkReasonArgs.indexOf('--effort') + 1], 'medium');

  // 6. Fork onto proxy-plain with stale effort -> --effort omitted
  const forkPlainReq = randomUUID();
  await adapter.fork!(created.nativeId, {
    text: 'fork plain',
    requestId: forkPlainReq,
    settings: { provider: 'proxy-gw', model: 'proxy-plain', effort: 'high' },
  });
  const forkPlainArgs = await readArgs(forkPlainReq);
  assert.equal(forkPlainArgs[forkPlainArgs.indexOf('--model') + 1], 'proxy-plain');
  assert.equal(forkPlainArgs.includes('--effort'), false);
});

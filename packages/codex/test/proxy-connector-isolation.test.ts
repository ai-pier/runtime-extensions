import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';

function hasConfigPair(args: readonly string[], entry: string): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '-c' && args[i + 1] === entry) return true;
  }
  return false;
}

test(
  'Codex proxy pool launches with -c features.apps=false while native launch leaves features.apps untouched',
  { timeout: 15_000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-connector-iso-'));
    const executable = join(home, 'codex-stub.mjs');
    const argvLog = join(home, 'argv.jsonl');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
let seq = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const { id, method, params = {} } = frame;
  if (method === 'initialized') return;
  if (method === 'initialize') {
    writeSync(1, JSON.stringify({ id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
    return;
  }
  if (method === 'thread/start') {
    const threadId = 'thread-' + (++seq);
    writeSync(
      1,
      JSON.stringify({
        id,
        result: {
          thread: {
            id: threadId,
            cwd: params.cwd ?? process.env.CODEX_HOME,
            preview: '',
            createdAt: 1,
            updatedAt: 2,
            status: { type: 'idle' },
            historyMode: 'paginated',
            model: String(params.model ?? 'gpt-5.4'),
            turns: [],
          },
        },
      }) + '\\n',
    );
    return;
  }
  if (method === 'turn/start') {
    const threadId = String(params.threadId);
    const turnId = 'turn-' + (++seq);
    const input = Array.isArray(params.input) ? params.input : [];
    const item = { id: 'item-' + seq, type: 'userMessage', content: input };
    writeSync(
      1,
      JSON.stringify({
        method: 'item/completed',
        params: { threadId, turnId, item },
      }) + '\\n',
    );
    writeSync(
      1,
      JSON.stringify({
        id,
        result: { threadId, turn: { id: turnId, threadId } },
      }) + '\\n',
    );
    return;
  }
  if (method === 'thread/loaded/list' || method === 'thread/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [] } }) + '\\n');
    return;
  }
  writeSync(1, JSON.stringify({ id, result: {} }) + '\\n');
});
`,
      { mode: 0o700 },
    );

    const assigned = new Map<string, string>();
    const providers: SessionProviderResolver = {
      list: () => [
        {
          id: 'proxy-gw',
          label: 'Proxy GW',
          mode: 'proxy',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19999/v1',
          defaultModel: 'proxy-model',
          hasCredentials: true,
        },
      ],
      assigned: (id) => assigned.get(id),
      remember: (id, providerId) => {
        assigned.set(id, providerId);
      },
      resolve: async (providerId) => ({
        profile: {
          id: providerId ?? 'proxy-gw',
          label: 'Proxy GW',
          mode: 'proxy',
          wireApi: 'openai-responses',
          baseUrl: 'http://127.0.0.1:19999/v1',
          defaultModel: 'proxy-model',
          hasCredentials: true,
        },
        apiKey: 'fixture-key',
      }),
    };

    const adapter = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
    });
    t.after(async () => {
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });

    await adapter.create!(home, 'native turn', []);
    await adapter.create!(home, 'proxy turn', [], {
      provider: 'proxy-gw',
      model: 'proxy-model',
    });

    const lines = (await readFile(argvLog, 'utf8')).trim().split('\n');
    const invocations: string[][] = lines.map((line) => JSON.parse(line) as string[]);
    const appServerLaunches = invocations.filter((argv) => argv[0] === 'app-server');
    const bundledProbes = invocations.filter(
      (argv) => argv[0] === 'debug' && argv[1] === 'models' && argv[2] === '--bundled',
    );
    assert.equal(appServerLaunches.length, 2, 'expected one native launch and one proxy launch');
    assert.equal(bundledProbes.length, 1, 'bundled model probe runs only on proxy launch');

    const [nativeArgs, proxyArgs] = appServerLaunches;
    assert.deepEqual(nativeArgs, ['app-server', '--listen', 'stdio://']);
    assert.equal(hasConfigPair(nativeArgs, 'features.apps=false'), false);

    assert.equal(proxyArgs[0], 'app-server');
    assert.equal(hasConfigPair(proxyArgs, 'features.apps=false'), true);
    assert.equal(
      hasConfigPair(proxyArgs, 'model_providers.proxy-gw.requires_openai_auth=false'),
      true,
    );
    assert.ok(
      proxyArgs.some(
        (arg, i) => arg === '-c' && proxyArgs[i + 1]?.startsWith('model_catalog_json='),
      ),
      'expected synthesized model_catalog_json override on proxy launch',
    );
    assert.equal(proxyArgs.includes('--disable'), false);
  },
);

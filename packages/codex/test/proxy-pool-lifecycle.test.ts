import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProviderProfile, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { clearBundledCodexModelCache, type CodexBundledModel } from '../src/model-catalog.ts';

const BUNDLED: readonly CodexBundledModel[] = [
  {
    slug: 'gpt-6.2-sol',
    display_name: 'GPT-6.2-Sol',
    supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 1,
    support_verbosity: true,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    experimental_supported_tools: [],
    context_window: 500_000,
    base_instructions: 'SOL_INSTRUCTIONS',
  },
  {
    slug: 'gpt-6.3-astra',
    display_name: 'GPT-6.3-Astra',
    supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 2,
    support_verbosity: true,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    experimental_supported_tools: [],
    context_window: 272_000,
    base_instructions: 'ASTRA_INSTRUCTIONS',
  },
];

async function waitFor(check: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'P0-1: active proxy is retired (never killed) when another session requests a new model or providers.models fails, keeps routing/interrupt alive, and drains once idle',
  { timeout: 15_000 },
  async (t) => {
    clearBundledCodexModelCache();
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-pool-drain-'));
    const executable = join(home, 'codex-stub.mjs');
    const spawnLog = join(home, 'spawns.jsonl');
    const interruptLog = join(home, 'interrupts.jsonl');
    const activeFlagFile = join(home, 'thread-active.flag');
    await writeFile(activeFlagFile, 'active');

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
  process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED)} }));
  process.exit(0);
}

let catalogPath = null;
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '-c' && args[i + 1].startsWith('model_catalog_json=')) {
    catalogPath = JSON.parse(args[i + 1].slice('model_catalog_json='.length));
  }
}
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, catalogPath }) + '\\n');

let seq = 0;
const threads = new Map();
const isActiveFlag = () => existsSync(${JSON.stringify(activeFlagFile)}) && readFileSync(${JSON.stringify(activeFlagFile)}, 'utf8').trim() === 'active';

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') {
    writeSync(1, JSON.stringify({ id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
    return;
  }
  if (method === 'config/read') {
    writeSync(1, JSON.stringify({ id, result: { config: { model_provider: 'proxy-gw' } } }) + '\\n');
    return;
  }
  if (method === 'thread/start') {
    const threadId = 'thread-' + process.pid + '-' + (++seq);
    const record = {
      id: threadId,
      cwd: params.cwd ?? process.env.CODEX_HOME,
      preview: '',
      createdAt: 1,
      updatedAt: 2,
      historyMode: 'paginated',
      model: String(params.model ?? 'org/pool/gpt-6-2-sol-261117'),
      modelProvider: 'proxy-gw',
      turns: [],
    };
    threads.set(threadId, record);
    writeSync(1, JSON.stringify({ id, result: { thread: { ...record, status: { type: 'idle' } } } }) + '\\n');
    return;
  }
  if (method === 'turn/start') {
    const threadId = String(params.threadId);
    const turnId = 'turn-' + process.pid + '-' + (++seq);
    const rec = threads.get(threadId);
    if (rec) {
      rec.turns = [{ id: turnId, status: 'inProgress', itemsView: 'full', items: [{ id: 'u-' + seq, type: 'userMessage', content: params.input ?? [] }] }];
    }
    writeSync(1, JSON.stringify({ method: 'item/completed', params: { threadId, turnId, item: { id: 'u-' + seq, type: 'userMessage', content: params.input ?? [] } } }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { threadId, turn: { id: turnId, threadId } } }) + '\\n');
    return;
  }
  if (method === 'thread/loaded/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [...threads.keys()] } }) + '\\n');
    return;
  }
  if (method === 'thread/read') {
    const rec = threads.get(String(params.threadId));
    if (!rec) {
      writeSync(1, JSON.stringify({ id, error: { code: -32000, message: 'thread not found' } }) + '\\n');
      return;
    }
    const status = isActiveFlag() ? { type: 'active' } : { type: 'idle' };
    writeSync(1, JSON.stringify({ id, result: { thread: { ...rec, status } } }) + '\\n');
    return;
  }
  if (method === 'thread/turns/list') {
    const rec = threads.get(String(params.threadId));
    const turns = (rec?.turns ?? []).map((t) => ({ ...t, status: isActiveFlag() ? 'inProgress' : 'completed' }));
    writeSync(1, JSON.stringify({ id, result: { data: turns, nextCursor: null } }) + '\\n');
    return;
  }
  if (method === 'thread/items/list') {
    const rec = threads.get(String(params.threadId));
    const t = rec?.turns.find((x) => x.id === params.turnId);
    const data = (t?.items ?? []).map((item) => ({ turnId: params.turnId, item }));
    writeSync(1, JSON.stringify({ id, result: { data, nextCursor: null } }) + '\\n');
    return;
  }
  if (method === 'turn/interrupt') {
    appendFileSync(${JSON.stringify(interruptLog)}, JSON.stringify({ pid: process.pid, threadId: params.threadId, turnId: params.turnId }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: {} }) + '\\n');
    return;
  }
  writeSync(1, JSON.stringify({ id, result: { data: [] } }) + '\\n');
});
`,
      { mode: 0o700 },
    );

    const assigned = new Map<string, string>();
    let failModels = false;
    const profile: ProviderProfile = {
      id: 'proxy-gw',
      label: 'Proxy GW',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:19999/v1',
      // Deliberately omit defaultModel to verify fixed launchModel stability across requested models
      hasCredentials: true,
    };
    const providers: SessionProviderResolver = {
      list: () => [profile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile, apiKey: 'fixture-key' }),
      models: async () => {
        if (failModels) throw new Error('transient upstream catalog timeout');
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: 'org/pool/gpt-6-2-sol-261117',
              name: 'Sol Proxy',
              efforts: [{ id: 'medium', description: '' }],
              acceptsImages: true,
            },
          ],
        };
      },
    };

    const adapter = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
      proxyDrainIntervalMs: 40,
    });
    t.after(async () => {
      clearBundledCodexModelCache();
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });

    // Session A starts on Process #1 and stays active
    const sessionA = await adapter.create!(home, 'session A', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });

    // Transient providers.models() failure for a covered model must NOT restart Process #1
    failModels = true;
    await adapter.create!(home, 'session A2', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });
    const spawnsAfterFailure = (await readFile(spawnLog, 'utf8')).trim().split('\n');
    assert.equal(
      spawnsAfterFailure.length,
      1,
      'covered model must reuse proxy even if models() fails',
    );

    // Session B requests a brand-new uncovered model while Session A is active -> Process #1 retires (stays alive!)
    failModels = false;
    await adapter.create!(home, 'session B', [], {
      provider: 'proxy-gw',
      model: 'team-42-gpt-6-3-astra-261201',
    });

    const spawns = (await readFile(spawnLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; catalogPath: string });
    assert.equal(spawns.length, 2);
    const [firstProc, secondProc] = spawns;
    assert.equal(isPidAlive(firstProc.pid), true, 'active Process #1 must NOT be killed');
    await stat(firstProc.catalogPath); // Retired catalog remains intact while draining

    // Session A's interrupt still routes to retired Process #1!
    await adapter.interrupt!(sessionA.nativeId, sessionA.turnId!);
    const interrupts = (await readFile(interruptLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; threadId: string; turnId: string });
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].pid, firstProc.pid);
    assert.equal(interrupts[0].threadId, sessionA.nativeId);

    // Once Session A finishes and becomes idle, retired Process #1 drains and cleans up its temp catalog
    await writeFile(activeFlagFile, 'idle');
    await waitFor(async () => !isPidAlive(firstProc.pid));
    await waitFor(async () => {
      try {
        await stat(firstProc.catalogPath);
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(isPidAlive(secondProc.pid), true, 'active Process #2 remains healthy');
  },
);

test(
  'P0-2: concurrent cold starts serialize to a single child process and adapter.close() during handshake leaves zero orphans or catalog leaks',
  { timeout: 15_000 },
  async (t) => {
    clearBundledCodexModelCache();
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-pool-race-'));
    const executable = join(home, 'codex-race-stub.mjs');
    const spawnLog = join(home, 'spawns.jsonl');
    const delayFile = join(home, 'init-delay.txt');
    await writeFile(delayFile, '30');

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
  process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED)} }));
  process.exit(0);
}
let catalogPath = null;
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '-c' && args[i + 1].startsWith('model_catalog_json=')) {
    catalogPath = JSON.parse(args[i + 1].slice('model_catalog_json='.length));
  }
}
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, catalogPath }) + '\\n');
const delayMs = Number(readFileSync(${JSON.stringify(delayFile)}, 'utf8').trim()) || 0;
let seq = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') {
    setTimeout(() => {
      writeSync(1, JSON.stringify({ id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
    }, delayMs);
    return;
  }
  if (method === 'thread/start') {
    const threadId = 'thread-' + (++seq);
    writeSync(1, JSON.stringify({ id, result: { thread: { id: threadId, cwd: params.cwd ?? process.env.CODEX_HOME, preview: '', createdAt: 1, updatedAt: 2, status: { type: 'idle' }, historyMode: 'paginated', model: String(params.model ?? 'org/pool/gpt-6-2-sol-261117'), turns: [] } } }) + '\\n');
    return;
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + (++seq);
    writeSync(1, JSON.stringify({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: { id: 'u-' + seq, type: 'userMessage', content: params.input ?? [] } } }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { threadId: params.threadId, turn: { id: turnId, threadId: params.threadId } } }) + '\\n');
    return;
  }
  writeSync(1, JSON.stringify({ id, result: { data: [] } }) + '\\n');
});
`,
      { mode: 0o700 },
    );

    const assigned = new Map<string, string>();
    const profile: ProviderProfile = {
      id: 'proxy-gw',
      label: 'Proxy GW',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:19999/v1',
      defaultModel: 'org/pool/gpt-6-2-sol-261117',
      hasCredentials: true,
    };
    const providers: SessionProviderResolver = {
      list: () => [profile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { profile, apiKey: 'fixture-key' };
      },
    };

    const adapter = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
    });
    t.after(async () => {
      clearBundledCodexModelCache();
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });

    // 1. Concurrent cold starts produce exactly ONE child process and ONE catalog file
    const results = await Promise.all([
      adapter.create!(home, 'c1', [], {
        provider: 'proxy-gw',
        model: 'org/pool/gpt-6-2-sol-261117',
      }),
      adapter.create!(home, 'c2', [], {
        provider: 'proxy-gw',
        model: 'org/pool/gpt-6-2-sol-261117',
      }),
      adapter.create!(home, 'c3', [], {
        provider: 'proxy-gw',
        model: 'org/pool/gpt-6-2-sol-261117',
      }),
      adapter.create!(home, 'c4', [], {
        provider: 'proxy-gw',
        model: 'org/pool/gpt-6-2-sol-261117',
      }),
    ]);
    assert.equal(results.length, 4);
    const coldSpawns = (await readFile(spawnLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; catalogPath: string });
    assert.equal(
      coldSpawns.length,
      1,
      'concurrent cold starts must spawn exactly one proxy process',
    );
    await adapter.close?.();
    await waitFor(async () => !isPidAlive(coldSpawns[0].pid));
    await assert.rejects(() => stat(coldSpawns[0].catalogPath));

    // 2. adapter.close() while handshake is in-flight must abort cleanly with 0 orphans and 0 leaked catalogs
    await writeFile(delayFile, '150');
    const adapter2 = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
    });
    const pendingCreate = adapter2.create!(home, 'abort-me', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });
    // Wait until child has spawned (written to spawnLog) while initialize is still delayed
    await waitFor(async () => (await readFile(spawnLog, 'utf8')).trim().split('\n').length >= 2);
    const closePromise = adapter2.close!();
    await assert.rejects(pendingCreate, /closed|disconnected/i);
    await closePromise;

    const allSpawns = (await readFile(spawnLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; catalogPath: string });
    assert.equal(allSpawns.length, 2);
    await waitFor(async () => !isPidAlive(allSpawns[1].pid));
    await assert.rejects(() => stat(allSpawns[1].catalogPath));
  },
);

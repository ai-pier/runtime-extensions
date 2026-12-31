import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProviderProfile, SessionProviderResolver } from '@ai-pier/core';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';
import { LegacyHistory } from '../src/legacy.ts';
import { clearBundledCodexModelCache, type CodexBundledModel } from '../src/model-catalog.ts';
import type { FullThread } from '../src/protocol.ts';

type Params = Record<string, unknown>;

const BUNDLED: readonly CodexBundledModel[] = [
  {
    slug: 'gpt-6.2-sol',
    display_name: 'GPT-6.2-Sol',
    supported_reasoning_levels: [
      { effort: 'medium', description: 'Medium' },
      { effort: 'high', description: 'High' },
    ],
    default_reasoning_level: 'medium',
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
];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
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

function row(type: string, payload: unknown): string {
  return JSON.stringify({ timestamp: '2026-12-31T00:00:00.000Z', type, payload });
}

function makeThread(id: string, path: string): FullThread {
  return {
    id,
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    path,
    historyMode: 'paginated',
    status: { type: 'notLoaded' },
    turns: [],
  };
}

test('LegacyHistory.readTurnContext extracts latest model and effort from turn_context and thread_settings_applied across reverse and incremental scans', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-turn-ctx-model-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-ctx-1.jsonl');

  const initial =
    [
      row('session_meta', { id: 'ctx-1' }),
      row('turn_context', {
        turn_id: 'turn-1',
        approval_policy: 'on-request',
        model: 'org/pool/gpt-6-2-sol-261117',
        effort: 'high',
      }),
      row('event_msg', { type: 'mcp_tool_call_end', blob: 'X'.repeat(360_000) }),
    ].join('\n') + '\n';
  await writeFile(file, initial);

  const history = new LegacyHistory(home);
  const threadRef = makeThread('ctx-1', file);

  const cold1 = await history.readTurnContext(threadRef);
  assert.equal(cold1.permissionMode, 'ask-user');
  assert.equal(cold1.model, 'org/pool/gpt-6-2-sol-261117');
  assert.equal(cold1.effort, 'high');

  const settingsApplied = row('event_msg', {
    type: 'thread_settings_applied',
    thread_settings: {
      model: 'org/pool/gpt-6-3-astra-261201',
      reasoning_effort: 'xhigh',
      service_tier: 'priority',
    },
  });
  await appendFile(file, settingsApplied.slice(0, 32));
  const duringPartial = await history.readTurnContext(threadRef);
  assert.equal(duringPartial.model, 'org/pool/gpt-6-2-sol-261117');
  assert.equal(duringPartial.effort, 'high');

  await appendFile(file, settingsApplied.slice(32) + '\n');
  const inc2 = await history.readTurnContext(threadRef);
  const cold2 = await new LegacyHistory(home).readTurnContext(threadRef);
  assert.equal(inc2.model, 'org/pool/gpt-6-3-astra-261201');
  assert.equal(inc2.effort, 'xhigh');
  assert.equal(inc2.serviceTier, 'priority');
  assert.deepEqual(inc2, cold2);

  await appendFile(
    file,
    row('event_msg', {
      type: 'thread_settings_applied',
      thread_settings: { reasoning_effort: null },
    }) + '\n',
  );
  const inc3 = await history.readTurnContext(threadRef);
  const cold3 = await new LegacyHistory(home).readTurnContext(threadRef);
  assert.equal(inc3.model, 'org/pool/gpt-6-3-astra-261201');
  assert.equal(inc3.effort, undefined);
  assert.deepEqual(inc3, cold3);

  await appendFile(
    file,
    row('event_msg', {
      type: 'thread_settings_applied',
      threadSettings: { model: 'custom/coder-v2', reasoningEffort: 'low' },
    }) + '\n',
  );
  const inc4 = await history.readTurnContext(threadRef);
  const cold4 = await new LegacyHistory(home).readTurnContext(threadRef);
  assert.equal(inc4.model, 'custom/coder-v2');
  assert.equal(inc4.effort, 'low');
  assert.deepEqual(inc4, cold4);
});

test('idle-unloaded proxy session recovers model from rollout turn_context when callback omits settings.model and thread/read omits model, while explicit settings.model takes precedence', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-b1-reap-'));
  const cwd = await mkdtemp(join(tmpdir(), 'pier-codex-b1-cwd-'));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await mkdir(join(home, 'sessions'), { recursive: true });
  const rolloutPath = join(home, 'sessions', 'rollout-proxy-b1-thread.jsonl');
  const assigned = new Map<string, string>();
  const requests: Array<{ method: string; params: Params }> = [];
  const observers = new Set<(frame: unknown) => void>();
  let loaded = false;
  let statusType: 'idle' | 'active' | 'notLoaded' = 'notLoaded';
  let inMemoryModel: string | undefined;
  let turnSeq = 0;

  const rpc: CodexRpc = {
    experimentalApi: true,
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async respond() {},
    async request(method, rawParams) {
      const p = (rawParams ?? {}) as Params;
      requests.push({ method, params: p });
      if (method === 'config/read') {
        return { config: { model_provider: 'proxy-gw' } };
      }
      if (method === 'thread/start') {
        const id = 'proxy-b1-thread';
        loaded = true;
        statusType = 'idle';
        inMemoryModel = typeof p.model === 'string' ? p.model : undefined;
        await writeFile(
          rolloutPath,
          [
            row('session_meta', { id, cwd, model_provider: 'proxy-gw' }),
            row('turn_context', {
              turn_id: 'turn-0',
              approval_policy: 'on-request',
              model: inMemoryModel,
              effort: 'high',
            }),
          ].join('\n') + '\n',
        );
        return {
          thread: {
            id,
            cwd,
            path: rolloutPath,
            preview: 'b1',
            updatedAt: 10,
            status: { type: 'idle' },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            model: inMemoryModel,
            turns: [],
          },
        };
      }
      if (method === 'thread/unsubscribe') {
        loaded = false;
        statusType = 'notLoaded';
        inMemoryModel = undefined;
        return { status: 'unsubscribed' };
      }
      if (method === 'thread/loaded/list') {
        return { data: loaded ? ['proxy-b1-thread'] : [], nextCursor: null };
      }
      if (method === 'thread/turns/list') {
        return { data: [], nextCursor: null };
      }
      if (method === 'thread/read') {
        const id = String(p.threadId);
        return {
          thread: {
            id,
            cwd,
            path: rolloutPath,
            preview: 'b1',
            updatedAt: 20,
            status: { type: statusType },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            // Unloaded threads omit model (null/undefined) in thread/read metadata
            ...(loaded && inMemoryModel ? { model: inMemoryModel } : { model: null }),
            turns: [],
          },
        };
      }
      if (method === 'thread/resume') {
        loaded = true;
        statusType = 'idle';
        inMemoryModel = typeof p.model === 'string' ? p.model : undefined;
        return {
          thread: {
            id: String(p.threadId),
            cwd,
            path: rolloutPath,
            preview: 'b1',
            updatedAt: 30,
            status: { type: 'idle' },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            ...(inMemoryModel ? { model: inMemoryModel } : { model: null }),
            turns: [],
          },
        };
      }
      if (method === 'thread/fork') {
        const forkedModel = typeof p.model === 'string' ? p.model : undefined;
        return {
          thread: {
            id: 'proxy-b1-fork',
            cwd,
            path: rolloutPath,
            preview: 'b1 fork',
            updatedAt: 35,
            status: { type: 'idle' },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            ...(forkedModel ? { model: forkedModel } : {}),
            turns: [],
          },
        };
      }
      if (method === 'turn/start') {
        const id = String(p.threadId);
        const turnId = `turn-${++turnSeq}`;
        statusType = 'active';
        if (typeof p.model === 'string') {
          inMemoryModel = p.model;
          await appendFile(
            rolloutPath,
            row('turn_context', {
              turn_id: turnId,
              model: p.model,
              approval_policy: 'on-request',
            }) + '\n',
          );
        }
        const input = Array.isArray(p.input) ? p.input : [];
        queueMicrotask(() => {
          for (const listener of observers) {
            listener({
              method: 'item/completed',
              params: {
                threadId: id,
                turnId,
                item: { id: `u-${turnSeq}`, type: 'userMessage', content: input },
              },
            });
          }
        });
        return { threadId: id, turn: { id: turnId, threadId: id } };
      }
      return {};
    },
    async close() {},
  };

  const profile: ProviderProfile = {
    id: 'proxy-gw',
    label: 'Proxy GW',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    // Omit defaultModel so losing rollout fallback would send undefined -> -c model="gpt-5.4"
    hasCredentials: true,
  };
  const providers: SessionProviderResolver = {
    list: () => [profile],
    assigned: (id) => assigned.get(id),
    remember: (id, providerId) => {
      assigned.set(id, providerId);
    },
    resolve: async () => ({ profile, apiKey: 'fixture-key' }),
    models: async (_providerId, options) => ({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'org/pool/gpt-6-2-sol-261117',
          name: 'Sol Proxy',
          efforts: [
            { id: 'medium', description: '' },
            { id: 'high', description: '' },
          ],
          acceptsImages: true,
        },
        {
          id: 'org/pool/gpt-6-3-astra-261201',
          name: 'Astra Proxy',
          efforts: [{ id: 'medium', description: '' }],
          acceptsImages: true,
        },
      ],
      ...(options?.currentModel
        ? {
            current: {
              model: options.currentModel,
              ...(options.currentEffort ? { effort: options.currentEffort } : {}),
            },
          }
        : {}),
    }),
  };

  const adapter = createCodexAdapter({
    home,
    rpc,
    proxyRpc: async () => rpc,
    providers,
    idleThreadUnsubscribeMs: 30,
    resolveRoute: () => ({ mode: 'available' }),
  });
  t.after(() => adapter.close?.());

  const created = await adapter.create!(cwd, 'initial message', [], {
    provider: 'proxy-gw',
    model: 'org/pool/gpt-6-2-sol-261117',
    effort: 'high',
  });
  assert.equal(created.nativeId, 'proxy-b1-thread');

  // Finish turn and wait for idle reaper to unload thread
  statusType = 'idle';
  for (const listener of observers) {
    listener({
      method: 'turn/completed',
      params: { threadId: created.nativeId, turn: { id: created.turnId, status: 'completed' } },
    });
  }
  await waitFor(async () => requests.some((r) => r.method === 'thread/unsubscribe'));
  assert.equal(loaded, false);

  // Unloaded detail & replyModels also preserve persisted rollout model/effort
  const unloadedDetail = await adapter.read(created.nativeId);
  const unloadedCatalog = await adapter.replyModels!(created.nativeId);
  assert.deepEqual(unloadedDetail.replySelection, {
    model: 'org/pool/gpt-6-2-sol-261117',
    effort: 'high',
    permissionMode: 'ask-user',
  });
  assert.deepEqual(unloadedCatalog.current, unloadedDetail.replySelection);

  // Callback wake-up without settings.model must restore rollout turn_context.model
  const callbackReceipt = await adapter.send!(created.nativeId, 'callback wakeup');
  assert.ok(callbackReceipt.turnId);
  const resumeReq1 = requests.filter((r) => r.method === 'thread/resume').at(-1);
  const turnStart1 = requests.filter((r) => r.method === 'turn/start').at(-1);
  assert.equal(resumeReq1?.params.model, 'org/pool/gpt-6-2-sol-261117');
  assert.equal(resumeReq1?.params.modelProvider, 'proxy-gw');
  assert.equal(turnStart1?.params.model, 'org/pool/gpt-6-2-sol-261117');

  // Unload again, then verify explicit settings.model strictly overrides rollout model
  statusType = 'idle';
  for (const listener of observers) {
    listener({
      method: 'turn/completed',
      params: {
        threadId: created.nativeId,
        turn: { id: callbackReceipt.turnId, status: 'completed' },
      },
    });
  }
  await waitFor(async () => requests.filter((r) => r.method === 'thread/unsubscribe').length >= 2);
  assert.equal(loaded, false);

  const explicitReceipt = await adapter.send!(created.nativeId, 'switch explicitly', [], {
    model: 'org/pool/gpt-6-3-astra-261201',
  });
  const resumeReq2 = requests.filter((r) => r.method === 'thread/resume').at(-1);
  const turnStart2 = requests.filter((r) => r.method === 'turn/start').at(-1);
  assert.equal(resumeReq2?.params.model, 'org/pool/gpt-6-3-astra-261201');
  assert.equal(turnStart2?.params.model, 'org/pool/gpt-6-3-astra-261201');

  // Unload again, then verify same-provider fork inherits latest rollout model when t.model is null
  statusType = 'idle';
  for (const listener of observers) {
    listener({
      method: 'turn/completed',
      params: {
        threadId: created.nativeId,
        turn: { id: explicitReceipt.turnId, status: 'completed' },
      },
    });
  }
  await waitFor(async () => requests.filter((r) => r.method === 'thread/unsubscribe').length >= 3);
  await adapter.fork!(created.nativeId, { text: 'fork from unloaded' });
  const forkReq = requests.filter((r) => r.method === 'thread/fork').at(-1);
  const forkTurnStart = requests.filter((r) => r.method === 'turn/start').at(-1);
  assert.equal(forkReq?.params.model, 'org/pool/gpt-6-3-astra-261201');
  assert.equal(forkTurnStart?.params.model, 'org/pool/gpt-6-3-astra-261201');
});

async function writeChildProxyStub(params: {
  executable: string;
  spawnLog: string;
  rpcLog: string;
  rolloutPath: string;
  cwd: string;
  bundledSupported: boolean;
}) {
  await writeFile(
    params.executable,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
  if (${JSON.stringify(params.bundledSupported)}) {
    process.stdout.write(JSON.stringify({ models: ${JSON.stringify(BUNDLED)} }));
    process.exit(0);
  }
  process.exit(1);
}

let catalogPath = null;
let launchModel = null;
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '-c' && args[i + 1].startsWith('model_catalog_json=')) {
    catalogPath = JSON.parse(args[i + 1].slice('model_catalog_json='.length));
  }
  if (args[i] === '-c' && args[i + 1].startsWith('model=')) {
    launchModel = JSON.parse(args[i + 1].slice('model='.length));
  }
}
const catalogSlugs = catalogPath
  ? JSON.parse(readFileSync(catalogPath, 'utf8')).models.map((m) => m.slug)
  : null;
appendFileSync(
  ${JSON.stringify(params.spawnLog)},
  JSON.stringify({ pid: process.pid, launchModel, catalogPath, catalogSlugs }) + '\\n',
);

let seq = 0;
const loaded = new Set();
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
  if (method === 'thread/loaded/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [...loaded] } }) + '\\n');
    return;
  }
  if (method === 'thread/read') {
    const threadId = String(params.threadId);
    writeSync(
      1,
      JSON.stringify({
        id,
        result: {
          thread: {
            id: threadId,
            cwd: ${JSON.stringify(params.cwd)},
            path: ${JSON.stringify(params.rolloutPath)},
            preview: 'persisted',
            createdAt: 1,
            updatedAt: 2,
            status: { type: loaded.has(threadId) ? 'idle' : 'notLoaded' },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            model: null,
            turns: [],
          },
        },
      }) + '\\n',
    );
    return;
  }
  if (method === 'thread/turns/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [], nextCursor: null } }) + '\\n');
    return;
  }
  if (method === 'thread/resume') {
    const threadId = String(params.threadId);
    loaded.add(threadId);
    appendFileSync(
      ${JSON.stringify(params.rpcLog)},
      JSON.stringify({ pid: process.pid, method, params, catalogSlugs }) + '\\n',
    );
    writeSync(
      1,
      JSON.stringify({
        id,
        result: {
          thread: {
            id: threadId,
            cwd: ${JSON.stringify(params.cwd)},
            path: ${JSON.stringify(params.rolloutPath)},
            preview: 'persisted',
            createdAt: 1,
            updatedAt: 3,
            status: { type: 'idle' },
            historyMode: 'paginated',
            modelProvider: 'proxy-gw',
            model: params.model ?? null,
            turns: [],
          },
        },
      }) + '\\n',
    );
    return;
  }
  if (method === 'turn/start') {
    const threadId = String(params.threadId);
    const turnId = 'turn-' + process.pid + '-' + (++seq);
    appendFileSync(
      ${JSON.stringify(params.rpcLog)},
      JSON.stringify({ pid: process.pid, method, params, catalogSlugs }) + '\\n',
    );
    writeSync(1, JSON.stringify({ id, result: { threadId, turn: { id: turnId, threadId } } }) + '\\n');
    return;
  }
  writeSync(1, JSON.stringify({ id, result: { data: [] } }) + '\\n');
});
`,
    { mode: 0o700 },
  );
}

test(
  'cold-start callback without settings.model reopens proxy with resolvedModel when catalogSlugs lacks it, avoiding bare gpt-5.4 catalog (bundled & fallback)',
  { timeout: 15_000 },
  async (t) => {
    for (const scenario of [
      {
        name: 'bundled-catalog',
        bundledSupported: true,
        rolloutModel: 'org/pool/gpt-6-2-sol-261117',
      },
      {
        name: 'fallback-without-bundled',
        bundledSupported: false,
        rolloutModel: 'custom/private-coder-v1',
      },
    ]) {
      clearBundledCodexModelCache();
      const home = await mkdtemp(join(tmpdir(), `pier-codex-b2-${scenario.name}-`));
      const cwd = await mkdtemp(join(tmpdir(), `pier-codex-b2-cwd-${scenario.name}-`));
      t.after(async () => {
        clearBundledCodexModelCache();
        await rm(home, { recursive: true, force: true });
        await rm(cwd, { recursive: true, force: true });
      });

      await mkdir(join(home, 'sessions'), { recursive: true });
      const rolloutPath = join(home, 'sessions', 'rollout-cold-thread-1.jsonl');
      await writeFile(
        rolloutPath,
        [
          row('session_meta', { id: 'cold-thread-1', cwd, model_provider: 'proxy-gw' }),
          row('turn_context', {
            turn_id: 'turn-prev',
            approval_policy: 'on-request',
            model: scenario.rolloutModel,
            effort: 'high',
          }),
        ].join('\n') + '\n',
      );
      if (scenario.bundledSupported) {
        // Also verify contextWindowPolluted picks up context window from upgraded proxy catalog
        await writeFile(join(home, 'config.toml'), 'model_context_window = 128000\n');
      }

      const executable = join(home, 'codex-b2-stub.mjs');
      const spawnLog = join(home, 'spawns.jsonl');
      const rpcLog = join(home, 'rpcs.jsonl');
      await writeChildProxyStub({
        executable,
        spawnLog,
        rpcLog,
        rolloutPath,
        cwd,
        bundledSupported: scenario.bundledSupported,
      });

      const profile: ProviderProfile = {
        id: 'proxy-gw',
        label: 'Proxy GW',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        // Omit defaultModel so cold start launches with bare gpt-5.4
        hasCredentials: true,
      };
      const providers: SessionProviderResolver = {
        list: () => [profile],
        assigned: (id) => (id === 'cold-thread-1' ? 'proxy-gw' : undefined),
        remember: () => {},
        resolve: async () => ({ profile, apiKey: 'fixture-key' }),
      };

      const adapter = createCodexAdapter({
        home,
        executable,
        endpoint: 'stdio://',
        providers,
        proxyDrainIntervalMs: 40,
      });

      try {
        const receipt = await adapter.send!('cold-thread-1', 'callback after restart');
        assert.ok(receipt.turnId);

        const spawns = (await readFile(spawnLog, 'utf8'))
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                pid: number;
                launchModel: string | null;
                catalogPath: string | null;
                catalogSlugs: string[] | null;
              },
          );
        assert.equal(
          spawns.length,
          2,
          `${scenario.name}: cold proxy missing resolvedModel must reopen with catalog coverage`,
        );
        const [coldProc, upgradedProc] = spawns;
        assert.equal(coldProc.launchModel, 'gpt-5.4');
        assert.ok(
          !coldProc.catalogSlugs || !coldProc.catalogSlugs.includes(scenario.rolloutModel),
          `${scenario.name}: initial cold proxy must not cover rolloutModel`,
        );
        assert.ok(
          upgradedProc.catalogSlugs?.includes(scenario.rolloutModel),
          `${scenario.name}: upgraded proxy catalog must cover ${scenario.rolloutModel}`,
        );

        const rpcs = (await readFile(rpcLog, 'utf8'))
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                pid: number;
                method: string;
                params: Params;
                catalogSlugs: string[] | null;
              },
          );
        const resumeRpc = rpcs.find((entry) => entry.method === 'thread/resume');
        const turnRpc = rpcs.find((entry) => entry.method === 'turn/start');
        assert.equal(resumeRpc?.pid, upgradedProc.pid);
        assert.equal(resumeRpc?.params.model, scenario.rolloutModel);
        assert.equal(turnRpc?.pid, upgradedProc.pid);
        assert.equal(turnRpc?.params.model, scenario.rolloutModel);
        if (scenario.bundledSupported) {
          assert.equal(
            (resumeRpc?.params.config as Record<string, unknown> | undefined)?.model_context_window,
            500_000,
            'upgraded proxy must supply matched model context window on resume',
          );
        }

        // Retired cold Process #1 drains once send() exits borrow scope
        await waitFor(async () => !isPidAlive(coldProc.pid));
        if (coldProc.catalogPath) {
          await waitFor(async () => {
            try {
              await stat(coldProc.catalogPath!);
              return false;
            } catch {
              return true;
            }
          });
        }
        assert.equal(isPidAlive(upgradedProc.pid), true);
      } finally {
        await adapter.close?.();
      }
    }
  },
);

test(
  'idle-reaped thread from a retired proxy wakes on the active proxy rather than resurrecting the retired process',
  { timeout: 15_000 },
  async (t) => {
    clearBundledCodexModelCache();
    const home = await mkdtemp(join(tmpdir(), 'pier-codex-b2-retired-reap-'));
    const cwd = await mkdtemp(join(tmpdir(), 'pier-codex-b2-retired-cwd-'));
    t.after(async () => {
      clearBundledCodexModelCache();
      await rm(home, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    });

    await mkdir(join(home, 'sessions'), { recursive: true });
    const sessionsDir = join(home, 'sessions');
    const executable = join(home, 'codex-retired-reap-stub.mjs');
    const spawnLog = join(home, 'spawns.jsonl');
    const rpcLog = join(home, 'rpcs.jsonl');
    const activeSetFile = join(home, 'active-threads.json');
    const doneFlagFile = join(home, 'session-a-done.flag');
    await writeFile(activeSetFile, JSON.stringify([]));

    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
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
const catalogSlugs = catalogPath
  ? JSON.parse(readFileSync(catalogPath, 'utf8')).models.map((m) => m.slug)
  : null;
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, catalogSlugs }) + '\\n');

const loaded = new Map();
let seq = 0;
const activeIds = () => new Set(JSON.parse(readFileSync(${JSON.stringify(activeSetFile)}, 'utf8')));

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
    const model = String(params.model ?? '');
    const rolloutPath = ${JSON.stringify(sessionsDir)} + '/rollout-' + threadId + '.jsonl';
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: ${JSON.stringify(cwd)}, model_provider: 'proxy-gw' } }),
        JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn-init', approval_policy: 'on-request', model } }),
      ].join('\\n') + '\\n',
    );
    loaded.set(threadId, { model, rolloutPath });
    writeSync(1, JSON.stringify({ id, result: { thread: { id: threadId, cwd: ${JSON.stringify(cwd)}, path: rolloutPath, preview: '', createdAt: 1, updatedAt: 2, status: { type: 'idle' }, historyMode: 'paginated', modelProvider: 'proxy-gw', model, turns: [] } } }) + '\\n');
    return;
  }
  if (method === 'thread/unsubscribe') {
    loaded.delete(String(params.threadId));
    appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ pid: process.pid, method, params }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { status: 'unsubscribed' } }) + '\\n');
    return;
  }
  if (method === 'thread/loaded/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [...loaded.keys()] } }) + '\\n');
    return;
  }
  if (method === 'thread/read') {
    const threadId = String(params.threadId);
    const rec = loaded.get(threadId);
    const rolloutPath = rec?.rolloutPath ?? (${JSON.stringify(sessionsDir)} + '/rollout-' + threadId + '.jsonl');
    const status = !rec ? { type: 'notLoaded' } : activeIds().has(threadId) ? { type: 'active' } : { type: 'idle' };
    writeSync(1, JSON.stringify({ id, result: { thread: { id: threadId, cwd: ${JSON.stringify(cwd)}, path: rolloutPath, preview: '', createdAt: 1, updatedAt: 2, status, historyMode: 'paginated', modelProvider: 'proxy-gw', model: rec ? rec.model : null, turns: [] } } }) + '\\n');
    return;
  }
  if (method === 'thread/turns/list') {
    writeSync(1, JSON.stringify({ id, result: { data: [], nextCursor: null } }) + '\\n');
    return;
  }
  if (method === 'thread/resume') {
    const threadId = String(params.threadId);
    const rolloutPath = ${JSON.stringify(sessionsDir)} + '/rollout-' + threadId + '.jsonl';
    loaded.set(threadId, { model: params.model ?? null, rolloutPath });
    appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ pid: process.pid, method, params, catalogSlugs }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { thread: { id: threadId, cwd: ${JSON.stringify(cwd)}, path: rolloutPath, preview: '', createdAt: 1, updatedAt: 3, status: { type: 'idle' }, historyMode: 'paginated', modelProvider: 'proxy-gw', model: params.model ?? null, turns: [] } } }) + '\\n');
    return;
  }
  if (method === 'turn/start') {
    const threadId = String(params.threadId);
    const turnId = 'turn-' + process.pid + '-' + (++seq);
    appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ pid: process.pid, method, params, catalogSlugs }) + '\\n');
    writeSync(1, JSON.stringify({ method: 'item/completed', params: { threadId, turnId, item: { id: 'u-' + seq, type: 'userMessage', content: params.input ?? [] } } }) + '\\n');
    writeSync(1, JSON.stringify({ id, result: { threadId, turn: { id: turnId, threadId } } }) + '\\n');
    if (Array.isArray(params.input) && params.input[0]?.text === 'session A') {
      const waitDone = () => {
        if (existsSync(${JSON.stringify(doneFlagFile)})) {
          writeSync(1, JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } }) + '\\n');
          return;
        }
        setTimeout(waitDone, 20);
      };
      setTimeout(waitDone, 20);
    }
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
      hasCredentials: true,
    };
    const providers: SessionProviderResolver = {
      list: () => [profile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile, apiKey: 'fixture-key' }),
    };

    const adapter = createCodexAdapter({
      home,
      executable,
      endpoint: 'stdio://',
      providers,
      proxyDrainIntervalMs: 60,
      idleThreadUnsubscribeMs: 35,
    });
    t.after(() => adapter.close?.());

    // Create Session A & keep Session K active on Process #1 so Process #1 stays retired (not closed)
    const sessionA = await adapter.create!(cwd, 'session A', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });
    const sessionKeep = await adapter.create!(cwd, 'session K', [], {
      provider: 'proxy-gw',
      model: 'org/pool/gpt-6-2-sol-261117',
    });
    await writeFile(activeSetFile, JSON.stringify([sessionKeep.nativeId]));

    // Session B requests a new uncovered model -> Process #1 retires while Session K keeps it alive; Process #2 becomes active (covering both models)
    await adapter.create!(cwd, 'session B', [], {
      provider: 'proxy-gw',
      model: 'custom/other-model-v1',
    });

    const spawns = (await readFile(spawnLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; catalogSlugs: string[] | null });
    assert.equal(spawns.length, 2);
    const [retiredProc, activeProc] = spawns;
    assert.equal(isPidAlive(retiredProc.pid), true);
    assert.equal(isPidAlive(activeProc.pid), true);

    // Now finish Session A while Process #1 is already retired so idle reaper unsubscribes it from retiredProc
    await writeFile(doneFlagFile, 'done');
    await waitFor(async () => {
      try {
        const lines = (await readFile(rpcLog, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { pid: number; method: string; params: Params });
        return lines.some(
          (entry) =>
            entry.pid === retiredProc.pid &&
            entry.method === 'thread/unsubscribe' &&
            entry.params.threadId === sessionA.nativeId,
        );
      } catch {
        return false;
      }
    });

    // Waking Session A without settings.model must resume on activeProc (NOT retiredProc) with original model preserved
    await adapter.send!(sessionA.nativeId, 'wake session A');
    const rpcs = (await readFile(rpcLog, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            pid: number;
            method: string;
            params: Params;
            catalogSlugs?: string[] | null;
          },
      );
    const resumeA = rpcs.find(
      (entry) => entry.method === 'thread/resume' && entry.params.threadId === sessionA.nativeId,
    );
    const turnA = rpcs
      .filter(
        (entry) => entry.method === 'turn/start' && entry.params.threadId === sessionA.nativeId,
      )
      .at(-1);
    assert.equal(resumeA?.pid, activeProc.pid);
    assert.equal(resumeA?.params.model, 'org/pool/gpt-6-2-sol-261117');
    assert.equal(turnA?.pid, activeProc.pid);
    assert.equal(turnA?.params.model, 'org/pool/gpt-6-2-sol-261117');
  },
);

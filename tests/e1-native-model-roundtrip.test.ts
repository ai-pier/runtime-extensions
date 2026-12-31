import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  nativeProviderId,
  type Adapter,
  type Detail,
  type ProviderProfile,
  type ReplyModels,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCodexAdapter, type CodexRpc } from '../packages/codex/src/index.ts';
import { sanitizeCrossProviderRollout } from '../packages/codex/src/fork-rollout.ts';
import { createClaudeCompatibleAdapter } from '../packages/claude/src/index.ts';
import {
  createAgyAdapter,
  createAgyAppAdapter,
  type AgyAppBridge,
} from '../packages/agy/src/index.ts';
import { mockRpc as mockAgyRpc } from '../packages/agy/test/mock-rpc.ts';
import { seedAppDb } from '../packages/agy/test/app-fixture.ts';
import { createAcpAdapter } from '../packages/acp/src/index.ts';
import { createDshAdapter } from '../packages/dsh/src/index.ts';
import { createPiAdapter } from '../packages/pi/src/index.ts';
import { mockPi } from '../packages/pi/test/mock-pi.ts';
import { createZCodeAdapter } from '../packages/zcode/src/index.ts';
import { sqliteFixture } from '../packages/zcode/test/sqlite-fixture.ts';

function reqSessionId(r: { sessionId?: string }): string {
  assert.ok(r.sessionId, 'expected receipt.sessionId');
  return r.sessionId;
}

function hasLocalCodex(): boolean {
  try {
    execFileSync('codex', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (err) {
    assert.ok(err instanceof Error);
    return false;
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for runtime condition');
}

interface CapturedResponsesCall {
  path: string;
  body: { model?: string; input?: Array<Record<string, unknown>> };
}

async function startResponsesMockServer() {
  const calls: CapturedResponsesCall[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (!req.url?.includes('/responses') || req.method !== 'POST') {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as CapturedResponsesCall['body'];
      const idx = calls.length + 1;
      calls.push({ path: req.url, body });
      const output = [
        {
          type: 'reasoning',
          id: `rs_srv_${idx}`,
          summary: [{ type: 'summary_text', text: `t-${idx}` }],
          encrypted_content: `ENC_SECRET_${idx}`,
        },
        {
          type: 'message',
          id: `msg_srv_${idx}`,
          role: 'assistant',
          status: 'completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: `reply-${idx}-model-${body.model ?? 'none'}` }],
        },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (ev: Record<string, unknown>) =>
        res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`);
      emit({
        type: 'response.created',
        response: { id: `resp_${idx}`, status: 'in_progress', output: [] },
      });
      output.forEach((item, i) => {
        emit({ type: 'response.output_item.added', output_index: i, item });
        emit({ type: 'response.output_item.done', output_index: i, item });
      });
      emit({
        type: 'response.completed',
        response: {
          id: `resp_${idx}`,
          status: 'completed',
          output,
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        },
      });
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    port: addr.port,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function startCodexStdioAppServer(cwd: string, env: NodeJS.ProcessEnv, extraArgs: string[] = []) {
  const child = spawn('codex', ['app-server', ...extraArgs], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-4000);
  });
  const exited = once(child, 'exit');
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const observers = new Set<(frame: unknown) => void>();
  const completed = new Map<string, { status: string }>();
  const waiters = new Map<string, Array<(s: { status: string }) => void>>();
  let nextId = 1;
  let closed = false;
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as {
      id?: number;
      result?: unknown;
      error?: { message?: string };
      method?: string;
      params?: { threadId?: string; turn?: { id?: string; status?: string } };
    };
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const w = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message ?? 'codex rpc error'));
      else w.resolve(msg.result);
      return;
    }
    for (const observer of observers) observer(msg);
    if (msg.method === 'turn/completed' && msg.params?.threadId && msg.params.turn?.id) {
      const key = `${msg.params.threadId}:${msg.params.turn.id}`;
      const info = { status: msg.params.turn.status ?? 'completed' };
      completed.set(key, info);
      for (const fn of waiters.get(key) ?? []) fn(info);
      waiters.delete(key);
    }
  });
  const request = (method: string, params?: Record<string, unknown>) =>
    new Promise<unknown>((res, rej) => {
      if (closed) return rej(new Error('codex app-server closed'));
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n',
      );
    });
  const rpc: CodexRpc = {
    experimentalApi: true,
    request,
    observe: (listener) => {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    },
  };
  return {
    rpc,
    init: async () => {
      await request('initialize', {
        clientInfo: { name: 'ai_pier_e1', title: 'ai_pier_e1', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n',
      );
    },
    waitTurnCompleted: async (threadId: string, turnId: string) => {
      const key = `${threadId}:${turnId}`;
      const existing = completed.get(key);
      if (existing) return existing;
      return new Promise<{ status: string }>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Turn timeout ${key}\n${stderr}`)), 20_000);
        const list = waiters.get(key) ?? [];
        list.push((info) => {
          clearTimeout(timer);
          res(info);
        });
        waiters.set(key, list);
      });
    },
  };
}

async function mountHub(
  t: TestContext,
  stateDir: string,
  adapter: Adapter,
  source: string,
  providers?: ProviderStore,
) {
  const journal = new SendJournal(stateDir);
  const service = new PierService([{ adapter, source }], () => true);
  const app = buildServer({ service, journal, ...(providers && { providers }) });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
    journal.close();
    await adapter.close?.();
  };
  t.after(() => close());
  return { client, journal, close };
}

function claudeStub(logFile: string) {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--help')) { process.stdout.write('  --model <model>\\n  --effort <effort>\\n'); process.exit(0); }
const profile = process.env.CLAUDE_CONFIG_DIR;
const cwd = process.cwd();
const proj = join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(proj, { recursive: true });
mkdirSync(join(profile, 'sessions'), { recursive: true });
const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'claude-default';
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : 'claude-s1';
const jfile = join(proj, sid + '.jsonl');
let lastUuid = existsSync(jfile) ? (readFileSync(jfile, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)).at(-1)?.uuid ?? null) : null;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ model, sid }) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === 'control_request' && f.request?.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: { models: [{ value: 'default', displayName: 'Default' }, { value: 'claude-sonnet-4-6', displayName: 'Sonnet' }, { value: 'claude-opus-4-6', displayName: 'Opus' }] } } }) + '\\n');
    return;
  }
  if (f.type !== 'user') return;
  const uuid = f.uuid || 'u-' + Date.now();
  const aUuid = 'a-' + uuid;
  const at = new Date().toISOString();
  appendFileSync(jfile, JSON.stringify({ type: 'user', uuid, parentUuid: lastUuid, timestamp: at, cwd, sessionId: sid, isSidechain: false, message: { role: 'user', content: f.message?.content ?? 'hi' } }) + '\\n');
  appendFileSync(jfile, JSON.stringify({ type: 'assistant', uuid: aUuid, parentUuid: uuid, timestamp: at, cwd, sessionId: sid, isSidechain: false, message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok:' + model }] } }) + '\\n');
  lastUuid = aUuid;
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'user', uuid, session_id: sid, isReplay: true, message: f.message }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'assistant', uuid: aUuid, session_id: sid, message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok:' + model }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: sid, user_message_uuid: uuid, is_error: false }) + '\\n');
});`;
}

function acpStub(logFile: string, stateFile: string) {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const stateFile = ${JSON.stringify(stateFile)}, logFile = ${JSON.stringify(logFile)};
const load = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { sessions: {} });
const save = (s) => writeFileSync(stateFile, JSON.stringify(s));
const cfg = (cur) => ({ models: { currentModelId: cur, availableModels: [{ modelId: 'acp-m1', name: 'ACP M1' }, { modelId: 'acp-m2', name: 'ACP M2' }] } });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line), st = load();
  if (req.method === 'initialize') return out({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } }, ...cfg('acp-m1') } });
  if (req.method === 'session/new') { st.sessions['acp-s1'] = { cwd: req.params.cwd, model: 'acp-m1', turns: [] }; save(st); return out({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'acp-s1', ...cfg('acp-m1') } }); }
  if (req.method === 'session/load') {
    const s = st.sessions[req.params.sessionId];
    for (const t of s.turns) {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: req.params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t.u } } } });
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: req.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t.a } } } });
    }
    return out({ jsonrpc: '2.0', id: req.id, result: { sessionId: req.params.sessionId, ...cfg(s.model) } });
  }
  if (req.method === 'session/set_model') { st.sessions[req.params.sessionId].model = req.params.modelId; save(st); return out({ jsonrpc: '2.0', id: req.id, result: cfg(req.params.modelId) }); }
  if (req.method === 'session/prompt') {
    const s = st.sessions[req.params.sessionId];
    const text = req.params.prompt.map((p) => p.text || '').join('');
    appendFileSync(logFile, JSON.stringify({ model: s.model, text }) + '\\n');
    const ans = 'acp-reply:' + s.model;
    s.turns.push({ u: text, a: ans });
    save(st);
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: req.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ans } } } });
    return out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
  if (req.method === 'session/list') return out({ jsonrpc: '2.0', id: req.id, result: { sessions: Object.entries(st.sessions).map(([sessionId, v]) => ({ sessionId, cwd: v.cwd, title: 'ACP' })) } });
  out({ jsonrpc: '2.0', id: req.id, result: {} });
});`;
}

function codexConfigToml(provider: string, port: number, pathPrefix: string) {
  return [
    `model_provider = "${provider}"`,
    'model = "gpt-5.4"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    `[model_providers.${provider}]`,
    `name = "${provider}"`,
    `base_url = "http://127.0.0.1:${port}${pathPrefix}/v1"`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
  ].join('\n');
}

test(
  'E1-07: All 8 public runtimes preserve switched model & capability boundaries across plain replies and cold restart without prewarm',
  { timeout: 180_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e1-eight-runtimes-'));
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. CODEX (real codex binary + local Responses HTTP server)
    assert.equal(hasLocalCodex(), true, 'real codex binary must be installed');
    {
      const srv = await startResponsesMockServer();
      t.after(() => srv.close());
      await mkdir(join(root, 'codex-home'), { recursive: true });
      const codexHome = await realpath(join(root, 'codex-home'));
      const stateDir = join(root, 'codex-state');
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(codexHome, 'config.toml'),
        codexConfigToml('local-native', srv.port, ''),
      );
      const boot = async () => {
        const appSrv = startCodexStdioAppServer(workDir, {
          CODEX_HOME: codexHome,
          RUST_LOG: 'warn',
        });
        t.after(() => appSrv.rpc.close?.());
        await appSrv.init();
        const hub = await mountHub(
          t,
          stateDir,
          createCodexAdapter({ home: codexHome, rpc: appSrv.rpc }),
          codexHome,
        );
        return { appSrv, hub };
      };
      const r1 = await boot();
      const created = await r1.hub.client.create('codex', workDir, 'turn-1 default', randomUUID());
      const sid = reqSessionId(created);
      await r1.appSrv.waitTurnCompleted(created.nativeId!, created.turnId!);
      assert.equal(srv.calls.at(-1)?.body.model, 'gpt-5.4');
      const models = await r1.hub.client.replyModels(sid);
      const altModel = models.models.find((m) => m.id !== 'gpt-5.4')?.id;
      assert.ok(altModel);
      const sw = await r1.hub.client.send(sid, 'turn-2 switch', randomUUID(), {
        settings: { model: altModel },
      });
      await r1.appSrv.waitTurnCompleted(created.nativeId!, sw.turnId!);
      assert.equal(srv.calls.at(-1)?.body.model, altModel);
      const plain = await r1.hub.client.send(sid, 'turn-3 plain', randomUUID());
      await r1.appSrv.waitTurnCompleted(created.nativeId!, plain.turnId!);
      assert.equal(srv.calls.at(-1)?.body.model, altModel);
      assert.equal((await r1.hub.client.read(sid)).replySelection?.model, altModel);
      await r1.hub.close();

      const r2 = await boot();
      t.after(() => r2.hub.close());
      const post = await r2.hub.client.send(sid, 'turn-4 post-restart', randomUUID());
      await r2.appSrv.waitTurnCompleted(created.nativeId!, post.turnId!);
      assert.equal(
        srv.calls.at(-1)?.body.model,
        altModel,
        'codex must not drift back after cold restart',
      );
      assert.equal((await r2.hub.client.read(sid)).replySelection?.model, altModel);
    }

    // 2. CLAUDE (controlled CLI protocol + isolated profile A vs B)
    {
      const [profileA, profileB, stateDir] = [
        join(root, 'claude-a'),
        join(root, 'claude-b'),
        join(root, 'claude-state'),
      ];
      for (const d of [profileA, profileB]) await mkdir(d, { recursive: true });
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const spawnLog = join(root, 'claude-spawns.jsonl');
      const stub = join(root, 'claude-stub.mjs');
      await writeFile(stub, claudeStub(spawnLog));
      await chmod(stub, 0o755);
      const boot = (profile: string, stDir: string) =>
        mountHub(
          t,
          stDir,
          createClaudeCompatibleAdapter({
            agent: 'claude',
            profile,
            executable: stub,
            env: process.env,
            permissionMode: 'manual',
            inventory: async () => ({ sessions: new Map(), reportsStatus: false }),
          }),
          profile,
        );
      const h1 = await boot(profileA, stateDir);
      const sid = reqSessionId(
        await h1.client.create('claude', workDir, 'claude turn 1', randomUUID()),
      );
      await waitFor(async () =>
        (await h1.client.read(sid)).messages.some((m) => m.role === 'assistant'),
      );
      await h1.client.send(sid, 'claude switch', randomUUID(), {
        settings: { model: 'claude-opus-4-6' },
      });
      await waitFor(async () => (await h1.client.read(sid)).lastReplyModel === 'claude-opus-4-6');
      await h1.close();

      const h2 = await boot(profileA, stateDir);
      t.after(() => h2.close());
      await h2.client.send(sid, 'claude post restart', randomUUID());
      await waitFor(
        async () =>
          (await h2.client.read(sid)).messages.filter((m) => m.role === 'assistant').length >= 3,
      );
      const spawns = (await readFile(spawnLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { model: string });
      assert.equal(spawns.at(-1)?.model, 'claude-opus-4-6');
      const detail = await h2.client.read(sid);
      assert.equal(detail.lastReplyModel, 'claude-opus-4-6');
      assert.equal(detail.replySelection?.model, 'claude-opus-4-6');
      const hB = await boot(profileB, join(root, 'claude-state-b'));
      t.after(() => hB.close());
      assert.equal((await hB.client.list()).sessions.length, 0);
    }

    // 3. AGY CLI
    {
      const [profile, stateDir] = [join(root, 'agy-cli'), join(root, 'agy-cli-state')];
      await mkdir(profile, { recursive: true });
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const agySid = randomUUID();
      const sentModels: string[] = [];
      let currentModel = 'gemini-4-neon';
      const makeRpc = () =>
        mockAgyRpc((method, params) => {
          if (method === 'session/new' || method === 'session/resume') {
            if (method === 'session/resume') currentModel = 'gemini-4-hydrogen';
            return {
              sessionId: agySid,
              models: {
                currentModelId: `${currentModel}-high`,
                availableModels: [
                  { modelId: 'gemini-4-hydrogen-high', name: 'Hydrogen (High)' },
                  { modelId: 'gemini-4-neon-high', name: 'Neon (High)' },
                ],
              },
              modes: { currentModeId: 'default', availableModes: [] },
            };
          }
          if (method === 'session/set_config_option' && params?.configId === 'model') {
            currentModel = String(params.value);
            return {
              configOptions: [
                {
                  id: 'model',
                  currentValue: currentModel,
                  options: [{ value: currentModel, name: currentModel }],
                },
                {
                  id: 'thought_level',
                  currentValue: 'high',
                  options: [{ value: 'high', name: 'High' }],
                },
              ],
            };
          }
          if (method === 'session/set_config_option' && params?.configId === 'thought_level') {
            return {
              configOptions: [
                {
                  id: 'thought_level',
                  currentValue: String(params.value),
                  options: [{ value: String(params.value), name: String(params.value) }],
                },
              ],
            };
          }
          if (method === 'session/prompt') {
            sentModels.push(currentModel);
            return { stopReason: 'end_turn' };
          }
          return {};
        });
      const listModels = async (): Promise<ReplyModels> => ({
        controls: { model: true, effort: true },
        models: [
          {
            id: 'gemini-4-hydrogen',
            name: 'Hydrogen',
            aliases: ['gemini-4-hydrogen-high'],
            efforts: [{ id: 'high', description: '' }],
          },
          {
            id: 'gemini-4-neon',
            name: 'Neon',
            aliases: ['gemini-4-neon-high'],
            efforts: [{ id: 'high', description: '' }],
          },
        ],
      });
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createAgyAdapter({
            profile,
            rpc: makeRpc().rpc,
            listModels,
            checkWriters: async () => new Set(),
          }),
          profile,
        );
      const h1 = await boot();
      const sid = reqSessionId(await h1.client.create('agy', workDir, 'agy turn 1', randomUUID()));
      await h1.client.send(sid, 'agy switch', randomUUID(), {
        settings: { model: 'gemini-4-neon', effort: 'high' },
      });
      const logsDir = join(profile, 'brain', agySid, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-30T10:00:00Z',
            content: '<USER_REQUEST>\nhi\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-30T10:00:01Z',
            model: 'gemini-4-neon-high',
            content: 'done',
          }),
        ].join('\n') + '\n',
      );
      seedAppDb(profile, [
        {
          id: agySid,
          title: 'Agy CLI',
          cwd: workDir,
          status: 'CASCADE_RUN_STATUS_IDLE',
          updatedAt: '2026-12-30T10:00:01Z',
          appDataDir: basename(profile),
        },
      ]);
      await h1.close();

      const h2 = await boot();
      t.after(() => h2.close());
      await h2.client.send(sid, 'agy post restart', randomUUID());
      assert.equal(sentModels.at(-1), 'gemini-4-neon');
      const detail = await h2.client.read(sid);
      assert.equal(detail.lastReplyModel, 'gemini-4-neon-high');
      assert.equal(detail.replySelection?.model, 'gemini-4-neon');
      assert.equal(detail.replySelection?.effort, 'high');
    }

    // 4. AGY-APP
    {
      const [profile, stateDir] = [join(root, 'agy-app'), join(root, 'agy-app-state')];
      const nativeId = randomUUID();
      const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
      const transcriptFile = join(logsDir, 'transcript_full.jsonl');
      await mkdir(logsDir, { recursive: true });
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      seedAppDb(profile, [
        {
          id: nativeId,
          title: 'Agy App',
          cwd: workDir,
          status: 'CASCADE_RUN_STATUS_IDLE',
          updatedAt: '2026-12-30T10:00:00Z',
          appDataDir: basename(profile),
        },
      ]);
      const bridgeSends: Array<{ model?: string }> = [];
      let step = 0;
      const appendTurn = async (text: string, model?: string) => {
        const prev = existsSync(transcriptFile) ? await readFile(transcriptFile, 'utf8') : '';
        const now = new Date().toISOString();
        await writeFile(
          transcriptFile,
          prev +
            JSON.stringify({
              step_index: step++,
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              status: 'DONE',
              created_at: now,
              content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
            }) +
            '\n' +
            JSON.stringify({
              step_index: step++,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: now,
              model: model ?? 'pro',
              content: 'ok',
            }) +
            '\n',
        );
      };
      const bridge: AgyAppBridge = {
        health: async () => ({ ok: true, protocolVersion: 1, canSend: true, canCreate: true }),
        create: async (inp) => {
          bridgeSends.push({ model: inp.model });
          await appendTurn(inp.text, inp.model);
          return { conversationId: nativeId };
        },
        send: async (inp) => {
          bridgeSends.push({ model: inp.model });
          await appendTurn(inp.text, inp.model);
          return { conversationId: inp.conversationId };
        },
      };
      const listModels = async (): Promise<ReplyModels> => ({
        controls: { model: true, effort: true },
        models: [
          {
            id: 'gemini-4-neon',
            name: 'Neon',
            aliases: ['gemini-4-neon-xhigh'],
            efforts: [{ id: 'xhigh', description: '' }],
          },
        ],
      });
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createAgyAppAdapter({
            profile,
            bridge,
            listModels,
            watchFiles: false,
            checkWriters: async () => new Set(),
          }),
          profile,
        );
      const h1 = await boot();
      const sid = reqSessionId(
        await h1.client.create('agy-app', workDir, 'app turn 1', randomUUID()),
      );
      await h1.client.send(sid, 'app switch', randomUUID(), {
        settings: { model: 'gemini-4-neon', effort: 'xhigh' },
      });
      assert.equal(bridgeSends.at(-1)?.model, 'gemini-4-neon-xhigh');
      await h1.close();

      const h2 = await boot();
      t.after(() => h2.close());
      await h2.client.send(sid, 'app post restart', randomUUID());
      assert.equal(bridgeSends.at(-1)?.model, 'gemini-4-neon-xhigh');
      const detail = await h2.client.read(sid);
      assert.equal(detail.lastReplyModel, 'gemini-4-neon-xhigh');
      assert.equal(detail.replySelection?.model, 'gemini-4-neon');
    }

    // 5. ACP
    {
      const stateDir = join(root, 'acp-state');
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const [acpScript, acpLog, acpStore] = [
        join(root, 'acp-stub.mjs'),
        join(root, 'acp-log.jsonl'),
        join(root, 'acp-store.json'),
      ];
      await writeFile(acpScript, acpStub(acpLog, acpStore));
      await chmod(acpScript, 0o755);
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createAcpAdapter({
            id: 'acp-custom',
            label: 'ACP',
            command: process.execPath,
            args: [acpScript],
            stateDir,
            source: 'acp-e1',
          }),
          'acp-e1',
        );
      const h1 = await boot();
      const sid = reqSessionId(
        await h1.client.create('acp-custom', workDir, 'acp turn 1', randomUUID()),
      );
      await h1.client.send(sid, 'acp switch', randomUUID(), { settings: { model: 'acp-m2' } });
      await h1.client.send(sid, 'acp plain', randomUUID());
      await h1.close();

      const h2 = await boot();
      t.after(() => h2.close());
      await h2.client.send(sid, 'acp post restart', randomUUID());
      const entries = (await readFile(acpLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { model: string });
      assert.equal(entries.at(-1)?.model, 'acp-m2');
      assert.equal((await h2.client.read(sid)).replySelection?.model, 'acp-m2');
    }

    // 6. DSH
    {
      const [dshHome, stateDir] = [join(root, 'dsh-home'), join(root, 'dsh-state')];
      await mkdir(dshHome, { recursive: true });
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const mockDsh = fileURLToPath(
        new URL('../packages/dsh/test/mock-dsh-acp.mjs', import.meta.url),
      );
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createDshAdapter({
            executable: process.execPath,
            args: [mockDsh],
            profile: dshHome,
            source: dshHome,
          }),
          dshHome,
        );
      const h1 = await boot();
      const models = await h1.client.createModels('dsh', workDir);
      const targetModel =
        models.models.find((m) => m.id !== models.current?.model)?.id ?? models.models[0]!.id;
      const created = await h1.client.create('dsh', workDir, 'dsh turn 1', randomUUID());
      const sid = reqSessionId(created);
      await waitFor(async () => (await h1.client.read(sid)).session.activity.state === 'idle');
      await h1.client.send(sid, 'dsh switch', randomUUID(), { settings: { model: targetModel } });
      await waitFor(async () => (await h1.client.read(sid)).session.activity.state === 'idle');
      assert.equal((await h1.client.read(sid)).replySelection?.model, targetModel);
      await h1.close();

      const dshSessDir = join(dshHome, 'sessions', '--repo--', created.nativeId!);
      await mkdir(dshSessDir, { recursive: true });
      const t0 = Date.now();
      await writeFile(
        join(dshSessDir, 'session.jsonl'),
        [
          JSON.stringify({
            type: 'session',
            version: 4,
            id: created.nativeId!,
            createdAt: t0,
            cwd: workDir,
            isSeeded: false,
            delegationDepth: 0,
          }),
          JSON.stringify({ type: 'turn/start', seq: 0, time: t0 + 1, data: { turn: 1 } }),
          JSON.stringify({
            type: 'message/user',
            seq: 1,
            time: t0 + 2,
            data: { content: 'dsh turn 1' },
          }),
          JSON.stringify({
            type: 'turn/end',
            seq: 2,
            time: t0 + 3,
            data: { turn: 1, reason: { kind: 'completed' } },
          }),
        ].join('\n') + '\n',
      );

      const h2 = await boot();
      t.after(() => h2.close());
      await h2.client.send(sid, 'dsh post restart', randomUUID());
      await waitFor(async () => (await h2.client.read(sid)).session.activity.state === 'idle');
      const d2: Detail = await h2.client.read(sid);
      assert.ok(d2.messages.some((m) => m.text.includes('dsh post restart')));
      assert.ok(d2.replySelection?.model || d2.lastReplyModel);
    }

    // 7. PI
    {
      const pi = await mockPi();
      t.after(() => pi.close());
      const stateDir = join(root, 'pi-state');
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createPiAdapter({ ...pi.options, authorizeResume: async () => true }),
          pi.sessionDir,
        );
      const h1 = await boot();
      const sid = reqSessionId(
        await h1.client.create('pi', pi.cwd, 'pi turn 1', randomUUID(), {
          settings: { provider: 'native', model: 'example/mock-model', effort: 'high' },
        }),
      );
      const d1 = await h1.client.read(sid);
      assert.equal(d1.replySelection?.model, 'example/mock-model');
      assert.equal(d1.replySelection?.effort, 'high');
      await h1.close();

      const h2 = await boot();
      t.after(() => h2.close());
      assert.equal((await h2.client.read(sid)).replySelection?.model, 'example/mock-model');
      await h2.client.send(sid, 'pi post restart', randomUUID());
      const d2 = await h2.client.read(sid);
      assert.equal(d2.replySelection?.model, 'example/mock-model');
      assert.ok(d2.lastReplyModel);
    }

    // 8. ZCODE (native-managed: rejects explicit model with 409)
    {
      const zf = await sqliteFixture();
      t.after(() => zf.close());
      zf.writer.prepare('UPDATE session SET directory=? WHERE id=?').run(workDir, 's');
      zf.message('m1', 'user', 1);
      zf.part('p1', 'm1', 1, { type: 'text', text: 'Persisted ZCode prompt' });
      const zBin = join(zf.root, 'zcode');
      await copyFile(
        fileURLToPath(new URL('../packages/zcode/test/mock-zcode.mjs', import.meta.url)),
        zBin,
      );
      await chmod(zBin, 0o755);
      const stateDir = join(root, 'zcode-state');
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const boot = () =>
        mountHub(
          t,
          stateDir,
          createZCodeAdapter({
            dbPath: zf.dbPath,
            executable: zBin,
            env: { PATH: process.env.PATH },
          }),
          zf.dbPath,
        );
      const h1 = await boot();
      const createdZ = await h1.client.create('zcode', workDir, 'zcode create turn', randomUUID());
      assert.ok(createdZ.sessionId);
      const seeded = (await h1.client.list()).sessions.find((item) => item.nativeId === 's');
      assert.ok(seeded, 'expected persisted zcode sqlite session');
      await assert.rejects(
        () =>
          h1.client.send(seeded.id, 'forbid model', randomUUID(), {
            settings: { model: 'fake-model' },
          }),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'reply_settings_unavailable',
      );
      assert.notEqual((await h1.client.read(seeded.id)).canConfigureReply, true);
      await h1.close();

      const h2 = await boot();
      const sentZ = await h2.client.send(seeded.id, 'zcode post restart', randomUUID());
      assert.equal(sentZ.nativeId, 's');
      assert.ok(sentZ.turnId);
      const d2 = await h2.client.read(seeded.id);
      assert.notEqual(d2.canConfigureReply, true);
      assert.ok(d2.messages.length >= 1);
    }
  },
);

test(
  'E1-08: Real Codex secondary cross-provider fork A->B(promptless)->restart->C(prompted) preserves ancestor chain, history, attribution, temp cleanup, and rejects foreign identity',
  { timeout: 120_000 },
  async (t) => {
    assert.equal(hasLocalCodex(), true, 'real codex binary must be installed');
    const dir = await mkdtemp(join(tmpdir(), 'pier-e1-codex-abc-'));
    const [home, stateDir] = [join(dir, 'codex-home'), join(dir, 'state')];
    await mkdir(home, { recursive: true });
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const canonicalHome = await realpath(home);
    const srv = await startResponsesMockServer();
    t.after(async () => {
      await srv.close();
      await rm(dir, { recursive: true, force: true });
    });

    await writeFile(
      join(canonicalHome, 'config.toml'),
      codexConfigToml('target-native', srv.port, '/native'),
    );
    const proxyArgs = (id: string, model: string, apiPath: string) => [
      '-c',
      `model_provider="${id}"`,
      '-c',
      `model="${model}"`,
      '-c',
      `model_providers.${id}.name="${id}"`,
      '-c',
      `model_providers.${id}.base_url="http://127.0.0.1:${srv.port}/${apiPath}/v1"`,
      '-c',
      `model_providers.${id}.wire_api="responses"`,
      '-c',
      `model_providers.${id}.requires_openai_auth=false`,
      '-c',
      `model_providers.${id}.supports_websockets=false`,
      '-c',
      `model_providers.${id}.request_max_retries=0`,
      '-c',
      `model_providers.${id}.stream_max_retries=0`,
    ];
    const observedForkPaths: string[] = [];
    const spyRpc = (base: CodexRpc): CodexRpc => ({
      ...base,
      request: async (method, params) => {
        if (method === 'thread/fork' && params && typeof params.path === 'string')
          observedForkPaths.push(params.path);
        return base.request(method, params);
      },
    });
    const profiles: ProviderProfile[] = [
      {
        id: 'proxy-a',
        label: 'Proxy A',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: `http://127.0.0.1:${srv.port}/pa/v1`,
        defaultModel: 'model-pa',
        hasCredentials: true,
      },
      {
        id: 'proxy-c',
        label: 'Proxy C',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: `http://127.0.0.1:${srv.port}/pc/v1`,
        defaultModel: 'model-pc',
        hasCredentials: true,
      },
    ];

    const bootInstance = async () => {
      const journal = new SendJournal(stateDir);
      const providers = new ProviderStore(stateDir, {});
      providers.registerExtension('e1-abc-ext', {
        providers: profiles.map((p) => ({
          id: p.id,
          label: p.label,
          wireApi: 'openai-responses' as const,
          baseUrl: p.baseUrl!,
          defaultModel: p.defaultModel,
          listModels: async () => [{ id: p.defaultModel!, name: p.defaultModel!, efforts: [] }],
        })),
      });
      const nativeSrv = startCodexStdioAppServer(dir, {
        CODEX_HOME: canonicalHome,
        RUST_LOG: 'warn',
      });
      const proxyASrv = startCodexStdioAppServer(
        dir,
        { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' },
        proxyArgs('proxy-a', 'model-pa', 'pa'),
      );
      const proxyCSrv = startCodexStdioAppServer(
        dir,
        { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' },
        proxyArgs('proxy-c', 'model-pc', 'pc'),
      );
      t.after(async () => {
        await nativeSrv.rpc.close?.();
        await proxyASrv.rpc.close?.();
        await proxyCSrv.rpc.close?.();
      });
      await Promise.all([nativeSrv.init(), proxyASrv.init(), proxyCSrv.init()]);
      const bindings = journal.sessionProviders(canonicalHome);
      const adapter = createCodexAdapter({
        home: canonicalHome,
        rpc: spyRpc(nativeSrv.rpc),
        proxyRpc: async (p) =>
          p.profile.id === 'proxy-a' ? spyRpc(proxyASrv.rpc) : spyRpc(proxyCSrv.rpc),
        providers: providers.forSource(bindings),
      });
      const service = new PierService([{ adapter, source: canonicalHome }], () => true);
      const app = buildServer({ service, journal, providers });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await app.close();
        await adapter.close?.();
        await nativeSrv.rpc.close?.();
        await proxyASrv.rpc.close?.();
        await proxyCSrv.rpc.close?.();
        journal.close();
        await providers.close();
      };
      t.after(() => close());
      return {
        client: new PierClient({ baseUrl, token: journal.token }),
        bindings,
        nativeSrv,
        proxyASrv,
        proxyCSrv,
        close,
      };
    };

    // Phase 1: Create A on proxy-a -> promptless cross-provider Fork A -> B on native
    const inst1 = await bootInstance();
    const createdA = await inst1.client.create(
      'codex',
      dir,
      'root prompt on proxy-a',
      randomUUID(),
      { settings: { provider: 'proxy-a', model: 'model-pa' } },
    );
    await inst1.proxyASrv.waitTurnCompleted(createdA.nativeId!, createdA.turnId!);
    assert.ok(
      srv.calls.at(-1)?.path.startsWith('/pa/') && srv.calls.at(-1)?.body.model === 'model-pa',
    );

    const forkedB = await inst1.client.fork(reqSessionId(createdA), randomUUID(), {
      settings: { provider: nativeProviderId },
    });
    assert.ok(
      forkedB.nativeId && forkedB.nativeId !== createdA.nativeId && forkedB.turnId === undefined,
    );
    assert.equal(observedForkPaths.length, 1);
    await assert.rejects(access(observedForkPaths[0]!));
    await assert.rejects(access(dirname(observedForkPaths[0]!)));
    const bRead = (await inst1.nativeSrv.rpc.request('thread/read', {
      threadId: forkedB.nativeId,
      includeTurns: true,
    })) as { thread: { id: string; path: string; modelProvider: string } };
    assert.equal(bRead.thread.modelProvider, 'target-native');
    const bRolloutRaw = await readFile(bRead.thread.path, 'utf8');
    assert.equal(inst1.bindings.assigned(forkedB.nativeId), nativeProviderId);
    await inst1.close();

    // Phase 2: Cold restart -> secondary prompted cross-provider Fork B -> C on proxy-c
    const inst2 = await bootInstance();
    t.after(() => inst2.close());
    const callsBeforeC = srv.calls.length;
    const forkedC = await inst2.client.fork(reqSessionId(forkedB), randomUUID(), {
      text: 'secondary fork prompt on proxy-c',
      settings: { provider: 'proxy-c', model: 'model-pc' },
    });
    assert.ok(
      forkedC.nativeId &&
        forkedC.turnId &&
        forkedC.nativeId !== createdA.nativeId &&
        forkedC.nativeId !== forkedB.nativeId,
    );
    assert.equal(observedForkPaths.length, 2);
    await assert.rejects(access(observedForkPaths[1]!));
    await assert.rejects(access(dirname(observedForkPaths[1]!)));

    await inst2.proxyCSrv.waitTurnCompleted(forkedC.nativeId, forkedC.turnId);
    const cCall = srv.calls[callsBeforeC];
    assert.ok(cCall && cCall.path.startsWith('/pc/') && cCall.body.model === 'model-pc');
    const cPayload = JSON.stringify(cCall.body.input ?? []);
    assert.ok(
      cPayload.includes('root prompt on proxy-a') &&
        cPayload.includes('secondary fork prompt on proxy-c'),
    );
    assert.equal(cPayload.includes('ENC_SECRET_1'), false);
    assert.equal(inst2.bindings.assigned(forkedC.nativeId), 'proxy-c');

    const listed = (await inst2.nativeSrv.rpc.request('thread/list', {
      limit: 100,
      modelProviders: ['proxy-a', 'target-native', 'proxy-c'],
    })) as { data: Array<{ id: string; path?: string | null }> };
    assert.deepEqual(
      new Set(listed.data.map((d) => d.id)),
      new Set([createdA.nativeId, forkedB.nativeId, forkedC.nativeId]),
    );
    assert.ok(
      listed.data.every(
        (d) =>
          d.path?.startsWith(join(canonicalHome, 'sessions')) &&
          !d.path.includes('pier-codex-fork-'),
      ),
    );
    assert.equal(await readFile(bRead.thread.path, 'utf8'), bRolloutRaw);

    // Negative: unrelated session_meta identity inside rollout MUST reject with codex_identity (502)
    const tampered = [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: forkedB.nativeId,
          forked_from_id: createdA.nativeId,
          model_provider: 'target-native',
        },
      }),
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'foreign-unrelated-thread', model_provider: 'target-native' },
      }),
    ].join('\n');
    assert.throws(
      () =>
        sanitizeCrossProviderRollout(tampered, {
          threadId: forkedB.nativeId,
          targetModelProvider: 'proxy-c',
        }),
      { code: 'codex_identity', status: 502 },
    );
  },
);

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

async function loadBuiltExtension(id) {
  if (process.env.PIER_RUNTIME_CONFIG) {
    const entries = JSON.parse(await readFile(process.env.PIER_RUNTIME_CONFIG, 'utf8'));
    const match = entries.find((entry) => entry.module.endsWith(`/dist/${id}/index.js`));
    if (match) return (await import(pathToFileURL(match.module).href)).default;
  }
  return (await import(new URL(`../dist/${id}/index.js`, import.meta.url).href)).default;
}

const claudeExtension = await loadBuiltExtension('claude');
const codexExtension = await loadBuiltExtension('codex');

function createMemoryProviderResolver(profiles) {
  const bindings = new Map();
  return {
    bindings,
    list() {
      return [
        { id: 'native', label: '原生（默认）', mode: 'native', hasCredentials: true },
        ...profiles.map(({ apiKey: _secret, ...pub }) => ({
          ...pub,
          hasCredentials: Boolean(_secret),
        })),
      ];
    },
    async resolve(providerId, expectedWireApis) {
      if (!providerId || providerId === 'native') {
        return {
          profile: { id: 'native', label: '原生（默认）', mode: 'native', hasCredentials: true },
        };
      }
      const found = profiles.find((p) => p.id === providerId);
      if (!found) {
        const err = new Error('provider_not_found');
        err.status = 404;
        throw err;
      }
      if (expectedWireApis?.length && !expectedWireApis.includes(found.wireApi)) {
        const err = new Error('provider_wire_mismatch');
        err.status = 409;
        throw err;
      }
      const { apiKey, ...pub } = found;
      return {
        profile: { ...pub, hasCredentials: Boolean(apiKey) },
        ...(apiKey && { apiKey }),
      };
    },
    async models(providerId, options) {
      const found = profiles.find((p) => p.id === providerId);
      if (!found) {
        const err = new Error('provider_not_found');
        err.status = 404;
        throw err;
      }
      const list = [
        ...new Set([
          ...(found.models ?? []),
          ...(options?.currentModel ? [options.currentModel] : []),
        ]),
      ];
      return {
        controls: { model: true, effort: false },
        ...(options?.currentModel && { current: { model: options.currentModel } }),
        models: list.map((id, index) => ({
          id,
          name: `Upstream ${id}`,
          isDefault: index === 0,
          efforts: [],
          acceptsImages: true,
        })),
      };
    },
    remember(nativeId, providerId) {
      bindings.set(nativeId, providerId);
    },
    assigned(nativeId) {
      return bindings.get(nativeId);
    },
  };
}

function emptyMcp() {
  return {
    servers: () => ({}),
    remember: () => {},
    access: () => undefined,
  };
}

test('built @ai-pier/runtime-claude spawns proxy env and forks natively with --fork-session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ext-claude-provider-'));
  const profileDir = join(dir, 'claude-home');
  const projectDir = join(dir, 'project');
  const recordFile = join(dir, 'invocations.jsonl');
  const mockClaude = join(dir, 'mock-claude.mjs');

  try {
    await mkdir(projectDir, { recursive: true });
    // Claude stores project transcripts under <profile>/projects/<encoded-cwd>/<sessionId>.jsonl
    const encodedProject = projectDir.replace(/[^A-Za-z0-9]/g, '-');
    const sessionsDir = join(profileDir, 'projects', encodedProject);
    await mkdir(sessionsDir, { recursive: true });

    const origId = '11111111-1111-4111-8111-111111111111';
    const origFile = join(sessionsDir, `${origId}.jsonl`);
    await writeFile(
      origFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u-orig-1',
          sessionId: origId,
          cwd: projectDir,
          timestamp: '2026-12-15T09:00:00.000Z',
          message: { role: 'user', content: '原始原生会话问题' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-orig-1',
          sessionId: origId,
          cwd: projectDir,
          timestamp: '2026-12-15T09:00:05.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: '原始回答' }] },
        }),
      ].join('\n') + '\n',
    );

    await writeFile(
      mockClaude,
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === 'sessions' || args[0] === '--version') {
  console.log('[]');
  process.exit(0);
}
const sessionIdx = args.indexOf('--session-id');
const resumeIdx = args.indexOf('--resume');
const settingsIdx = args.indexOf('--settings');
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const settingsPayload = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null;
const isFork = args.includes('--fork-session');
const targetId = sessionIdx >= 0 ? args[sessionIdx + 1] : args[resumeIdx + 1];

appendFileSync(
  ${JSON.stringify(recordFile)},
  JSON.stringify({
    args,
    isFork,
    targetId,
    settingsPath,
    settingsPayload,
    env: {
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      ANTHROPIC_CUSTOM_HEADERS: process.env.ANTHROPIC_CUSTOM_HEADERS ?? null,
      ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL ?? null,
    },
  }) + '\\n',
);

const rl = readline.createInterface({ input: process.stdin });
let userFrame = null;
for await (const line of rl) {
  if (line.trim()) {
    userFrame = JSON.parse(line);
    break;
  }
}

const sessionsDir = ${JSON.stringify(sessionsDir)};
const targetFile = join(sessionsDir, targetId + '.jsonl');
const prior = isFork ? readFileSync(${JSON.stringify(origFile)}, 'utf8') : '';
const userEntry = JSON.stringify({
  type: 'user',
  uuid: userFrame?.uuid ?? 'u-fork-1',
  sessionId: targetId,
  cwd: ${JSON.stringify(projectDir)},
  timestamp: new Date().toISOString(),
  message: userFrame?.message ?? { role: 'user', content: 'forked prompt' },
});
writeFileSync(targetFile, prior + userEntry + '\\n');

console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: targetId }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: targetId }));
`,
    );
    await chmod(mockClaude, 0o755);

    const resolver = createMemoryProviderResolver([
      {
        id: 'anthropic-proxy',
        label: 'Anthropic 代理网关',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:8080',
        defaultModel: 'claude-proxy-model',
        publicHeaders: { 'X-Gateway-Tenant': 'dev' },
        apiKey: 'proxy-token-xyz',
      },
      {
        id: 'local-noauth',
        label: 'Local NoAuth',
        mode: 'proxy',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:8081',
      },
    ]);

    const { adapter } = claudeExtension.create({
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: 'host-native-secret-must-not-leak',
      },
      options: { profile: profileDir, executable: mockClaude },
      sessionMcp: emptyMcp,
      providers: () => resolver,
    });

    try {
      assert.deepEqual(adapter.supportedWireApis, ['anthropic-messages']);
      assert.equal(adapter.forkRequiresPrompt, true);

      // Fork original native session onto anthropic-proxy
      const forkReqId = '22222222-2222-4222-8222-222222222222';
      const forked = await adapter.fork(origId, {
        text: '切换到代理继续处理',
        settings: { provider: 'anthropic-proxy', model: 'custom-claude-model' },
        requestId: forkReqId,
      });
      assert.notEqual(forked.nativeId, origId);
      assert.equal(adapter.sessionProvider(origId), undefined);
      assert.equal(adapter.sessionProvider(forked.nativeId), 'anthropic-proxy');

      // Also create a session on local-noauth and ensure host ANTHROPIC_API_KEY is stripped
      const created = await adapter.create(
        projectDir,
        '无密钥本地代理测试',
        [],
        { provider: 'local-noauth' },
        { requestId: '33333333-3333-4333-8333-333333333333' },
      );
      assert.equal(adapter.sessionProvider(created.nativeId), 'local-noauth');

      const lines = (await readFile(recordFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(lines.length, 2);

      // Verify fork call args and proxy env injection
      const forkCall = lines[0];
      assert.equal(forkCall.isFork, true);
      assert.ok(forkCall.args.includes('--resume'));
      assert.ok(forkCall.args.includes(origId));
      assert.ok(forkCall.args.includes('--fork-session'));
      assert.ok(forkCall.args.includes('--model'));
      assert.ok(forkCall.args.includes('custom-claude-model'));
      assert.equal(forkCall.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8080');
      assert.equal(forkCall.env.ANTHROPIC_AUTH_TOKEN, 'proxy-token-xyz');
      assert.equal(forkCall.env.ANTHROPIC_API_KEY, 'proxy-token-xyz');
      assert.equal(forkCall.env.ANTHROPIC_CUSTOM_HEADERS, 'X-Gateway-Tenant: dev');
      assert.equal(forkCall.env.ANTHROPIC_MODEL, 'custom-claude-model');
      assert.ok(forkCall.settingsPath, 'proxy launch must pass --settings override file');
      assert.equal(forkCall.settingsPayload.model, 'custom-claude-model');
      assert.deepEqual(forkCall.settingsPayload.availableModels, ['custom-claude-model']);
      assert.equal(forkCall.settingsPayload.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8080');
      assert.equal(forkCall.settingsPayload.env.ANTHROPIC_AUTH_TOKEN, 'proxy-token-xyz');
      assert.equal(forkCall.settingsPayload.env.ANTHROPIC_MODEL, 'custom-claude-model');
      assert.equal(
        forkCall.settingsPayload.env.ANTHROPIC_DEFAULT_OPUS_MODEL,
        'custom-claude-model',
      );

      // Verify no-auth proxy does NOT inherit host ANTHROPIC_API_KEY and overrides settings.json auth to empty
      const noAuthCall = lines[1];
      assert.equal(noAuthCall.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8081');
      assert.equal(noAuthCall.env.ANTHROPIC_API_KEY, null);
      assert.equal(noAuthCall.env.ANTHROPIC_AUTH_TOKEN, null);
      assert.equal(noAuthCall.settingsPayload.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8081');
      assert.equal(noAuthCall.settingsPayload.env.ANTHROPIC_API_KEY, '');
      assert.equal(noAuthCall.settingsPayload.env.ANTHROPIC_AUTH_TOKEN, '');
    } finally {
      await adapter.close?.();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('built @ai-pier/runtime-codex spawns isolated stdio proxy app-server and executes thread/fork', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ext-codex-provider-'));
  const codexHome = join(dir, 'codex-home');
  const projectDir = join(dir, 'project');
  const recordFile = join(dir, 'codex-spawns.jsonl');
  const mockCodex = join(dir, 'mock-codex.mjs');

  try {
    await mkdir(codexHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    await writeFile(
      mockCodex,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const projectDir = ${JSON.stringify(projectDir)};
const isProxy = args.some((a) => a.startsWith('model_provider='));

appendFileSync(
  ${JSON.stringify(recordFile)},
  JSON.stringify({
    args,
    isProxy,
    providerKey: process.env.PIER_CODEX_PROVIDER_KEY ?? null,
  }) + '\\n',
);

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ id: msg.id, result: { codexHome: home } }));
  } else if (msg.method === 'config/read') {
    console.log(JSON.stringify({ id: msg.id, result: { config: { model_provider: isProxy ? 'local-gateway' : 'openai' } } }));
  } else if (msg.method === 'thread/read') {
    console.log(
      JSON.stringify({
        id: msg.id,
        result: {
          thread: {
            id: msg.params.threadId,
            preview: '原生 Codex 任务',
            cwd: projectDir,
            updatedAt: 1765789200,
            status: { type: 'idle' },
            modelProvider: isProxy ? 'local-gateway' : 'openai',
            model: isProxy ? 'proxy-gpt-5.4' : 'gpt-5.4',
            turns: [],
          },
        },
      }),
    );
  } else if (msg.method === 'thread/fork') {
    appendFileSync(
      ${JSON.stringify(recordFile)},
      JSON.stringify({ rpcMethod: 'thread/fork', isProxy, params: msg.params }) + '\\n',
    );
    console.log(
      JSON.stringify({
        id: msg.id,
        result: {
          thread: {
            id: 'forked-codex-thread-99',
            preview: '原生 Codex 任务（Fork）',
            cwd: projectDir,
            updatedAt: 1765789300,
            status: { type: 'idle' },
            modelProvider: msg.params.modelProvider ?? 'openai',
            model: msg.params.model ?? 'proxy-gpt-5.4',
            turns: [],
          },
        },
      }),
    );
  } else if (msg.method === 'thread/loaded/list') {
    console.log(JSON.stringify({ id: msg.id, result: { data: ['forked-codex-thread-99'], nextCursor: null } }));
  } else if (msg.method === 'turn/start') {
    appendFileSync(
      ${JSON.stringify(recordFile)},
      JSON.stringify({ rpcMethod: 'turn/start', isProxy, params: msg.params }) + '\\n',
    );
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-proxy-1' } } }));
  }
}
`,
    );
    await chmod(mockCodex, 0o755);

    const resolver = createMemoryProviderResolver([
      {
        id: 'local-gateway',
        label: 'Local Gateway',
        mode: 'proxy',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:4000/v1',
        defaultModel: 'proxy-gpt-5.4',
        models: ['proxy-gpt-5.4', 'proxy-codex-mini'],
        publicHeaders: { 'X-Route': 'local-gw' },
        apiKey: 'codex-proxy-secret-888',
      },
    ]);

    const { adapter } = codexExtension.create({
      env: process.env,
      options: { profile: codexHome, executable: mockCodex },
      sessionMcp: emptyMcp,
      providers: () => resolver,
    });

    try {
      assert.deepEqual(adapter.supportedWireApis, ['openai-responses']);
      assert.equal(adapter.forkRequiresPrompt, false);

      // Zero-turn instant fork from native thread to Local Gateway proxy
      const forked = await adapter.fork('native-codex-thread-1', {
        settings: { provider: 'local-gateway' },
        requestId: '44444444-4444-4444-8444-444444444444',
      });
      assert.equal(forked.nativeId, 'forked-codex-thread-99');
      assert.equal(forked.turnId, undefined);
      assert.equal(adapter.sessionProvider('native-codex-thread-1'), undefined);
      assert.equal(adapter.sessionProvider('forked-codex-thread-99'), 'local-gateway');

      // replyModels on proxy-bound session delegates to live upstream providers.models()
      const models = await adapter.replyModels('forked-codex-thread-99');
      assert.deepEqual(
        models.models.map((m) => m.id),
        ['proxy-gpt-5.4', 'proxy-codex-mini'],
      );
      assert.equal(models.models[0].name, 'Upstream proxy-gpt-5.4');

      // Subsequent send on forked session routes to the pooled proxy app-server!
      const sent = await adapter.send('forked-codex-thread-99', '在代理通道继续写测试');
      assert.equal(sent.turnId, 'turn-proxy-1');

      // In-place provider switch on send is rejected with 409 fork_required
      await assert.rejects(
        adapter.send('forked-codex-thread-99', '尝试原地切回原生', [], { provider: 'native' }),
        (err) => err?.code === 'fork_required' && err?.status === 409,
      );

      const events = (await readFile(recordFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      const proxySpawn = events.find((e) => e.args && e.isProxy === true);
      assert.ok(proxySpawn, 'expected dedicated proxy app-server spawn');
      assert.equal(proxySpawn.providerKey, 'codex-proxy-secret-888');
      assert.ok(proxySpawn.args.includes('model_provider="local-gateway"'));
      assert.ok(
        proxySpawn.args.includes(
          'model_providers.local-gateway.base_url="http://127.0.0.1:4000/v1"',
        ),
      );
      assert.ok(proxySpawn.args.includes('model_providers.local-gateway.wire_api="responses"'));
      assert.ok(
        proxySpawn.args.includes('model_providers.local-gateway.env_key="PIER_CODEX_PROVIDER_KEY"'),
      );
      assert.ok(
        proxySpawn.args.includes('model_providers.local-gateway.requires_openai_auth=false'),
      );
      assert.ok(
        proxySpawn.args.includes('model_providers.local-gateway.supports_websockets=false'),
      );
      assert.ok(proxySpawn.args.includes('--listen'));
      assert.ok(proxySpawn.args.includes('stdio://'));
      // Secret MUST NOT appear in argv!
      assert.equal(proxySpawn.args.join(' ').includes('codex-proxy-secret-888'), false);

      const forkRpc = events.find((e) => e.rpcMethod === 'thread/fork');
      assert.ok(forkRpc && forkRpc.isProxy === true);
      assert.equal(forkRpc.params.threadId, 'native-codex-thread-1');
      assert.equal(forkRpc.params.modelProvider, 'local-gateway');
      assert.equal(forkRpc.params.model, 'proxy-gpt-5.4');

      const turnRpc = events.find((e) => e.rpcMethod === 'turn/start');
      assert.ok(turnRpc && turnRpc.isProxy === true);
      assert.equal(turnRpc.params.threadId, 'forked-codex-thread-99');
      assert.equal(turnRpc.params.model, 'proxy-gpt-5.4');
    } finally {
      await adapter.close?.();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

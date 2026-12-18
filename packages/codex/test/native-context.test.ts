import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { codexClientName, requireNativeRoute, resolveNativeRoute } from '../src/native-context.ts';
import { thread } from '../src/protocol.ts';
import type { CodexRpc } from '../src/transport.ts';
import { paginatedFixture } from './pagination-fixture.ts';

const base = {
  id: 'native-one',
  cwd: '/workspace',
  updatedAt: 1_700_000_000,
  preview: 'example',
  status: { type: 'idle' },
  historyMode: 'paginated',
  turns: [
    {
      id: 'turn-one',
      status: 'completed',
      itemsView: 'full',
      items: [
        { id: 'user-one', type: 'userMessage', content: [{ type: 'text', text: 'history' }] },
        { id: 'assistant-one', type: 'agentMessage', text: 'complete history' },
      ],
    },
  ],
};

function configRpc(config: unknown, calls: string[] = []): CodexRpc {
  return {
    async request(method) {
      calls.push(method);
      assert.equal(method, 'config/read');
      return { config };
    },
  };
}

test('thread schema preserves generic provider, originator and source metadata', () => {
  const value = thread.parse({
    ...base,
    modelProvider: 'host-gateway',
    originator: 'external-host',
    source: { kind: 'managed', revision: 'v1' },
  });
  assert.equal(value.modelProvider, 'host-gateway');
  assert.equal(value.originator, 'external-host');
  assert.deepEqual(value.source, { kind: 'managed', revision: 'v1' });
});

test('arbitrary mismatching provider is rejected before any native write or models', async () => {
  const calls: string[] = [];
  const native = thread.parse({ ...base, modelProvider: 'other-provider' });
  const rpc = configRpc({ model_provider: 'openai' }, calls);
  const route = await resolveNativeRoute(rpc, native);
  assert.equal(route.mode, 'read-only');
  await assert.rejects(
    requireNativeRoute(rpc, native),
    (error: unknown) =>
      error instanceof PierError &&
      error.code === 'native_context_unavailable' &&
      error.status === 409,
  );
  assert.deepEqual(calls, ['config/read', 'config/read']);
});

test('matching external context still requires supported explicit host dependencies', async () => {
  const native = thread.parse({
    ...base,
    modelProvider: 'custom-provider',
    originator: 'external-host',
  });
  const rpc = configRpc({ model_provider: 'custom-provider' });
  assert.equal((await resolveNativeRoute(rpc, native)).mode, 'read-only');
  assert.equal(
    (await resolveNativeRoute(rpc, native, { managedProvider: 'custom-provider' })).mode,
    'available',
  );
});

test('shared app-server, desktop and legacy client originators stay replyable when provider matches native openai', async () => {
  for (const originator of [codexClientName, 'Codex Desktop', 'agent_dialogue', 'desktop-ide']) {
    const native = thread.parse({ ...base, modelProvider: 'openai', originator });
    assert.equal(
      (await resolveNativeRoute(configRpc({}), native)).mode,
      'available',
      `expected ${originator} with openai provider to stay available`,
    );
  }
});

test('self-contained custom native configuration is allowed; unresolved credentials are not', async () => {
  const native = thread.parse({ ...base, modelProvider: 'local-provider' });
  const descriptor = { base_url: 'http://127.0.0.1:9123/v1', requires_openai_auth: false };
  assert.equal(
    (
      await resolveNativeRoute(
        configRpc({
          model_provider: 'local-provider',
          model_providers: { 'local-provider': descriptor },
        }),
        native,
      )
    ).mode,
    'available',
  );
  assert.equal(
    (
      await resolveNativeRoute(
        configRpc({
          model_provider: 'local-provider',
          model_providers: { 'local-provider': { ...descriptor, env_key: 'HOST_CREDENTIAL' } },
        }),
        native,
      )
    ).mode,
    'read-only',
  );
});

test('bounded first rollout metadata detects mismatching provider without scanning later history', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-context-'));
  try {
    const path = join(home, 'rollout.jsonl');
    await writeFile(
      path,
      JSON.stringify({
        type: 'session_meta',
        payload: { id: base.id, originator: 'external-host', model_provider: 'foreign-provider' },
      }) +
        '\n' +
        'invalid later history'.repeat(100_000),
    );
    const calls: string[] = [];
    const route = await resolveNativeRoute(
      configRpc({ model_provider: 'openai' }, calls),
      thread.parse({ ...base, path }),
      { home },
    );
    assert.equal(route.mode, 'read-only');
    assert.deepEqual(calls, ['config/read']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('metadata outside the native home and oversized first record fail closed for writes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-context-'));
  const other = await mkdtemp(join(tmpdir(), 'pier-codex-other-'));
  try {
    const path = join(other, 'rollout.jsonl');
    await writeFile(path, '{}\n');
    assert.equal(
      (await resolveNativeRoute(configRpc({}), thread.parse({ ...base, path }), { home })).mode,
      'read-only',
    );
    const oversized = join(home, 'oversized.jsonl');
    await writeFile(oversized, 'x'.repeat(65_537));
    assert.equal(
      (
        await resolveNativeRoute(configRpc({}), thread.parse({ ...base, path: oversized }), {
          home,
        })
      ).mode,
      'read-only',
    );
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test('without claimant, all Codex history stays readable but unsafe send/control/models are blocked', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-readonly-'));
  const calls: string[] = [];
  const native = { ...base, cwd: home, modelProvider: 'foreign-provider' };
  const rpc: CodexRpc = {
    async request(method, params) {
      calls.push(method);
      if (method === 'thread/read') return { thread: native };
      if (method === 'thread/turns/list' || method === 'thread/items/list')
        return paginatedFixture(method, params, native);
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/loaded/list') return { data: [native.id], nextCursor: null };
      throw new Error('Unexpected native RPC: ' + method);
    },
  };
  const adapter = createCodexAdapter({ home, rpc });
  try {
    const detail = await adapter.read(native.id);
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(
      detail.access.mode === 'read-only' && detail.access.reasonCode,
      'native_context_unavailable',
    );
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.canReview, false);
    assert.equal(detail.interruptibleTurnId, undefined);
    const denied = (error: unknown) =>
      error instanceof PierError && error.code === 'native_context_unavailable';
    await assert.rejects(adapter.send(native.id, 'must not send'), denied);
    await assert.rejects(adapter.interrupt!(native.id, 'turn-one'), denied);
    await assert.rejects(adapter.replyModels!(native.id), denied);
    await assert.rejects(adapter.inspectApprovals!(native.id), denied);
    await assert.rejects(adapter.decideApproval!(native.id, 'request-one', 'accept'), denied);
    await assert.rejects(
      adapter.answerQuestion!(native.id, { key: 'question-one', action: 'skip' }, 'request-one'),
      denied,
    );
    assert.ok(!calls.includes('turn/start'));
    assert.ok(!calls.includes('thread/resume'));
    assert.ok(!calls.includes('turn/interrupt'));
    assert.ok(!calls.includes('model/list'));
  } finally {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  }
});

test('custom resolveRoute hook allows protocol-compatible adapters to enforce their own provider check', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-custom-route-'));
  const native = { ...base, cwd: home, modelProvider: 'compatible-provider' };
  const observedProviders: Array<string | null | undefined> = [];
  const rpc: CodexRpc = {
    async request(method, params) {
      if (method === 'thread/read') return { thread: native };
      if (method === 'thread/turns/list' || method === 'thread/items/list')
        return paginatedFixture(method, params, native);
      if (method === 'thread/loaded/list') return { data: [native.id], nextCursor: null };
      if (method === 'model/list') return { data: [], nextCursor: null };
      throw new Error('Unexpected native RPC: ' + method);
    },
  };
  const adapter = createCodexAdapter({
    home,
    rpc,
    resolveRoute(_rpc, current) {
      observedProviders.push(current.modelProvider);
      return current.modelProvider === 'compatible-provider'
        ? { mode: 'available' }
        : {
            mode: 'read-only',
            reason: 'incompatible',
            reasonCode: 'native_context_unavailable',
          };
    },
  });
  try {
    const detail = await adapter.read(native.id);
    assert.equal(detail.access.mode, 'reply');
    assert.deepEqual(observedProviders, ['compatible-provider']);
  } finally {
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  }
});

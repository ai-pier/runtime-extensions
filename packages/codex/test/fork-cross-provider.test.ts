import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  nativeProviderId,
  type ProviderProfile,
  type SessionProviderResolver,
} from '@ai-pier/core';
import {
  FORK_ROLLOUT_DIAGNOSTICS_CHANNEL,
  prepareForkRollout,
  runWithForkRolloutCleanup,
  sanitizeCrossProviderRollout,
} from '../src/fork-rollout.ts';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';

function hasLocalCodex(): boolean {
  try {
    execFileSync('codex', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function makeRolloutLines(threadId: string, modelProvider: string): Record<string, unknown>[] {
  const ts = '2026-12-22T09:00:00.000Z';
  return [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: {
        id: threadId,
        cwd: '/tmp/workspace',
        model_provider: modelProvider,
        creator_account_id: 'acct_src_1',
        creator_user_id: 'user_src_1',
      },
    },
    {
      timestamp: ts,
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: '/tmp/workspace',
        approval_policy: 'on-request',
        sandbox_policy: { type: 'workspace-write' },
      },
    },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'user_message', message: 'check status' },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg_proxy_user_1',
        role: 'user',
        content: [{ type: 'input_text', text: 'check status' }],
        internal_chat_message_metadata_passthrough: { source: 'proxy' },
      },
    },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'agent_reasoning', text: 'thinking about status' },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'reasoning',
        id: 'rs_proxy_1',
        summary: [{ type: 'summary_text', text: 'thinking about status' }],
        encrypted_content: 'ENC_PROXY_REASONING_BLOB',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'compaction',
        id: 'cmp_proxy_1',
        encrypted_content: 'ENC_PROXY_COMPACTION',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'context_compaction',
        id: 'ccmp_proxy_1',
        encrypted_content: 'ENC_PROXY_CTX_COMPACTION',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: 'fc_paired_1',
        name: 'exec_command',
        arguments: '{"cmd":"pwd"}',
        call_id: 'call_paired_fn',
        encrypted_content: 'ENC_FC',
        encrypted_function_args: ['ENC_ARG_0'],
        internal_chat_message_metadata_passthrough: { trace: 1 },
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: 'fco_paired_1',
        call_id: 'call_paired_fn',
        output: '/tmp/workspace\n',
        internal_chat_message_metadata_passthrough: { trace: 2 },
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'local_shell_call',
        id: 'lsc_paired_1',
        call_id: 'call_paired_shell',
        status: 'completed',
        action: { type: 'exec', command: ['echo', 'ok'] },
        encrypted_content: 'ENC_LSC',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: 'fco_paired_shell',
        call_id: 'call_paired_shell',
        output: 'ok\n',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        id: 'ctc_paired_1',
        call_id: 'call_paired_custom',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
        encrypted_content: 'ENC_CTC',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        id: 'ctco_paired_1',
        call_id: 'call_paired_custom',
        output: 'Success',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'tool_search_call',
        id: 'tsc_paired_1',
        call_id: 'call_paired_search',
        execution: 'server',
        arguments: { query: 'files' },
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'tool_search_output',
        id: 'tso_paired_1',
        call_id: 'call_paired_search',
        status: 'completed',
        execution: 'server',
        tools: [],
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg_proxy_assistant_1',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'all good' }],
        encrypted_content: 'ENC_MSG',
      },
    },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'all good' },
    },
    // Stalled approval dangling calls + orphan output + mismatched family output
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: 'fc_dangling',
        name: 'exec_command',
        arguments: '{"cmd":"rm -rf /tmp/demo"}',
        call_id: 'call_dangling_fn',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        id: 'ctco_wrong_family',
        call_id: 'call_dangling_fn',
        output: 'wrong family',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        id: 'ctc_dangling',
        call_id: 'call_dangling_custom',
        name: 'apply_patch',
        input: '...',
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'local_shell_call',
        id: 'lsc_dangling',
        call_id: 'call_dangling_shell',
        status: 'in_progress',
        action: { type: 'exec', command: ['ls'] },
      },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: 'fco_orphan',
        call_id: 'call_never_called',
        output: 'orphan',
      },
    },
  ];
}

test('sanitizeCrossProviderRollout strips upstream IDs/ciphertexts, drops reasoning/compaction/dangling tools, and aligns compacted history', () => {
  const lines = [
    ...makeRolloutLines('thread-1', 'custom-proxy'),
    {
      timestamp: '2026-12-22T09:01:00.000Z',
      type: 'compacted',
      payload: {
        message: 'summary text',
        compaction_response_id: 'resp_old_proxy',
        replacement_history: [
          {
            type: 'message',
            id: 'msg_cmp_1',
            role: 'user',
            content: [{ type: 'input_text', text: 'earlier prompt' }],
            encrypted_content: 'ENC_1',
          },
          {
            type: 'compaction',
            id: 'cmp_nested',
            encrypted_content: 'ENC_NESTED_COMPACT',
          },
          {
            type: 'function_call',
            id: 'fc_cmp_dangling',
            name: 'exec_command',
            arguments: '{}',
            call_id: 'call_cmp_dangling',
          },
        ],
        replacement_history_metadata: [{ tag: 'keep' }, { tag: 'drop-cmp' }, { tag: 'drop-fc' }],
      },
    },
  ];

  const raw = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const sanitized = sanitizeCrossProviderRollout(raw, {
    threadId: 'thread-1',
    targetModelProvider: 'openai',
  });
  const out = sanitized
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });

  // 1. session_meta updated to target provider and account bindings removed
  assert.equal(out[0].type, 'session_meta');
  assert.equal(out[0].payload.model_provider, 'openai');
  assert.equal('creator_account_id' in out[0].payload, false);
  assert.equal('creator_user_id' in out[0].payload, false);

  // 2. event_msg & turn_context preserved for UI history & permissionMode
  assert.ok(out.some((r) => r.type === 'turn_context'));
  assert.ok(out.some((r) => r.type === 'event_msg' && r.payload.type === 'agent_reasoning'));
  assert.ok(out.some((r) => r.type === 'event_msg' && r.payload.type === 'user_message'));
  assert.ok(out.some((r) => r.type === 'event_msg' && r.payload.type === 'agent_message'));

  // 3. response_item checks
  const responseItems = out.filter((r) => r.type === 'response_item').map((r) => r.payload);
  for (const item of responseItems) {
    assert.equal('id' in item, false, `response_item ${String(item.type)} must not carry id`);
    assert.equal('encrypted_content' in item, false);
    assert.equal('encrypted_function_args' in item, false);
    assert.equal('internal_chat_message_metadata_passthrough' in item, false);
    assert.notEqual(item.type, 'reasoning');
    assert.notEqual(item.type, 'compaction');
    assert.notEqual(item.type, 'context_compaction');
  }

  // Paired tool calls & outputs preserved
  const keptCallIds = responseItems
    .filter((i) => typeof i.call_id === 'string')
    .map((i) => `${String(i.type)}:${String(i.call_id)}`);
  assert.deepEqual(keptCallIds, [
    'function_call:call_paired_fn',
    'function_call_output:call_paired_fn',
    'local_shell_call:call_paired_shell',
    'function_call_output:call_paired_shell',
    'custom_tool_call:call_paired_custom',
    'custom_tool_call_output:call_paired_custom',
    'tool_search_call:call_paired_search',
    'tool_search_output:call_paired_search',
  ]);

  // 4. compacted.replacement_history sanitized with aligned metadata
  const compacted = out.find((r) => r.type === 'compacted');
  assert.ok(compacted);
  assert.equal('compaction_response_id' in compacted.payload, false);
  assert.deepEqual(compacted.payload.replacement_history, [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'earlier prompt' }],
    },
  ]);
  assert.deepEqual(compacted.payload.replacement_history_metadata, [{ tag: 'keep' }]);
});

test('sanitizeCrossProviderRollout fails closed on malformed JSON, empty input, and session_meta mismatch', () => {
  assert.throws(
    () => sanitizeCrossProviderRollout('   \n', { threadId: 't1', targetModelProvider: 'openai' }),
    { code: 'codex_protocol', status: 502 },
  );
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(
        JSON.stringify({ type: 'session_meta', payload: { id: 'wrong-id' } }) + '\n',
        { threadId: 't1', targetModelProvider: 'openai' },
      ),
    { code: 'codex_identity', status: 502 },
  );
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(
        JSON.stringify({ type: 'session_meta', payload: { id: 't1' } }) + '\n{broken-json\n',
        { threadId: 't1', targetModelProvider: 'openai' },
      ),
    { code: 'codex_protocol', status: 502 },
  );
});

test('prepareForkRollout enforces same-provider fast path, rollout-meta mismatch detection, permissions, bounds, symlink escape, and cleanup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-rollout-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex-home');
  const sessionsDir = join(home, 'sessions', '2026', '12', '22');
  await mkdir(sessionsDir, { recursive: true });

  const threadId = 'thread-cross-1';
  const rolloutPath = join(sessionsDir, `rollout-2026-12-22-${threadId}.jsonl`);
  const originalContent =
    makeRolloutLines(threadId, 'proxy-a')
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n';
  await writeFile(rolloutPath, originalContent, 'utf8');

  const nativeRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: null } };
      throw new Error(`Unexpected RPC ${method}`);
    },
  };
  const proxyARpc: CodexRpc = {
    async request(method) {
      throw new Error(`Unexpected RPC ${method}`);
    },
  };

  const baseThread = {
    id: threadId,
    path: rolloutPath,
    cwd: dir,
    updatedAt: 1,
    preview: 'check status',
    status: { type: 'idle' },
  };

  // 1. Same provider (proxy-a -> proxy-a): zero temp files, even when file exceeds maxBytes
  const sameProxy = await prepareForkRollout({
    home,
    sourceThread: { ...baseThread, modelProvider: 'proxy-a' },
    sourceProviderId: 'proxy-a',
    target: { rpc: proxyARpc, providerId: 'proxy-a', isProxy: true },
    maxBytes: 64,
  });
  assert.equal(sameProxy.path, undefined);
  await sameProxy.cleanup();

  // 2. Rollout session_meta mismatch (Pier binding missing -> native === native, but rollout is proxy-a!)
  const metaMismatch = await prepareForkRollout({
    home,
    sourceThread: baseThread,
    sourceProviderId: nativeProviderId,
    target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
  });
  assert.ok(metaMismatch.path, 'must sanitize when rollout session_meta.model_provider differs');
  const tempPath = metaMismatch.path;
  const fileMode = (await stat(tempPath)).mode & 0o777;
  const dirMode = (await stat(dirname(tempPath))).mode & 0o777;
  assert.equal(fileMode, 0o600);
  assert.equal(dirMode, 0o700);
  const sanitizedOnDisk = await readFile(tempPath, 'utf8');
  assert.equal(JSON.parse(sanitizedOnDisk.split('\n')[0]).payload.model_provider, 'openai');
  // Original file untouched
  assert.equal(await readFile(rolloutPath, 'utf8'), originalContent);
  // Cleanup removes temp file and directory
  await metaMismatch.cleanup();
  await assert.rejects(access(tempPath));
  await assert.rejects(access(dirname(tempPath)));

  // 3. Cross-provider exceeds maxBytes -> fails closed with 413 rollout_too_large
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: baseThread,
      sourceProviderId: 'proxy-a',
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
      maxBytes: 128,
    }),
    { code: 'rollout_too_large', status: 413 },
  );

  // 4. Symlink escaping $CODEX_HOME/sessions -> fails closed with codex_fork_rollout_unavailable
  const outsideFile = join(dir, 'outside-secret.jsonl');
  await writeFile(outsideFile, originalContent, 'utf8');
  const escapeLink = join(sessionsDir, `rollout-2026-12-22-escape-id.jsonl`);
  await symlink(outsideFile, escapeLink);
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: { ...baseThread, id: 'escape-id', path: escapeLink },
      sourceProviderId: 'proxy-a',
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // 5. Missing rollout on disk for cross-provider fork -> fails closed (never silently uses dirty threadId)
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: { ...baseThread, path: join(sessionsDir, 'rollout-2026-12-22-missing.jsonl') },
      sourceProviderId: 'proxy-a',
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );
});

test('P1-1a: cross-provider fork without rollout path fails closed when turns exist and allows empty sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-p1-1a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nativeRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(`Unexpected native RPC: ${method}`);
    },
  };
  const threadWithoutPath = {
    id: 'mem-thread-1',
    cwd: dir,
    updatedAt: 1,
    preview: 'hi',
    status: { type: 'idle' },
  };

  // Direct prepareForkRollout: turns.length > 0 -> fail closed
  await assert.rejects(
    prepareForkRollout({
      home: dir,
      sourceThread: { ...threadWithoutPath, turns: [{ id: 'turn-1' }] },
      sourceProviderId: 'proxy-a',
      sourceHasExplicitProviderBinding: true,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // Direct prepareForkRollout: turns unknown and no sourceRpc -> fail closed
  await assert.rejects(
    prepareForkRollout({
      home: dir,
      sourceThread: threadWithoutPath,
      sourceProviderId: 'proxy-a',
      sourceHasExplicitProviderBinding: true,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // Direct prepareForkRollout: empty history (turns: []) -> allowed
  const emptyPrepared = await prepareForkRollout({
    home: dir,
    sourceThread: { ...threadWithoutPath, turns: [] },
    sourceProviderId: 'proxy-a',
    sourceHasExplicitProviderBinding: true,
    target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
  });
  assert.equal(emptyPrepared.path, undefined);

  // End-to-end through adapter.fork: non-empty turns without path refuses thread/fork
  let forkCalled = false;
  let turnsToReturn: Array<{ id: string; status: string; items: unknown[] }> = [
    { id: 'turn-1', status: 'completed', items: [] },
  ];
  const rpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/read') {
        return {
          thread: {
            ...threadWithoutPath,
            ...(p.includeTurns ? { turns: turnsToReturn } : {}),
          },
        };
      }
      if (method === 'thread/fork') {
        forkCalled = true;
        return { thread: { ...threadWithoutPath, id: 'forked-empty-1' } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };
  const profileA: ProviderProfile = {
    id: 'proxy-a',
    label: 'Proxy A',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModel: 'proxy-model',
    hasCredentials: true,
  };
  const assigned = new Map<string, string>([[threadWithoutPath.id, 'proxy-a']]);
  const adapter = createCodexAdapter({
    home: dir,
    rpc,
    proxyRpc: async () => rpc,
    providers: {
      list: () => [profileA],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile: profileA, apiKey: 'k' }),
    },
  });
  t.after(() => adapter.close?.());

  await assert.rejects(
    adapter.fork!(threadWithoutPath.id, { settings: { provider: nativeProviderId } }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );
  assert.equal(
    forkCalled,
    false,
    'must never issue dirty thread/fork when history cannot be cleaned',
  );

  // Empty turns session without rollout path is allowed
  turnsToReturn = [];
  const okFork = await adapter.fork!(threadWithoutPath.id, {
    settings: { provider: nativeProviderId },
  });
  assert.equal(okFork.nativeId, 'forked-empty-1');
  assert.equal(forkCalled, true);
});

test('P1-1b: unbound session with rollout path fails closed when file is unreadable or missing model_provider header, and passes through when matching', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-p1-1b-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex-home');
  const sessionsDir = join(home, 'sessions', '2026', '12', '22');
  await mkdir(sessionsDir, { recursive: true });

  const nativeRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };
  const baseThread = {
    id: 'unbound-1',
    cwd: dir,
    updatedAt: 1,
    preview: 'hi',
    status: { type: 'idle' },
  };

  // 1. Unreadable / missing rollout path when unbound -> fail closed
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: {
        ...baseThread,
        path: join(sessionsDir, 'rollout-2026-12-22-unbound-1.jsonl'),
      },
      sourceProviderId: nativeProviderId,
      sourceHasExplicitProviderBinding: false,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // 2. Rollout exists but session_meta lacks model_provider -> fail closed
  const noProviderPath = join(sessionsDir, 'rollout-2026-12-22-unbound-no-mp.jsonl');
  await writeFile(
    noProviderPath,
    JSON.stringify({ type: 'session_meta', payload: { id: 'unbound-no-mp' } }) + '\n',
    'utf8',
  );
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: { ...baseThread, id: 'unbound-no-mp', path: noProviderPath },
      sourceProviderId: nativeProviderId,
      sourceHasExplicitProviderBinding: false,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // 2b. Unbound + rollout session_meta lacks model_provider, EVEN WHEN sourceThread.modelProvider
  //     matches target ('openai') -> still fails closed (must not fall back to headerProvider)
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread: {
        ...baseThread,
        id: 'unbound-no-mp',
        path: noProviderPath,
        modelProvider: 'openai',
      },
      sourceProviderId: nativeProviderId,
      sourceHasExplicitProviderBinding: false,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
    }),
    { code: 'codex_fork_rollout_unavailable', status: 409 },
  );

  // 3. Rollout exists with matching model_provider ('openai') -> same-provider fast path
  const matchingPath = join(sessionsDir, 'rollout-2026-12-22-unbound-match.jsonl');
  await writeFile(
    matchingPath,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'unbound-match', model_provider: 'openai' },
    }) + '\n',
    'utf8',
  );
  const same = await prepareForkRollout({
    home,
    sourceThread: { ...baseThread, id: 'unbound-match', path: matchingPath },
    sourceProviderId: nativeProviderId,
    sourceHasExplicitProviderBinding: false,
    target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
  });
  assert.equal(same.path, undefined);

  // 4. Conflict between rollout session_meta.model_provider ('openai') and sourceThread.modelProvider ('proxy-a')
  //    -> must NOT pass through as noopCleanup; sanitizes instead
  const conflicted = await prepareForkRollout({
    home,
    sourceThread: {
      ...baseThread,
      id: 'unbound-match',
      path: matchingPath,
      modelProvider: 'proxy-a',
    },
    sourceProviderId: nativeProviderId,
    sourceHasExplicitProviderBinding: false,
    target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
  });
  assert.ok(conflicted.path, 'header/meta provider conflict must trigger sanitization');
  await conflicted.cleanup();
});

test('P1-3: rewrites every session_meta record and enforces strict compacted history/metadata validation and 1:1 alignment', () => {
  const multiMetaJsonl = [
    {
      type: 'session_meta',
      payload: {
        id: 't-multi',
        model_provider: 'proxy-a',
        creator_account_id: 'acct-1',
        creator_user_id: 'user-1',
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-1',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      },
    },
    {
      type: 'session_meta',
      payload: {
        id: 't-multi',
        model_provider: 'proxy-legacy',
        creator_account_id: 'acct-2',
        creator_user_id: 'user-2',
      },
    },
    {
      type: 'compacted',
      payload: {
        message: 'summary',
        compaction_response_id: 'resp-old',
        replacement_history: [
          {
            type: 'message',
            id: 'm0',
            role: 'user',
            content: [{ type: 'input_text', text: 'u0' }],
          },
          { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'ENC' },
          {
            type: 'function_call',
            id: 'fc2',
            name: 'exec_command',
            arguments: '{}',
            call_id: 'c_dangling',
          },
          {
            type: 'function_call',
            id: 'fc3',
            name: 'exec_command',
            arguments: '{}',
            call_id: 'c_ok',
          },
          { type: 'function_call_output', id: 'fco4', call_id: 'c_ok', output: 'ok' },
        ],
        replacement_history_metadata: [{ idx: 0 }, { idx: 1 }, { idx: 2 }, { idx: 3 }, { idx: 4 }],
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');

  const out = sanitizeCrossProviderRollout(multiMetaJsonl, {
    threadId: 't-multi',
    targetModelProvider: 'openai',
  })
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });

  const metas = out.filter((r) => r.type === 'session_meta');
  assert.equal(metas.length, 2);
  for (const meta of metas) {
    assert.equal(meta.payload.model_provider, 'openai');
    assert.equal('creator_account_id' in meta.payload, false);
    assert.equal('creator_user_id' in meta.payload, false);
  }

  const compacted = out.find((r) => r.type === 'compacted');
  assert.ok(compacted);
  const history = compacted.payload.replacement_history as Array<Record<string, unknown>>;
  const metadata = compacted.payload.replacement_history_metadata as Array<{ idx: number }>;
  assert.equal(history.length, 3);
  assert.equal(metadata.length, 3);
  assert.deepEqual(
    metadata.map((m) => m.idx),
    [0, 3, 4],
  );

  // Subsequent session_meta with mismatched thread id -> fail closed
  const badSecondMeta = [
    { type: 'session_meta', payload: { id: 't-multi', model_provider: 'proxy-a' } },
    { type: 'session_meta', payload: { id: 'other-thread', model_provider: 'proxy-a' } },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(badSecondMeta, {
        threadId: 't-multi',
        targetModelProvider: 'openai',
      }),
    { code: 'codex_identity', status: 502 },
  );

  // Legitimate Codex native fork lineage: child -> parent -> grandparent session_meta chain.
  const forkedLineage = [
    {
      type: 'session_meta',
      payload: {
        id: 't-grandchild',
        forked_from_id: 't-parent',
        model_provider: 'openai',
        source: 'vscode',
      },
    },
    {
      type: 'session_meta',
      payload: {
        id: 't-parent',
        forked_from_id: 't-root',
        model_provider: 'openai',
        source: 'vscode',
      },
    },
    {
      type: 'session_meta',
      payload: { id: 't-root', model_provider: 'openai', source: 'vscode' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'continue from fork' }],
      },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  const sanitizedForked = sanitizeCrossProviderRollout(forkedLineage, {
    threadId: 't-grandchild',
    targetModelProvider: 'proxy-b',
  })
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
  assert.equal(sanitizedForked.length, 4);
  for (let i = 0; i < 3; i++) {
    assert.equal(sanitizedForked[i].type, 'session_meta');
    assert.equal(sanitizedForked[i].payload.model_provider, 'proxy-b');
  }
  assert.equal(sanitizedForked[0].payload.id, 't-grandchild');
  assert.equal(sanitizedForked[0].payload.forked_from_id, 't-parent');
  assert.equal(sanitizedForked[1].payload.id, 't-parent');
  assert.equal(sanitizedForked[2].payload.id, 't-root');

  // Unlinked foreign session_meta inside a forked rollout must still fail closed.
  const brokenForkedLineage = [
    {
      type: 'session_meta',
      payload: { id: 't-child', forked_from_id: 't-parent', model_provider: 'openai' },
    },
    {
      type: 'session_meta',
      payload: { id: 't-unrelated', model_provider: 'openai' },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(brokenForkedLineage, {
        threadId: 't-child',
        targetModelProvider: 'proxy-b',
      }),
    { code: 'codex_identity', status: 502 },
  );

  // Non-array replacement_history -> fail closed
  const badHistory = [
    { type: 'session_meta', payload: { id: 't1', model_provider: 'proxy-a' } },
    { type: 'compacted', payload: { replacement_history: 'not-an-array' } },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(badHistory, { threadId: 't1', targetModelProvider: 'openai' }),
    { code: 'codex_protocol', status: 502 },
  );

  // Non-array replacement_history_metadata -> fail closed
  const badMetaType = [
    { type: 'session_meta', payload: { id: 't1', model_provider: 'proxy-a' } },
    {
      type: 'compacted',
      payload: { replacement_history: [], replacement_history_metadata: { bad: true } },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(badMetaType, { threadId: 't1', targetModelProvider: 'openai' }),
    { code: 'codex_protocol', status: 502 },
  );

  // replacement_history_metadata without replacement_history -> fail closed
  const orphanMeta = [
    { type: 'session_meta', payload: { id: 't1', model_provider: 'proxy-a' } },
    { type: 'compacted', payload: { replacement_history_metadata: [{ idx: 0 }] } },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(orphanMeta, { threadId: 't1', targetModelProvider: 'openai' }),
    { code: 'codex_protocol', status: 502 },
  );

  // replacement_history_metadata length mismatch -> fail closed
  const mismatchMeta = [
    { type: 'session_meta', payload: { id: 't1', model_provider: 'proxy-a' } },
    {
      type: 'compacted',
      payload: {
        replacement_history: [{ type: 'message', role: 'user', content: [] }],
        replacement_history_metadata: [{ idx: 0 }, { idx: 1 }],
      },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
  assert.throws(
    () =>
      sanitizeCrossProviderRollout(mismatchMeta, { threadId: 't1', targetModelProvider: 'openai' }),
    { code: 'codex_protocol', status: 502 },
  );
});

test('P1-2a: surfaces temp preparation, handle close, and cleanup failures without silent swallowing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-p1-2a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex-home');
  const sessionsDir = join(home, 'sessions', '2026', '12', '22');
  await mkdir(sessionsDir, { recursive: true });

  const threadId = 'thread-err-1';
  const rolloutPath = join(sessionsDir, `rollout-2026-12-22-${threadId}.jsonl`);
  await writeFile(
    rolloutPath,
    makeRolloutLines(threadId, 'proxy-a')
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );

  const events: Array<Record<string, unknown>> = [];
  const onDiagnostic = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe(FORK_ROLLOUT_DIAGNOSTICS_CHANNEL, onDiagnostic);
  t.after(() => unsubscribe(FORK_ROLLOUT_DIAGNOSTICS_CHANNEL, onDiagnostic));

  const nativeRpc: CodexRpc = {
    async request(method) {
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };
  const sourceThread = {
    id: threadId,
    path: rolloutPath,
    cwd: dir,
    updatedAt: 1,
    preview: 'hi',
    status: { type: 'idle' },
  };

  // 1. Source handle close() failure is surfaced (not swallowed) and emits diagnostic
  const closeErr = new Error('simulated source close EIO');
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread,
      sourceProviderId: 'proxy-a',
      sourceHasExplicitProviderBinding: true,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
      fsOps: {
        open: (async (
          filePath: Parameters<typeof open>[0],
          flags: Parameters<typeof open>[1],
          mode?: Parameters<typeof open>[2],
        ) => {
          const realHandle = await open(filePath, flags, mode);
          return new Proxy(realHandle, {
            get(targetObj, prop, receiver) {
              if (prop === 'close') {
                return async () => {
                  await targetObj.close();
                  throw closeErr;
                };
              }
              const val = Reflect.get(targetObj, prop, receiver);
              return typeof val === 'function' ? val.bind(targetObj) : val;
            },
          }) as FileHandle;
        }) as typeof open,
      },
    }),
    (err: unknown) => err === closeErr,
  );
  assert.ok(events.some((e) => e.stage === 'close-source' && e.threadId === threadId));

  // 2. Temp write failure + temp rm failure emits diagnostic and propagates AggregateError with both errors
  events.length = 0;
  let createdTempDir: string | undefined;
  const writeErr = new Error('simulated temp write ENOSPC');
  const rmErr = new Error('simulated temp rm EACCES');
  await assert.rejects(
    prepareForkRollout({
      home,
      sourceThread,
      sourceProviderId: 'proxy-a',
      sourceHasExplicitProviderBinding: true,
      target: { rpc: nativeRpc, providerId: nativeProviderId, isProxy: false },
      fsOps: {
        mkdtemp: (async (prefix: string) => {
          createdTempDir = await mkdtemp(prefix);
          return createdTempDir;
        }) as typeof mkdtemp,
        open: (async (
          filePath: Parameters<typeof open>[0],
          flags: Parameters<typeof open>[1],
          mode?: Parameters<typeof open>[2],
        ) => {
          const realHandle = await open(filePath, flags, mode);
          if (String(filePath).includes('pier-codex-fork-')) {
            return new Proxy(realHandle, {
              get(targetObj, prop, receiver) {
                if (prop === 'writeFile')
                  return async () => {
                    throw writeErr;
                  };
                const val = Reflect.get(targetObj, prop, receiver);
                return typeof val === 'function' ? val.bind(targetObj) : val;
              },
            }) as FileHandle;
          }
          return realHandle;
        }) as typeof open,
        rm: (async () => {
          throw rmErr;
        }) as typeof rm,
      },
    }),
    (err: unknown) =>
      err instanceof AggregateError && err.errors.includes(writeErr) && err.errors.includes(rmErr),
  );
  assert.ok(events.some((e) => e.stage === 'remove-temp' && e.threadId === threadId));
  if (createdTempDir) await rm(createdTempDir, { recursive: true, force: true });
});

test('P1-2b: preserves providers.remember and mcp.remember when cleanup fails after thread/fork succeeds, and surfaces combined error when both fail', async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const onDiagnostic = (message: unknown) => {
    events.push(message as Record<string, unknown>);
  };
  subscribe(FORK_ROLLOUT_DIAGNOSTICS_CHANNEL, onDiagnostic);
  t.after(() => unsubscribe(FORK_ROLLOUT_DIAGNOSTICS_CHANNEL, onDiagnostic));

  // 1. Direct runWithForkRolloutCleanup: action succeeds, cleanup throws -> result preserved + diagnostic emitted
  const cleanupErr = new Error('simulated cleanup failure');
  const persisted: string[] = [];
  const result = await runWithForkRolloutCleanup(
    {
      path: '/tmp/simulated.jsonl',
      cleanup: async () => {
        throw cleanupErr;
      },
    },
    'src-thread',
    async () => {
      persisted.push('mcp', 'provider');
      return 'forked-ok-id';
    },
  );
  assert.equal(result, 'forked-ok-id');
  assert.deepEqual(persisted, ['mcp', 'provider']);
  assert.ok(events.some((e) => e.stage === 'cleanup-temp' && e.threadId === 'src-thread'));

  // 2. Direct runWithForkRolloutCleanup: both action and cleanup fail -> AggregateError surfaces both
  events.length = 0;
  const forkErr = new Error('simulated rpc failure');
  await assert.rejects(
    runWithForkRolloutCleanup(
      {
        path: '/tmp/simulated.jsonl',
        cleanup: async () => {
          throw cleanupErr;
        },
      },
      'src-thread',
      async () => {
        throw forkErr;
      },
    ),
    (err: unknown) =>
      err instanceof AggregateError &&
      err.errors.includes(forkErr) &&
      err.errors.includes(cleanupErr),
  );
  assert.ok(events.some((e) => e.stage === 'cleanup-temp' && e.threadId === 'src-thread'));

  // 3. Full adapter.fork integration (non-root POSIX): chmod 0500 on temp dir triggers real rm EACCES
  //    after thread/fork succeeds; mcp.remember & providers.remember still commit and diagnostic fires.
  if (process.getuid?.() !== 0 && process.platform !== 'win32') {
    events.length = 0;
    const dir = await mkdtemp(join(tmpdir(), 'pier-fork-p1-2b-'));
    const home = join(dir, 'codex-home');
    const sessionsDir = join(home, 'sessions', '2026', '12', '22');
    await mkdir(sessionsDir, { recursive: true });
    let lockedTempDir: string | undefined;
    t.after(async () => {
      if (lockedTempDir) {
        await chmod(lockedTempDir, 0o700);
        await rm(lockedTempDir, { recursive: true, force: true });
      }
      await rm(dir, { recursive: true, force: true });
    });

    const threadId = 'proxy-persist-1';
    const rolloutPath = join(sessionsDir, `rollout-2026-12-22-${threadId}.jsonl`);
    await writeFile(
      rolloutPath,
      makeRolloutLines(threadId, 'proxy-a')
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
      'utf8',
    );
    const sourceThread = {
      id: threadId,
      path: rolloutPath,
      cwd: dir,
      updatedAt: 1,
      preview: 'hi',
      status: { type: 'idle' },
      modelProvider: 'proxy-a',
    };
    const nativeRpc: CodexRpc = {
      async request(method, params) {
        const p = (params ?? {}) as Record<string, unknown>;
        if (method === 'config/read') return { config: { model_provider: 'openai' } };
        if (method === 'thread/read') return { thread: sourceThread };
        if (method === 'thread/fork') {
          assert.equal(typeof p.path, 'string');
          lockedTempDir = dirname(p.path as string);
          await chmod(lockedTempDir, 0o500);
          return {
            thread: { ...sourceThread, id: 'native-fork-persisted', modelProvider: 'openai' },
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    };
    const profileA: ProviderProfile = {
      id: 'proxy-a',
      label: 'Proxy A',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:19999/v1',
      defaultModel: 'proxy-model',
      hasCredentials: true,
    };
    const assigned = new Map<string, string>([[threadId, 'proxy-a']]);
    const mcpRemembered = new Map<string, string>();
    const adapter = createCodexAdapter({
      home,
      rpc: nativeRpc,
      proxyRpc: async () => nativeRpc,
      mcp: {
        access: (id) => (id === threadId ? 'read-write' : undefined),
        servers: () => ({ pier_sessions: { command: 'pier-mcp', args: [] } }),
        remember: (id, accessMode) => {
          mcpRemembered.set(id, accessMode);
        },
      },
      providers: {
        list: () => [profileA],
        assigned: (id) => assigned.get(id),
        remember: (id, p) => {
          assigned.set(id, p);
        },
        resolve: async () => ({ profile: profileA, apiKey: 'k' }),
      },
    });
    t.after(() => adapter.close?.());

    const forked = await adapter.fork!(threadId, { settings: { provider: nativeProviderId } });
    assert.equal(forked.nativeId, 'native-fork-persisted');
    assert.equal(assigned.get('native-fork-persisted'), nativeProviderId);
    assert.equal(mcpRemembered.get('native-fork-persisted'), 'read-write');
    assert.ok(events.some((e) => e.stage === 'cleanup-temp' && e.threadId === threadId));
  }
});

test('adapter.fork cleans up sanitized temp file even when thread/fork RPC throws, and keeps same-provider fork path-free', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-adapter-cleanup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex-home');
  const sessionsDir = join(home, 'sessions', '2026', '12', '22');
  await mkdir(sessionsDir, { recursive: true });

  const threadId = 'proxy-src-1';
  const rolloutPath = join(sessionsDir, `rollout-2026-12-22-${threadId}.jsonl`);
  await writeFile(
    rolloutPath,
    makeRolloutLines(threadId, 'proxy-a')
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );

  const sourceThread = {
    id: threadId,
    path: rolloutPath,
    cwd: dir,
    updatedAt: 1,
    preview: 'check status',
    status: { type: 'idle' },
    modelProvider: 'proxy-a',
  };

  let capturedTempPath: string | undefined;
  let shouldFailFork = true;
  const proxyForkCalls: Array<Record<string, unknown>> = [];

  const nativeRpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/read') return { thread: sourceThread };
      if (method === 'thread/fork') {
        assert.equal(typeof p.path, 'string');
        capturedTempPath = p.path as string;
        await access(capturedTempPath);
        if (shouldFailFork) throw new Error('simulated fork failure');
        return { thread: { ...sourceThread, id: 'native-fork-1', modelProvider: 'openai' } };
      }
      throw new Error(`Unexpected native RPC: ${method}`);
    },
  };

  const proxyRpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'config/read') return { config: { model_provider: 'proxy-a' } };
      if (method === 'thread/read') return { thread: sourceThread };
      if (method === 'thread/fork') {
        proxyForkCalls.push(p);
        return { thread: { ...sourceThread, id: 'proxy-same-fork-1', modelProvider: 'proxy-a' } };
      }
      throw new Error(`Unexpected proxy RPC: ${method}`);
    },
  };

  const profileA: ProviderProfile = {
    id: 'proxy-a',
    label: 'Proxy A',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModel: 'proxy-model',
    hasCredentials: true,
  };
  const assigned = new Map<string, string>([[threadId, 'proxy-a']]);
  const providers: SessionProviderResolver = {
    list: () => [profileA],
    assigned: (id) => assigned.get(id),
    remember: (id, p) => {
      assigned.set(id, p);
    },
    resolve: async () => ({ profile: profileA, apiKey: 'k' }),
  };

  const adapter = createCodexAdapter({
    home,
    rpc: nativeRpc,
    proxyRpc: async () => proxyRpc,
    providers,
  });
  t.after(() => adapter.close?.());

  // 1. Cross-provider fork failure still deletes temp file in finally
  await assert.rejects(
    adapter.fork!(threadId, { settings: { provider: nativeProviderId } }),
    /simulated fork failure/,
  );
  assert.ok(capturedTempPath);
  await assert.rejects(access(capturedTempPath));
  await assert.rejects(access(dirname(capturedTempPath)));

  // 2. Cross-provider fork success passes sanitized path and cleans up in finally
  shouldFailFork = false;
  capturedTempPath = undefined;
  const forked = await adapter.fork!(threadId, { settings: { provider: nativeProviderId } });
  assert.equal(forked.nativeId, 'native-fork-1');
  assert.ok(capturedTempPath);
  await assert.rejects(access(capturedTempPath));
  await assert.rejects(access(dirname(capturedTempPath)));

  // 3. Same-provider fork (proxy-a -> proxy-a) passes NO path at all
  const same = await adapter.fork!(threadId, { settings: { provider: 'proxy-a' } });
  assert.equal(same.nativeId, 'proxy-same-fork-1');
  assert.equal(proxyForkCalls.length, 1);
  assert.equal('path' in proxyForkCalls[0], false);
});

interface CapturedResponsesRequest {
  url: string;
  body: {
    model?: string;
    store?: boolean;
    input?: Array<Record<string, unknown>>;
  };
}

function startStdioAppServer(cwd: string, env: NodeJS.ProcessEnv, extraArgs: string[] = []) {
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
  const notifications: Array<{ method?: string; params?: Record<string, unknown> }> = [];
  let nextId = 1;

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
      else entry.resolve(msg.result);
    } else {
      notifications.push(msg);
      for (const observer of observers) observer(msg);
    }
  });

  const rpc: CodexRpc = {
    experimentalApi: true,
    request(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    observe(listener) {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    async close() {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited.catch(() => {});
    },
  };

  async function init() {
    await rpc.request('initialize', {
      clientInfo: { name: 'ai_pier_test', title: 'ai_pier_test', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
  }

  async function waitTurnCompleted(threadId: string, turnId: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const hit = notifications.find((n) => {
        const turn = n.params?.turn as { id?: string } | undefined;
        return (
          n.method === 'turn/completed' && n.params?.threadId === threadId && turn?.id === turnId
        );
      });
      if (hit) return hit.params?.turn as { id: string; status?: string };
      await delay(50);
    }
    throw new Error(`Timed out waiting for turn/completed (${threadId}/${turnId})\n${stderr}`);
  }

  return { rpc, init, waitTurnCompleted };
}

test(
  'real codex app-server cross-provider fork strips foreign IDs, ciphertexts, reasoning/compaction, and dangling tool calls from POST /v1/responses',
  { skip: !hasLocalCodex(), timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-codex-e2e-fork-'));
    const home = join(dir, 'codex-home');
    await mkdir(home, { recursive: true });

    const captured: CapturedResponsesRequest[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!req.url?.includes('/responses') || req.method !== 'POST') {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        const body = JSON.parse(raw) as CapturedResponsesRequest['body'];
        const idx = captured.length + 1;
        captured.push({ url: req.url, body });

        const output =
          idx === 1
            ? [
                {
                  type: 'reasoning',
                  id: 'rs_proxy_origin_1',
                  summary: [{ type: 'summary_text', text: 'proxy chain of thought' }],
                  encrypted_content: 'ENC_PROXY_REASONING_SECRET',
                },
                {
                  type: 'message',
                  id: 'msg_proxy_origin_1',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'proxy turn 1 answer' }],
                },
              ]
            : [
                {
                  type: 'message',
                  id: `msg_target_${idx}`,
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: `target reply ${idx}` }],
                },
              ];

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const writeEvent = (event: Record<string, unknown>) => {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        writeEvent({
          type: 'response.created',
          response: { id: `resp_${idx}`, status: 'in_progress', output: [] },
        });
        output.forEach((item, outputIndex) => {
          writeEvent({ type: 'response.output_item.added', output_index: outputIndex, item });
          writeEvent({ type: 'response.output_item.done', output_index: outputIndex, item });
        });
        writeEvent({
          type: 'response.completed',
          response: {
            id: `resp_${idx}`,
            status: 'completed',
            output,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        });
        res.end();
      });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    await writeFile(
      join(home, 'config.toml'),
      [
        'model_provider = "target-native"',
        'model = "gpt-5.4"',
        'approval_policy = "never"',
        'sandbox_mode = "read-only"',
        '[model_providers.target-native]',
        'name = "Target Native"',
        `base_url = "http://127.0.0.1:${addr.port}/v1"`,
        'wire_api = "responses"',
        'requires_openai_auth = false',
        'supports_websockets = false',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'),
    );

    const proxyArgs = [
      '-c',
      'model_provider="custom-proxy"',
      '-c',
      'model="proxy-gpt"',
      '-c',
      'model_providers.custom-proxy.name="Custom Proxy"',
      '-c',
      `model_providers.custom-proxy.base_url="http://127.0.0.1:${addr.port}/v1"`,
      '-c',
      'model_providers.custom-proxy.wire_api="responses"',
      '-c',
      'model_providers.custom-proxy.requires_openai_auth=false',
      '-c',
      'model_providers.custom-proxy.supports_websockets=false',
      '-c',
      'model_providers.custom-proxy.request_max_retries=0',
      '-c',
      'model_providers.custom-proxy.stream_max_retries=0',
    ];

    const canonicalHome = await realpath(home);
    const proxyServer = startStdioAppServer(
      dir,
      { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' },
      proxyArgs,
    );
    const nativeServer = startStdioAppServer(dir, { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' });

    t.after(async () => {
      await proxyServer.rpc.close?.();
      await nativeServer.rpc.close?.();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    });

    await proxyServer.init();
    await nativeServer.init();

    // 1. Create a real proxy thread and run turn 1
    const started = (await proxyServer.rpc.request('thread/start', {
      cwd: dir,
      historyMode: 'legacy',
      modelProvider: 'custom-proxy',
      model: 'proxy-gpt',
    })) as { thread: { id: string } };
    const srcId = started.thread.id;
    const t1 = (await proxyServer.rpc.request('turn/start', {
      threadId: srcId,
      input: [{ type: 'text', text: 'initial proxy prompt' }],
    })) as { turn: { id: string } };
    await proxyServer.waitTurnCompleted(srcId, t1.turn.id);

    const srcRead = (await proxyServer.rpc.request('thread/read', {
      threadId: srcId,
      includeTurns: false,
    })) as { thread: { id: string; path: string } };
    assert.ok(srcRead.thread.path);

    // Augment real rollout with cross-provider hazards: compaction, encrypted args, passthrough,
    // paired function_call + output, stalled-approval dangling calls, and orphan output.
    const ts = new Date().toISOString();
    const extraRecords = [
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg_proxy_passthrough',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'message with metadata' }],
          encrypted_content: 'ENC_MSG_SECRET',
          internal_chat_message_metadata_passthrough: { vendor: 'proxy' },
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'compaction',
          id: 'cmp_proxy_origin',
          encrypted_content: 'ENC_COMPACTION_SECRET',
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'context_compaction',
          id: 'ccmp_proxy_origin',
          encrypted_content: 'ENC_CTX_COMPACTION_SECRET',
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'fc_proxy_paired',
          name: 'exec_command',
          arguments: '{"cmd":"echo ok"}',
          call_id: 'call_paired_1',
          encrypted_content: 'ENC_FC_SECRET',
          encrypted_function_args: ['ENC_ARG_SECRET'],
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'fco_proxy_paired',
          call_id: 'call_paired_1',
          output: 'ok\n',
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'fc_stalled_approval',
          name: 'exec_command',
          arguments: '{"cmd":"cat /etc/hostname"}',
          call_id: 'call_dangling_1',
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          id: 'ctc_stalled_approval',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** End Patch',
          call_id: 'call_dangling_2',
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'local_shell_call',
          id: 'lsc_stalled_approval',
          call_id: 'call_dangling_3',
          status: 'in_progress',
          action: { type: 'exec', command: ['ls'] },
        },
      },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'fco_orphan_1',
          call_id: 'call_nonexistent',
          output: 'orphan output',
        },
      },
    ];
    const baseRaw = (await readFile(srcRead.thread.path, 'utf8')).trimEnd();
    const augmentedRaw =
      baseRaw + '\n' + extraRecords.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await writeFile(srcRead.thread.path, augmentedRaw, 'utf8');

    // Spy on nativeServer.rpc.request to verify the sanitized temp path is passed and cleaned up
    let observedForkPath: string | undefined;
    const spiedNativeRpc: CodexRpc = {
      ...nativeServer.rpc,
      async request(method, params) {
        if (method === 'thread/fork' && params && typeof params.path === 'string') {
          observedForkPath = params.path;
        }
        return nativeServer.rpc.request(method, params);
      },
    };

    const proxyProfile: ProviderProfile = {
      id: 'custom-proxy',
      label: 'Custom Proxy',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      defaultModel: 'proxy-gpt',
      hasCredentials: true,
    };
    const assigned = new Map<string, string>([[srcId, 'custom-proxy']]);
    const providers: SessionProviderResolver = {
      list: () => [proxyProfile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile: proxyProfile, apiKey: 'test-key' }),
    };

    const adapter = createCodexAdapter({
      home: canonicalHome,
      rpc: spiedNativeRpc,
      proxyRpc: async () => proxyServer.rpc,
      providers,
    });
    t.after(() => adapter.close?.());

    // 2. Cross-provider fork from custom-proxy -> native via Pier adapter
    const reqCountBefore = captured.length;
    const forked = await adapter.fork!(srcId, {
      text: 'continue safely on native',
      settings: { provider: nativeProviderId },
    });
    assert.ok(forked.nativeId && forked.turnId);
    assert.notEqual(forked.nativeId, srcId);
    assert.ok(observedForkPath, 'cross-provider fork must pass sanitized rollout path');
    // Temp file and its directory must already be removed in finally
    await assert.rejects(access(observedForkPath));
    await assert.rejects(access(dirname(observedForkPath)));

    const completedTurn = await nativeServer.waitTurnCompleted(forked.nativeId, forked.turnId);
    assert.equal(completedTurn.status, 'completed');

    // 3. Assert POST /v1/responses payload received by target upstream
    const targetReq = captured[reqCountBefore];
    assert.ok(targetReq, 'target upstream must receive POST /v1/responses');
    const input = targetReq.body.input ?? [];
    assert.ok(input.length > 0);
    const serializedInput = JSON.stringify(input);

    // No foreign upstream IDs or ciphertexts leaked into POST /v1/responses
    for (const forbidden of [
      'rs_proxy_origin_1',
      'msg_proxy_origin_1',
      'msg_proxy_passthrough',
      'cmp_proxy_origin',
      'ccmp_proxy_origin',
      'fc_proxy_paired',
      'fco_proxy_paired',
      'fc_stalled_approval',
      'ctc_stalled_approval',
      'lsc_stalled_approval',
      'fco_orphan_1',
      'ENC_PROXY_REASONING_SECRET',
      'ENC_MSG_SECRET',
      'ENC_COMPACTION_SECRET',
      'ENC_CTX_COMPACTION_SECRET',
      'ENC_FC_SECRET',
      'ENC_ARG_SECRET',
      'call_dangling_1',
      'call_dangling_2',
      'call_dangling_3',
      'call_nonexistent',
    ]) {
      assert.equal(
        serializedInput.includes(forbidden),
        false,
        `POST /v1/responses input must not contain foreign token: ${forbidden}`,
      );
    }

    for (const item of input) {
      assert.notEqual(item.type, 'reasoning');
      assert.notEqual(item.type, 'compaction');
      assert.notEqual(item.type, 'context_compaction');
      assert.equal('encrypted_content' in item, false);
      assert.equal('encrypted_function_args' in item, false);
      assert.equal('internal_chat_message_metadata_passthrough' in item, false);
    }

    // Paired tool call & output and conversation messages ARE preserved
    assert.ok(
      input.some((item) => item.type === 'function_call' && item.call_id === 'call_paired_1'),
      'paired function_call should be preserved',
    );
    assert.ok(
      input.some(
        (item) => item.type === 'function_call_output' && item.call_id === 'call_paired_1',
      ),
      'paired function_call_output should be preserved',
    );
    assert.ok(serializedInput.includes('initial proxy prompt'));
    assert.ok(serializedInput.includes('proxy turn 1 answer'));
    assert.ok(serializedInput.includes('continue safely on native'));

    // 4. Original rollout on disk was NEVER modified
    assert.equal(await readFile(srcRead.thread.path, 'utf8'), augmentedRaw);

    // 5. Forked thread persisted cleanly inside $CODEX_HOME/sessions with target model_provider
    //    and thread/list contains no temp file residue
    const forkedRead = (await nativeServer.rpc.request('thread/read', {
      threadId: forked.nativeId,
      includeTurns: true,
    })) as { thread: { path: string; modelProvider: string; turns: unknown[] } };
    assert.equal(forkedRead.thread.modelProvider, 'target-native');
    assert.ok(forkedRead.thread.path.startsWith(join(canonicalHome, 'sessions')));
    assert.ok(forkedRead.thread.turns.length >= 2);

    const listed = (await nativeServer.rpc.request('thread/list', {})) as {
      data: Array<{ id: string; path?: string | null }>;
    };
    assert.ok(
      listed.data.every((entry) => !entry.path?.includes('pier-codex-fork-')),
      'thread/list must not leak temporary sanitized rollout path',
    );
  },
);

test('sanitizeCrossProviderRollout downgrades paginated rollouts to legacy and projects item_completed events', () => {
  const threadId = '01a2a106-e0fd-7920-bd44-029eeb440e95';
  const ts = '2026-12-23T09:00:00.000Z';
  const paginatedRecords: Record<string, unknown>[] = [
    {
      timestamp: ts,
      ordinal: 0,
      type: 'session_meta',
      payload: {
        id: threadId,
        session_id: threadId,
        cwd: '/tmp/workspace',
        model_provider: 'custom-proxy',
        history_mode: 'paginated',
        context_window: { window_id: 'win-src-1' },
        creator_account_id: 'acct_proxy',
        creator_user_id: 'user_proxy',
      },
    },
    {
      timestamp: ts,
      ordinal: 1,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-p1' },
    },
    {
      timestamp: ts,
      ordinal: 2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'UserMessage',
          id: 'um_src_1',
          client_id: 'client-p1',
          content: [
            { type: 'text', text: '你好 ', text_elements: [] },
            {
              type: 'text',
              text: '@file.ts check',
              text_elements: [{ byte_range: { start: 0, end: 8 }, placeholder: '@file.ts' }],
            },
            { type: 'image', image_url: 'data:image/png;base64,AAAA' },
            { type: 'local_image', path: '/tmp/sample.png' },
            { type: 'audio', audio_url: 'data:audio/wav;base64,BBBB' },
            { type: 'local_audio', path: '/tmp/sample.wav' },
          ],
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 3,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'CommandExecution',
          id: 'call_exec_1',
          command: ['echo', 'ok'],
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 4,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_exec_1',
        name: 'exec_command',
        arguments: '{"cmd":"echo ok"}',
        encrypted_content: 'ENC_FC',
      },
    },
    {
      timestamp: ts,
      ordinal: 5,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: 'fco_1',
        call_id: 'call_exec_1',
        output: 'ok\n',
      },
    },
    {
      timestamp: ts,
      ordinal: 6,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'Reasoning',
          id: 'rs_src_1',
          summary_text: ['step one', 'step two'],
          raw_content: ['private raw thought'],
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 7,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'Reasoning',
          id: 'rs_src_empty',
          summary_text: [],
          raw_content: [],
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 8,
      type: 'response_item',
      payload: {
        type: 'reasoning',
        id: 'rs_src_1',
        summary: [{ type: 'summary_text', text: 'step one' }],
        encrypted_content: 'ENC_REASONING',
      },
    },
    {
      timestamp: ts,
      ordinal: 9,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'AgentMessage',
          id: 'msg_src_1',
          content: [
            { type: 'Text', text: 'All ' },
            { type: 'text', text: 'good.' },
          ],
          phase: 'final_answer',
          memory_citation: null,
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 10,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: {
          type: 'Plan',
          id: 'plan_src_1',
          text: '1. Verify fix',
        },
      },
    },
    {
      timestamp: ts,
      ordinal: 11,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: 'turn-p1',
        item: { type: 'ContextCompaction', id: 'cc_1' },
      },
    },
    {
      timestamp: ts,
      ordinal: 12,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-p1', last_agent_message: 'All good.' },
    },
  ];

  const output = sanitizeCrossProviderRollout(
    paginatedRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
    {
      threadId,
      targetModelProvider: 'openai',
      sourceHistoryMode: 'paginated',
    },
  );
  const parsed = output
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

  // Every line must have ordinal stripped
  for (const rec of parsed) {
    assert.equal('ordinal' in rec, false, 'downgraded rollout must not retain paginated ordinal');
  }

  // session_meta downgraded to legacy without context_window or foreign creator ids
  const meta = parsed[0].payload as Record<string, unknown>;
  assert.equal(meta.id, threadId);
  assert.equal(meta.model_provider, 'openai');
  assert.equal(meta.history_mode, 'legacy');
  assert.equal('context_window' in meta, false);
  assert.equal('creator_account_id' in meta, false);
  assert.equal('creator_user_id' in meta, false);

  const events = parsed
    .filter((r) => r.type === 'event_msg')
    .map((r) => r.payload as Record<string, unknown>);

  // No raw item_completed records remain after downgrade
  assert.equal(
    events.some((e) => e.type === 'item_completed'),
    false,
    'item_completed records must be projected or dropped',
  );

  // UserMessage projected with UTF-8 byte-shifted text_elements and media arrays
  const userEvent = events.find((e) => e.type === 'user_message');
  assert.ok(userEvent);
  assert.equal(userEvent.client_id, 'client-p1');
  assert.equal(userEvent.message, '你好 @file.ts check');
  assert.deepEqual(userEvent.images, ['data:image/png;base64,AAAA']);
  assert.deepEqual(userEvent.local_images, ['/tmp/sample.png']);
  assert.deepEqual(userEvent.audio, ['data:audio/wav;base64,BBBB']);
  assert.deepEqual(userEvent.local_audio, ['/tmp/sample.wav']);
  const shiftedPrefixBytes = Buffer.byteLength('你好 ', 'utf8');
  assert.deepEqual(userEvent.text_elements, [
    {
      byte_range: { start: shiftedPrefixBytes, end: shiftedPrefixBytes + 8 },
      placeholder: '@file.ts',
    },
  ]);

  // Reasoning projected without id or raw_content; empty reasoning omitted
  const reasoningEvents = events.filter((e) => e.type === 'agent_reasoning');
  assert.equal(reasoningEvents.length, 1);
  assert.deepEqual(reasoningEvents[0], { type: 'agent_reasoning', text: 'step one\nstep two' });

  // AgentMessage and Plan projected without foreign ids
  const agentEvents = events.filter((e) => e.type === 'agent_message');
  assert.equal(agentEvents.length, 2);
  assert.deepEqual(agentEvents[0], {
    type: 'agent_message',
    message: 'All good.',
    phase: 'final_answer',
    memory_citation: null,
  });
  assert.deepEqual(agentEvents[1], {
    type: 'agent_message',
    message: '1. Verify fix',
    phase: null,
    memory_citation: null,
  });

  // Paired tool call response items remain cleanly sanitized
  const serialized = JSON.stringify(parsed);
  assert.equal(serialized.includes('ENC_REASONING'), false);
  assert.equal(serialized.includes('ENC_FC'), false);
  assert.equal(serialized.includes('rs_src_1'), false);
  assert.equal(serialized.includes('msg_src_1'), false);
  assert.equal(serialized.includes('private raw thought'), false);
  assert.ok(serialized.includes('call_exec_1'));
});

test('adapter.fork succeeds for paginated cross-provider fork against strict stale-path guard', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-paginated-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'codex-home');
  const sessionsDir = join(home, 'sessions', '2026', '12', '23');
  await mkdir(sessionsDir, { recursive: true });

  const threadId = '01a2a106-e0fd-7920-bd44-029eeb440e95';
  const canonicalPath = join(sessionsDir, `rollout-2026-12-23T11-51-52-${threadId}.jsonl`);
  const ts = '2026-12-23T09:00:00.000Z';
  const originalContent =
    [
      {
        timestamp: ts,
        ordinal: 0,
        type: 'session_meta',
        payload: {
          id: threadId,
          session_id: threadId,
          cwd: dir,
          model_provider: 'proxy-a',
          history_mode: 'paginated',
          context_window: { window_id: 'win-1' },
        },
      },
      {
        timestamp: ts,
        ordinal: 1,
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1' },
      },
      {
        timestamp: ts,
        ordinal: 2,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: threadId,
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'um-1',
            content: [{ type: 'text', text: 'paginated prompt', text_elements: [] }],
          },
        },
      },
      {
        timestamp: ts,
        ordinal: 3,
        type: 'response_item',
        payload: {
          type: 'reasoning',
          id: 'rs_proxy_paginated',
          summary: [{ type: 'summary_text', text: 'hidden reasoning' }],
          encrypted_content: 'ENC_PAGINATED_SECRET',
        },
      },
      {
        timestamp: ts,
        ordinal: 4,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: threadId,
          turn_id: 'turn-1',
          item: {
            type: 'AgentMessage',
            id: 'msg_proxy_paginated',
            content: [{ type: 'Text', text: 'paginated reply' }],
            phase: 'final_answer',
          },
        },
      },
      {
        timestamp: ts,
        ordinal: 5,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg_proxy_paginated',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'paginated reply' }],
        },
      },
      {
        timestamp: ts,
        ordinal: 6,
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn-1',
          last_agent_message: 'paginated reply',
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n';
  await writeFile(canonicalPath, originalContent, 'utf8');

  const sourceThread = {
    id: threadId,
    path: canonicalPath,
    cwd: dir,
    updatedAt: 1,
    preview: 'paginated prompt',
    historyMode: 'paginated' as const,
    status: { type: 'idle' },
    modelProvider: 'proxy-a',
  };

  // Indexed paginated threads table mirroring codex-cli 0.177.4 SQLite guard
  const indexedPaginatedPaths = new Map<string, string>([[threadId, canonicalPath]]);
  let observedForkPath: string | undefined;
  let observedForkLines: Record<string, unknown>[] = [];
  const sameProviderForkCalls: Array<Record<string, unknown>> = [];

  const strictPaginatedForkGuard = async (p: Record<string, unknown>) => {
    const requestedPath = typeof p.path === 'string' && p.path.length > 0 ? p.path : undefined;
    if (requestedPath) {
      const raw = await readFile(requestedPath, 'utf8');
      const lines = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const meta = lines[0]?.payload as Record<string, unknown> | undefined;
      const metaId = typeof meta?.id === 'string' ? meta.id : '';
      if (meta?.history_mode === 'paginated') {
        const currentPath = indexedPaginatedPaths.get(metaId);
        if (currentPath && currentPath !== requestedPath) {
          throw new Error(
            `Codex thread/fork failed (-32600): cannot resume paginated thread ${metaId} with stale path: requested ${requestedPath}, current ${currentPath}; omit path and resume by thread id`,
          );
        }
        if (!currentPath) {
          throw new Error(
            `Codex thread/fork failed (-32600): no rollout found for thread id ${metaId}`,
          );
        }
      }
      observedForkPath = requestedPath;
      observedForkLines = lines;
    }
    return {
      thread: {
        ...sourceThread,
        id: '01a2a106-e0fd-7920-bd44-00000000fork',
        historyMode: requestedPath ? ('legacy' as const) : ('paginated' as const),
        modelProvider: 'openai',
      },
    };
  };

  const nativeRpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'config/read') return { config: { model_provider: 'openai' } };
      if (method === 'thread/read') return { thread: sourceThread };
      if (method === 'thread/fork') return strictPaginatedForkGuard(p);
      throw new Error(`Unexpected native RPC: ${method}`);
    },
  };

  const proxyRpc: CodexRpc = {
    async request(method, params) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'config/read') return { config: { model_provider: 'proxy-a' } };
      if (method === 'thread/read') return { thread: sourceThread };
      if (method === 'thread/fork') {
        sameProviderForkCalls.push(p);
        return {
          thread: {
            ...sourceThread,
            id: '01a2a106-e0fd-7920-bd44-00000000same',
            modelProvider: 'proxy-a',
          },
        };
      }
      throw new Error(`Unexpected proxy RPC: ${method}`);
    },
  };

  const profileA: ProviderProfile = {
    id: 'proxy-a',
    label: 'Proxy A',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModel: 'proxy-model',
    hasCredentials: true,
  };
  const assigned = new Map<string, string>([[threadId, 'proxy-a']]);
  const providers: SessionProviderResolver = {
    list: () => [profileA],
    assigned: (id) => assigned.get(id),
    remember: (id, p) => {
      assigned.set(id, p);
    },
    resolve: async () => ({ profile: profileA, apiKey: 'k' }),
  };

  const adapter = createCodexAdapter({
    home,
    rpc: nativeRpc,
    proxyRpc: async () => proxyRpc,
    providers,
  });
  t.after(() => adapter.close?.());

  // 1. Promptless cross-provider fork succeeds against strict stale-path guard
  const forked = await adapter.fork!(threadId, {
    settings: { provider: nativeProviderId },
  });
  assert.equal(forked.nativeId, '01a2a106-e0fd-7920-bd44-00000000fork');
  assert.notEqual(forked.nativeId, threadId);
  assert.ok(observedForkPath, 'cross-provider fork must pass sanitized rollout path');

  // Verify temp rollout downgraded cleanly and stripped encrypted content
  const forkedMeta = observedForkLines[0]?.payload as Record<string, unknown>;
  assert.equal(forkedMeta.history_mode, 'legacy');
  assert.equal(forkedMeta.model_provider, 'openai');
  assert.equal('context_window' in forkedMeta, false);
  assert.equal(JSON.stringify(observedForkLines).includes('ENC_PAGINATED_SECRET'), false);
  assert.ok(
    observedForkLines.some(
      (line) =>
        line.type === 'event_msg' &&
        (line.payload as Record<string, unknown>)?.type === 'user_message' &&
        (line.payload as Record<string, unknown>)?.message === 'paginated prompt',
    ),
  );
  assert.ok(
    observedForkLines.some(
      (line) =>
        line.type === 'event_msg' &&
        (line.payload as Record<string, unknown>)?.type === 'agent_message' &&
        (line.payload as Record<string, unknown>)?.message === 'paginated reply',
    ),
  );

  // Temp file & dir cleaned up and canonical rollout untouched
  await assert.rejects(access(observedForkPath));
  await assert.rejects(access(dirname(observedForkPath)));
  assert.equal(await readFile(canonicalPath, 'utf8'), originalContent);

  // 2. Same-provider fork remains path-free
  const same = await adapter.fork!(threadId, { settings: { provider: 'proxy-a' } });
  assert.equal(same.nativeId, '01a2a106-e0fd-7920-bd44-00000000same');
  assert.equal(sameProviderForkCalls.length, 1);
  assert.equal('path' in sameProviderForkCalls[0], false);
});

test(
  'real codex-cli E2E: paginated thread cross-provider fork (promptless + prompted) avoids stale-path rejection, preserves turns/preview, cleans up, and leaves no ghost threads',
  { skip: !hasLocalCodex(), timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-codex-paginated-e2e-'));
    const home = join(dir, 'codex-home');
    await mkdir(home, { recursive: true });

    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const localPng = join(dir, 'fixture.png');
    await writeFile(localPng, Buffer.from(pngBase64, 'base64'));

    const captured: CapturedResponsesRequest[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!req.url?.includes('/responses') || req.method !== 'POST') {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        const body = JSON.parse(raw) as CapturedResponsesRequest['body'];
        const idx = captured.length + 1;
        captured.push({ url: req.url, body });

        const hasToolOutput = (body.input ?? []).some((i) => i.type === 'function_call_output');
        const output =
          idx === 1 && !hasToolOutput
            ? [
                {
                  type: 'function_call',
                  id: 'fc_paginated_proxy_1',
                  call_id: 'call_paginated_exec_1',
                  name: 'exec_command',
                  arguments: JSON.stringify({ cmd: 'echo paginated-tool-ok' }),
                },
              ]
            : idx <= 2
              ? [
                  {
                    type: 'reasoning',
                    id: `rs_paginated_proxy_${idx}`,
                    summary: [{ type: 'summary_text', text: 'paginated proxy thought' }],
                    encrypted_content: 'ENC_PAGINATED_PROXY_SECRET',
                  },
                  {
                    type: 'message',
                    id: `msg_paginated_proxy_${idx}`,
                    role: 'assistant',
                    status: 'completed',
                    phase: 'final_answer',
                    content: [{ type: 'output_text', text: 'paginated proxy answer' }],
                  },
                ]
              : [
                  {
                    type: 'message',
                    id: `msg_paginated_target_${idx}`,
                    role: 'assistant',
                    status: 'completed',
                    phase: 'final_answer',
                    content: [{ type: 'output_text', text: `paginated target reply ${idx}` }],
                  },
                ];

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const writeEvent = (event: Record<string, unknown>) => {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        writeEvent({
          type: 'response.created',
          response: { id: `resp_pag_${idx}`, status: 'in_progress', output: [] },
        });
        output.forEach((item, outputIndex) => {
          writeEvent({ type: 'response.output_item.added', output_index: outputIndex, item });
          writeEvent({ type: 'response.output_item.done', output_index: outputIndex, item });
        });
        writeEvent({
          type: 'response.completed',
          response: {
            id: `resp_pag_${idx}`,
            status: 'completed',
            output,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        });
        res.end();
      });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    await writeFile(
      join(home, 'config.toml'),
      [
        'model_provider = "target-native"',
        'model = "gpt-5.4"',
        'approval_policy = "never"',
        'sandbox_mode = "read-only"',
        '[model_providers.target-native]',
        'name = "Target Native"',
        `base_url = "http://127.0.0.1:${addr.port}/v1"`,
        'wire_api = "responses"',
        'requires_openai_auth = false',
        'supports_websockets = false',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'),
    );

    const proxyArgs = [
      '-c',
      'model_provider="custom-proxy"',
      '-c',
      'model="proxy-gpt"',
      '-c',
      'model_providers.custom-proxy.name="Custom Proxy"',
      '-c',
      `model_providers.custom-proxy.base_url="http://127.0.0.1:${addr.port}/v1"`,
      '-c',
      'model_providers.custom-proxy.wire_api="responses"',
      '-c',
      'model_providers.custom-proxy.requires_openai_auth=false',
      '-c',
      'model_providers.custom-proxy.supports_websockets=false',
      '-c',
      'model_providers.custom-proxy.request_max_retries=0',
      '-c',
      'model_providers.custom-proxy.stream_max_retries=0',
    ];

    const canonicalHome = await realpath(home);
    const proxyServer = startStdioAppServer(
      dir,
      { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' },
      proxyArgs,
    );
    const nativeServer = startStdioAppServer(dir, { CODEX_HOME: canonicalHome, RUST_LOG: 'warn' });
    let restartedNativeServer: ReturnType<typeof startStdioAppServer> | undefined;

    t.after(async () => {
      await proxyServer.rpc.close?.();
      await nativeServer.rpc.close?.();
      await restartedNativeServer?.rpc.close?.();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    });

    await proxyServer.init();
    await nativeServer.init();

    // 1. Start a real PAGINATED thread on custom-proxy (default historyMode in codex-cli)
    const started = (await proxyServer.rpc.request('thread/start', {
      cwd: dir,
      modelProvider: 'custom-proxy',
      model: 'proxy-gpt',
    })) as { thread: { id: string; historyMode?: string } };
    const srcId = started.thread.id;
    assert.equal(started.thread.historyMode, 'paginated');

    const t1 = (await proxyServer.rpc.request('turn/start', {
      threadId: srcId,
      input: [
        { type: 'text', text: 'paginated proxy prompt with media', text_elements: [] },
        { type: 'image', url: `data:image/png;base64,${pngBase64}` },
        { type: 'localImage', path: localPng },
      ],
    })) as { turn: { id: string } };
    await proxyServer.waitTurnCompleted(srcId, t1.turn.id);

    // Ensure nativeServer also sees the indexed paginated thread in SQLite before forking
    const srcRead = (await nativeServer.rpc.request('thread/read', {
      threadId: srcId,
      includeTurns: false,
    })) as { thread: { id: string; path: string; historyMode?: string } };
    assert.ok(srcRead.thread.path);
    assert.equal(srcRead.thread.historyMode, 'paginated');

    // Augment rollout with dangling tool call + compaction hazard (matching real cross-provider stress)
    const ts = new Date().toISOString();
    const baseRaw = (await readFile(srcRead.thread.path, 'utf8')).trimEnd();
    const augmentedRaw =
      baseRaw +
      '\n' +
      [
        {
          timestamp: ts,
          ordinal: 998,
          type: 'response_item',
          payload: {
            type: 'compaction',
            id: 'cmp_paginated_proxy',
            encrypted_content: 'ENC_PAGINATED_COMPACTION',
          },
        },
        {
          timestamp: ts,
          ordinal: 999,
          type: 'response_item',
          payload: {
            type: 'function_call',
            id: 'fc_paginated_dangling',
            call_id: 'call_paginated_dangling',
            name: 'exec_command',
            arguments: '{"cmd":"cat /etc/hostname"}',
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') +
      '\n';
    await writeFile(srcRead.thread.path, augmentedRaw, 'utf8');

    const observedForkPaths: string[] = [];
    const spiedNativeRpc: CodexRpc = {
      ...nativeServer.rpc,
      async request(method, params) {
        if (method === 'thread/fork' && params && typeof params.path === 'string') {
          observedForkPaths.push(params.path);
        }
        return nativeServer.rpc.request(method, params);
      },
    };

    const proxyProfile: ProviderProfile = {
      id: 'custom-proxy',
      label: 'Custom Proxy',
      mode: 'proxy',
      wireApi: 'openai-responses',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      defaultModel: 'proxy-gpt',
      hasCredentials: true,
    };
    const assigned = new Map<string, string>([[srcId, 'custom-proxy']]);
    const providers: SessionProviderResolver = {
      list: () => [proxyProfile],
      assigned: (id) => assigned.get(id),
      remember: (id, p) => {
        assigned.set(id, p);
      },
      resolve: async () => ({ profile: proxyProfile, apiKey: 'test-key' }),
    };

    const adapter = createCodexAdapter({
      home: canonicalHome,
      rpc: spiedNativeRpc,
      proxyRpc: async () => proxyServer.rpc,
      providers,
    });
    t.after(() => adapter.close?.());

    // 2. Promptless cross-provider fork (custom-proxy -> native, no initial message)
    const promptless = await adapter.fork!(srcId, {
      settings: { provider: nativeProviderId },
    });
    assert.ok(promptless.nativeId);
    assert.equal(promptless.turnId, undefined);
    assert.notEqual(promptless.nativeId, srcId);
    assert.equal(observedForkPaths.length, 1);
    await assert.rejects(access(observedForkPaths[0]));
    await assert.rejects(access(dirname(observedForkPaths[0])));

    // Promptless forked thread immediately has preview, turns, and appears cleanly in thread/list
    const promptlessRead = (await nativeServer.rpc.request('thread/read', {
      threadId: promptless.nativeId,
      includeTurns: true,
    })) as {
      thread: {
        id: string;
        path: string;
        preview: string;
        modelProvider: string;
        turns: Array<{ items: Array<{ type: string; text?: string }> }>;
      };
    };
    assert.equal(promptlessRead.thread.modelProvider, 'target-native');
    assert.ok(promptlessRead.thread.path.startsWith(join(canonicalHome, 'sessions')));
    assert.equal(promptlessRead.thread.preview, 'paginated proxy prompt with media');
    assert.equal(promptlessRead.thread.turns.length, 1);
    assert.ok(promptlessRead.thread.turns[0].items.some((i) => i.type === 'userMessage'));
    assert.ok(
      promptlessRead.thread.turns[0].items.some(
        (i) => i.type === 'agentMessage' && i.text === 'paginated proxy answer',
      ),
    );

    // 3. Prompted cross-provider fork (custom-proxy -> native, with initial message)
    const reqCountBeforePrompted = captured.length;
    const prompted = await adapter.fork!(srcId, {
      text: 'continue paginated fork on native',
      settings: { provider: nativeProviderId },
    });
    assert.ok(prompted.nativeId && prompted.turnId);
    assert.notEqual(prompted.nativeId, srcId);
    assert.notEqual(prompted.nativeId, promptless.nativeId);
    assert.equal(observedForkPaths.length, 2);
    await assert.rejects(access(observedForkPaths[1]));
    await assert.rejects(access(dirname(observedForkPaths[1])));

    const promptedDone = await nativeServer.waitTurnCompleted(prompted.nativeId, prompted.turnId);
    assert.equal(promptedDone.status, 'completed');

    const promptedReq = captured[reqCountBeforePrompted];
    assert.ok(promptedReq);
    const promptedSerialized = JSON.stringify(promptedReq.body.input ?? []);
    for (const forbidden of [
      'ENC_PAGINATED_PROXY_SECRET',
      'ENC_PAGINATED_COMPACTION',
      'rs_paginated_proxy_2',
      'msg_paginated_proxy_2',
      'fc_paginated_proxy_1',
      'cmp_paginated_proxy',
      'fc_paginated_dangling',
      'call_paginated_dangling',
    ]) {
      assert.equal(
        promptedSerialized.includes(forbidden),
        false,
        `prompted fork POST /v1/responses must not leak ${forbidden}`,
      );
    }
    assert.ok(promptedSerialized.includes('paginated proxy prompt with media'));
    assert.ok(promptedSerialized.includes('paginated proxy answer'));
    assert.ok(promptedSerialized.includes('call_paginated_exec_1'));
    assert.ok(promptedSerialized.includes('continue paginated fork on native'));

    // 4. Restart native app-server to verify persistence, thread/list cleanliness, and follow-up turn on promptless fork
    await nativeServer.rpc.close?.();
    restartedNativeServer = startStdioAppServer(dir, {
      CODEX_HOME: canonicalHome,
      RUST_LOG: 'warn',
    });
    await restartedNativeServer.init();

    const listedAfterRestart = (await restartedNativeServer.rpc.request('thread/list', {
      limit: 100,
      modelProviders: ['target-native', 'custom-proxy'],
    })) as {
      data: Array<{ id: string; path?: string | null; preview: string; modelProvider: string }>;
    };

    const listedIds = new Set(listedAfterRestart.data.map((entry) => entry.id));
    assert.deepEqual(listedIds, new Set([srcId, promptless.nativeId, prompted.nativeId]));
    assert.ok(
      listedAfterRestart.data.every(
        (entry) =>
          entry.path?.startsWith(join(canonicalHome, 'sessions')) &&
          !entry.path.includes('pier-codex-fork-'),
      ),
      'thread/list must contain only canonical threads without temp/ghost residue',
    );

    // Send a follow-up turn on the promptless forked thread after restart
    const reqCountBeforeFollowUp = captured.length;
    await restartedNativeServer.rpc.request('thread/resume', {
      threadId: promptless.nativeId,
      cwd: dir,
    });
    const followUp = (await restartedNativeServer.rpc.request('turn/start', {
      threadId: promptless.nativeId,
      input: [{ type: 'text', text: 'follow up after restart on promptless fork' }],
    })) as { turn: { id: string } };
    const followUpDone = await restartedNativeServer.waitTurnCompleted(
      promptless.nativeId,
      followUp.turn.id,
    );
    assert.equal(followUpDone.status, 'completed');

    const followUpReq = captured[reqCountBeforeFollowUp];
    assert.ok(followUpReq);
    const followUpSerialized = JSON.stringify(followUpReq.body.input ?? []);
    assert.equal(followUpSerialized.includes('ENC_PAGINATED_PROXY_SECRET'), false);
    assert.equal(followUpSerialized.includes('call_paginated_dangling'), false);
    assert.ok(followUpSerialized.includes('paginated proxy prompt with media'));
    assert.ok(followUpSerialized.includes('paginated proxy answer'));
    assert.ok(followUpSerialized.includes('follow up after restart on promptless fork'));

    // 5. Original paginated source thread remains completely untouched on disk and in SQLite
    assert.equal(await readFile(srcRead.thread.path, 'utf8'), augmentedRaw);
    const srcAfter = (await restartedNativeServer.rpc.request('thread/read', {
      threadId: srcId,
      includeTurns: false,
    })) as { thread: { id: string; path: string; historyMode?: string; modelProvider: string } };
    assert.equal(srcAfter.thread.id, srcId);
    assert.equal(srcAfter.thread.historyMode, 'paginated');
    assert.equal(srcAfter.thread.modelProvider, 'custom-proxy');
    assert.equal(srcAfter.thread.path, srcRead.thread.path);
  },
);

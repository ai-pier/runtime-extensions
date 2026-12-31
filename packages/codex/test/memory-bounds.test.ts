import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderProfile, SessionProviderResolver } from '@ai-pier/core';
import { LegacyHistory } from '../src/legacy.ts';
import type { FullThread } from '../src/protocol.ts';
import { createCodexProxyPool, MAX_TRACKED_THREAD_OWNERS } from '../src/proxy-pool.ts';
import { createThreadIdleReaper } from '../src/thread-idle-reaper.ts';
import type { CodexRpc } from '../src/transport.ts';

const t0 = '2026-12-31T00:00:00.000Z';
const row = (type: string, payload: unknown) => JSON.stringify({ timestamp: t0, type, payload });

function makeThread(id: string, path: string, historyMode: 'legacy' | 'paginated'): FullThread {
  return {
    id,
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    path,
    historyMode,
    status: { type: 'notLoaded' },
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'go' }] }],
      },
    ],
  };
}

test('LegacyHistory enforces maxSize byte budgets, skips oversized entries, and expires caches via TTL', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-legacy-bounds-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));

  const writeLegacyRollout = async (id: string, outputChars: number) => {
    const file = join(home, 'sessions', `rollout-${id}.jsonl`);
    await writeFile(
      file,
      [
        row('session_meta', { id }),
        row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        row('event_msg', { type: 'user_message', message: 'go' }),
        row('response_item', {
          type: 'function_call',
          call_id: `call-${id}`,
          name: 'shell',
          arguments: '{"cmd":"echo hi"}',
        }),
        row('response_item', {
          type: 'function_call_output',
          call_id: `call-${id}`,
          output: 'X'.repeat(outputChars),
        }),
      ].join('\n') + '\n',
    );
    return makeThread(id, file, 'legacy');
  };

  const writePlanRollout = async (id: string, stepChars: number) => {
    const file = join(home, 'sessions', `rollout-plan-${id}.jsonl`);
    await writeFile(
      file,
      [
        row('session_meta', { id }),
        row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        row('event_msg', { type: 'user_message', message: 'go' }),
        row('response_item', {
          type: 'function_call',
          call_id: `plan-${id}`,
          name: 'update_plan',
          arguments: JSON.stringify({
            explanation: 'E'.repeat(stepChars),
            plan: [{ step: 'S'.repeat(stepChars), status: 'in_progress' }],
          }),
        }),
      ].join('\n') + '\n',
    );
    return makeThread(id, file, 'paginated');
  };

  const history = new LegacyHistory(home, {
    maxLegacyBytes: 32 * 1024,
    maxPlanBytes: 24 * 1024,
    ttlMs: 50,
  });

  // 3 legacy rollouts of ~14 KiB each exceed 32 KiB -> LRU evicts oldest while staying under budget.
  const l1 = await writeLegacyRollout('l1', 14_000);
  const l2 = await writeLegacyRollout('l2', 14_000);
  const l3 = await writeLegacyRollout('l3', 14_000);
  const lHuge = await writeLegacyRollout('lhuge', 48_000);

  await history.project(l1);
  await history.project(l2);
  await history.project(l3);
  assert.ok(history.cacheMemoryStats().legacyBytes <= 32 * 1024);
  assert.ok(history.cacheStats().legacy < 3);

  // Oversized single rollout is still projected accurately, but NEVER retained in cache.
  const projectedHuge = await history.project(lHuge);
  assert.ok(projectedHuge.turns[0].items.some((item) => item.id === 'call-lhuge'));
  assert.ok(history.cacheMemoryStats().legacyBytes <= 32 * 1024);

  // Plan cache enforces its own 24 KiB byte ceiling.
  const p1 = await writePlanRollout('p1', 5_000);
  const p2 = await writePlanRollout('p2', 5_000);
  const p3 = await writePlanRollout('p3', 5_000);
  await history.project(p1);
  await history.project(p2);
  await history.project(p3);
  assert.ok(history.cacheMemoryStats().planBytes <= 24 * 1024);
  assert.ok(history.cacheStats().plan < 3);

  // TTL expiry purges stale entries after ttlMs.
  await delay(70);
  assert.equal(history.cacheStats().legacy, 0);
  assert.equal(history.cacheStats().plan, 0);
  assert.equal(history.cacheMemoryStats().legacyBytes, 0);
  assert.equal(history.cacheMemoryStats().planBytes, 0);
  const p4 = await writePlanRollout('p4', 1_000);
  await history.project(p4);
  assert.equal(history.cacheStats().plan, 1);
});

test('proxyPool cleans threadOwners on reaper unsubscribe, thread/closed, notLoaded status, EOF, and respects cap', async () => {
  const observers = new Set<(frame: unknown) => void>();
  const rpc: CodexRpc = {
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async respond() {},
    async request(method) {
      if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
      return {};
    },
    async close() {},
  };
  const emit = (frame: unknown) => {
    for (const listener of [...observers]) listener(frame);
  };

  const profile: ProviderProfile = {
    id: 'proxy-test',
    label: 'Proxy Test',
    mode: 'proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModel: 'gpt-5.4',
    hasCredentials: true,
  };
  const providers: SessionProviderResolver = {
    list: () => [profile],
    assigned: () => 'proxy-test',
    remember: () => {},
    resolve: async () => ({ profile, apiKey: 'test-key' }),
  };

  const pool = createCodexProxyPool({
    home: tmpdir(),
    executable: 'codex',
    experimentalApi: true,
    providers,
    proxyRpc: async () => rpc,
    isRpcIdle: async () => true,
    onConnected: () => {},
    hasListeners: () => false,
    attachObserver: () => () => {},
  });

  const reaper = createThreadIdleReaper({
    idleMs: 20,
    checkBeforeUnsubscribe: async () => 'unsubscribe',
    onUnsubscribed(threadId, ownerRpc) {
      pool.forgetThread(threadId, ownerRpc);
    },
  });

  try {
    const opened = await pool.open('proxy-test');
    assert.ok(opened);

    // 1. Reaper idle unsubscribe removes thread from threadOwners.
    pool.rememberThread('t-reap', opened.entry);
    reaper.track('t-reap', opened.rpc, { active: false });
    assert.equal(pool.trackedThreadCount(), 1);
    await delay(60);
    assert.equal(pool.trackedThreadCount(), 0);

    // 2. Native `thread/closed` frame cleans threadOwners immediately (even if untracked by reaper).
    pool.rememberThread('t-closed', opened.entry);
    reaper.track('t-closed', opened.rpc, { active: true });
    assert.equal(pool.trackedThreadCount(), 1);
    emit({ method: 'thread/closed', params: { threadId: 't-closed' } });
    assert.equal(pool.trackedThreadCount(), 0);
    assert.equal(reaper.trackedCount(), 0);

    // 3. `thread/status/changed` -> `notLoaded` cleans threadOwners immediately.
    pool.rememberThread('t-unloaded', opened.entry);
    assert.equal(pool.trackedThreadCount(), 1);
    emit({
      method: 'thread/status/changed',
      params: { threadId: 't-unloaded', status: { type: 'notLoaded' } },
    });
    assert.equal(pool.trackedThreadCount(), 0);

    // 4. Cap prevents unbounded growth even if thousands of threads are remembered.
    for (let i = 0; i < MAX_TRACKED_THREAD_OWNERS + 25; i++) {
      pool.rememberThread(`t-cap-${i}`, opened.entry);
    }
    assert.equal(pool.trackedThreadCount(), MAX_TRACKED_THREAD_OWNERS);

    // 5. Transport EOF (`null`) drops all threadOwners for that entry.
    emit(null);
    assert.equal(pool.trackedThreadCount(), 0);
  } finally {
    reaper.clear();
    await pool.close();
  }
});

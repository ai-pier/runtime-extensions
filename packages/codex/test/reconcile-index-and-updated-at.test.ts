import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';
import { createCodexAdapter } from '../src/index.ts';
import type { FullThread } from '../src/protocol.ts';
import { RolloutReconcileIndex } from '../src/rollout-reconcile-index.ts';
import { paginatedFixture } from './pagination-fixture.ts';

function rolloutRow(type: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ timestamp: '2026-12-30T01:00:00.000Z', type, payload });
}

function makeRolloutContent(id: string, cwd: string, prompt: string): string {
  return (
    [
      rolloutRow('session_meta', { id, cwd, originator: 'codex_cli_rs', source: 'cli' }),
      rolloutRow('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      rolloutRow('event_msg', { type: 'user_message', message: prompt }),
      rolloutRow('event_msg', { type: 'agent_message', message: `reply:${prompt}` }),
      rolloutRow('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n') + '\n'
  );
}

test('Codex updatedAt stays 100% consistent across indexed, reconcile, read, readObserved, and proseOnly even when indexed omits path, and advances on real writes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-t106-parity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dayDir = join(home, 'sessions', '2026', '12', '30');
  await mkdir(dayDir, { recursive: true });

  const id = '01a2c555-3b6b-7e81-b868-ace0d5466779';
  const file = join(dayDir, `rollout-2026-12-30T01-00-00-${id}.jsonl`);
  const baseSec = 1_767_056_400;
  await writeFile(file, makeRolloutContent(id, '/workspace/demo', 'initial prompt'), 'utf8');
  await utimes(file, baseSec + 0.693, baseSec + 0.693);

  const indexedThread: FullThread = {
    id,
    cwd: '/workspace/demo',
    path: null, // State-DB list omitting path previously caused .000Z vs .693Z ping-pong!
    updatedAt: baseSec,
    preview: 'initial prompt',
    historyMode: 'paginated',
    status: { type: 'idle' },
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'initial prompt' }] },
          { id: 'a1', type: 'agentMessage', text: 'reply:initial prompt' },
        ],
      },
    ],
  };

  const adapter = createCodexAdapter({
    home,
    reconcileMode: 'local',
    rpc: {
      async request(method, params) {
        if (method === 'thread/list') {
          return { data: [indexedThread], nextCursor: null };
        }
        if (method === 'thread/loaded/list') return { data: [] };
        if (method === 'thread/read') {
          return { thread: { ...indexedThread, path: file } };
        }
        return (
          paginatedFixture(method, params, { turns: indexedThread.turns }) ?? {
            thread: { ...indexedThread, path: file },
          }
        );
      },
    },
  });
  t.after(() => adapter.close?.());

  const proseOpts: InternalDetailReadOptions = {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  };

  const expectedIso1 = new Date(baseSec * 1000 + 693).toISOString();
  const indexed1 = (await adapter.list(undefined, 'indexed')).find((s) => s.nativeId === id);
  const reconciled1 = (await adapter.list(undefined, 'reconcile')).find((s) => s.nativeId === id);
  const full1 = await adapter.read(id);
  const observed1 = await adapter.readObserved!(id, { changedTurns: [], rewritten: false });
  const prose1 = await adapter.read(id, proseOpts);

  assert.equal(indexed1?.updatedAt, expectedIso1);
  assert.equal(reconciled1?.updatedAt, expectedIso1);
  assert.equal(full1.session.updatedAt, expectedIso1);
  assert.equal(observed1.detail.session.updatedAt, expectedIso1);
  assert.equal(prose1.session.updatedAt, expectedIso1);

  // Real write within the same second advances updatedAt monotonically across all paths.
  await writeFile(file, makeRolloutContent(id, '/workspace/demo', 'second write'), 'utf8');
  await utimes(file, baseSec + 0.875, baseSec + 0.875);
  const expectedIso2 = new Date(baseSec * 1000 + 875).toISOString();

  const indexed2 = (await adapter.list(undefined, 'indexed')).find((s) => s.nativeId === id);
  const reconciled2 = (await adapter.list(undefined, 'reconcile')).find((s) => s.nativeId === id);
  const full2 = await adapter.read(id);
  assert.equal(indexed2?.updatedAt, expectedIso2);
  assert.equal(reconciled2?.updatedAt, expectedIso2);
  assert.equal(full2.session.updatedAt, expectedIso2);
});

test('RolloutReconcileIndex caches unchanged dirs/files and detects additions, deletions, and same-size/same-mtime replacements', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-t106-index-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dayDir = join(home, 'sessions', '2026', '12', '30');
  await mkdir(dayDir, { recursive: true });

  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const fileA = join(dayDir, `rollout-2026-12-30T01-00-00-${idA}.jsonl`);
  const fileB = join(dayDir, `rollout-2026-12-30T01-00-01-${idB}.jsonl`);

  const contentA1 = makeRolloutContent(idA, '/workspace/a', 'prompt-alpha-1111');
  const contentA2 = makeRolloutContent(idA, '/workspace/a', 'prompt-bravo-2222');
  assert.equal(Buffer.byteLength(contentA1), Buffer.byteLength(contentA2));

  const fixedSec = 1_767_056_500.5;
  await writeFile(fileA, contentA1, 'utf8');
  await utimes(fileA, fixedSec, fixedSec);
  // Age the directory mtime past the 1s coarse-clock guard so cold-dir caching is exercised.
  const oldDirSec = Math.floor(Date.now() / 1000) - 60;
  await utimes(dayDir, oldDirSec, oldDirSec);

  const index = new RolloutReconcileIndex(home);

  // 1. Cold scan parses fileA.
  const scan1 = await index.scanSessions();
  assert.equal(scan1.length, 1);
  assert.equal(scan1[0].id, idA);
  assert.equal(scan1[0].preview, 'prompt-alpha-1111');
  const stats1 = index.getStats();
  assert.equal(stats1.fileMisses, 1);

  // 2. Warm scan hits file cache (and cold dir cache) with zero re-reads.
  const scan2 = await index.scanSessions();
  assert.equal(scan2.length, 1);
  const stats2 = index.getStats();
  assert.ok(stats2.dirHits >= stats1.dirHits);
  assert.equal(stats2.fileHits, stats1.fileHits + 1);
  assert.equal(stats2.fileMisses, stats1.fileMisses);

  // 3. Same-size, same-mtime atomic replacement (new inode + new ctimeNs) must invalidate cache.
  const tmpFile = join(home, 'tmp-replace.jsonl');
  await writeFile(tmpFile, contentA2, 'utf8');
  await utimes(tmpFile, fixedSec, fixedSec);
  await rename(tmpFile, fileA);

  const scan3 = await index.scanSessions();
  assert.equal(scan3.length, 1);
  assert.equal(scan3[0].preview, 'prompt-bravo-2222');

  // 4. Adding a new rollout file is discovered immediately.
  await writeFile(fileB, makeRolloutContent(idB, '/workspace/b', 'new-disk-thread'), 'utf8');
  const scan4 = await index.scanSessions();
  assert.deepEqual(scan4.map((entry) => entry.id).sort(), [idA, idB]);

  // 5. Deleting a rollout file removes it immediately.
  await rm(fileB);
  const scan5 = await index.scanSessions();
  assert.deepEqual(
    scan5.map((entry) => entry.id),
    [idA],
  );
});

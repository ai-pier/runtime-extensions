import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CLAUDE_WAIT_PENDING_MAP_MAX,
  CLAUDE_WAIT_TERMINATED_RUNS_MAX,
} from '../src/wait-fields.ts';
import { createClaudeWaitReader, type ClaudeWaitFile } from '../src/wait-reader.ts';
import { createClaudeWaitScanner } from '../src/wait-tracker.ts';
import { observeClaude } from '../src/watch.ts';

const at = '2026-12-31T00:00:00.000Z';

async function waitFileFor(path: string): Promise<ClaudeWaitFile> {
  const info = await stat(path, { bigint: true });
  return {
    path,
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    revision: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
  };
}

function countProcessInotifyWatches(): number | undefined {
  if (process.platform !== 'linux') return undefined;
  let total = 0;
  try {
    for (const fd of readdirSync('/proc/self/fd')) {
      try {
        if (readlinkSync(`/proc/self/fd/${fd}`) !== 'anon_inode:inotify') continue;
        const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
        total += (info.match(/^inotify wd:/gm) ?? []).length;
      } catch {
        // Ignore transient fd entries closing concurrently.
      }
    }
    return total;
  } catch {
    return undefined;
  }
}

test('createClaudeWaitReader enforces maxBytes budget eviction and TTL expiry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-wait-bounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeTranscript = async (name: string, openTasks: number) => {
    const file = join(dir, `${name}.jsonl`);
    const lines: string[] = [];
    for (let i = 0; i < openTasks; i++) {
      lines.push(
        JSON.stringify({
          type: 'system',
          subtype: 'task_started',
          timestamp: at,
          task_id: `task-${name}-${i}`,
          task_type: 'local_bash',
          description: `Job ${name}-${i} ${'d'.repeat(80)}`,
        }),
      );
    }
    await writeFile(file, lines.join('\n') + '\n');
    return waitFileFor(file);
  };

  const f1 = await writeTranscript('s1', 8);
  const f2 = await writeTranscript('s2', 8);
  const f3 = await writeTranscript('s3', 8);

  const reader = createClaudeWaitReader({ maxBytes: 10_000, ttlMs: 50 });
  assert.equal((await reader.readWaitItems(f1)).length, 8);
  assert.equal((await reader.readWaitItems(f2)).length, 8);
  assert.equal((await reader.readWaitItems(f3)).length, 8);
  assert.ok(
    reader.getMemoryStats().bytes <= 10_000,
    `expected bytes <= 10000, got ${reader.getMemoryStats().bytes}`,
  );
  assert.ok(reader.getMemoryStats().entries < 3, 'maxBytes must evict older entries');

  // After TTL expires, re-reading f3 must trigger a fresh full read rather than a cache hit.
  const fullBefore = reader.getStats().fullReads;
  await delay(70);
  assert.equal((await reader.readWaitItems(f3)).length, 8);
  assert.equal(reader.getStats().fullReads, fullBefore + 1);
});

test('catalog waits settle when scanners exceed maxBytes and expire', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-catalog-bounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const started = (id: string) =>
    JSON.stringify({
      type: 'system',
      subtype: 'task_started',
      timestamp: at,
      task_id: id,
      task_type: 'local_bash',
      description: 'd'.repeat(80),
    }) + '\n';
  const names = Array.from({ length: 12 }, (_, i) => join(dir, `s${i}.jsonl`));
  for (const name of names) await writeFile(name, started('task'));

  const reader = createClaudeWaitReader({ maxBytes: 40_000, ttlMs: 20 });
  // Terminated runs make the scanners far larger than their results.
  const files = await Promise.all(
    names.map(async (name) => {
      const ended = Array.from({ length: 60 }, (_, i) =>
        JSON.stringify({
          type: 'system',
          subtype: 'task_notification',
          timestamp: at,
          task_id: `ended-${i}`,
          run_id: `run-${i}-${'x'.repeat(40)}`,
          status: 'completed',
        }),
      );
      await appendFile(name, ended.join('\n') + '\n');
      return waitFileFor(name);
    }),
  );
  const list = (deadline: number) =>
    Promise.all(files.map((file) => reader.readCatalogWaitItems(file, deadline)));

  await list(performance.now() + 10_000);
  assert.ok(reader.getMemoryStats().entries < files.length, 'scanners must not all fit');
  assert.ok(reader.getMemoryStats().catalogBytes <= 40_000);
  await delay(40);

  // Evicted and expired scanners neither hide waits nor cause rescans of unchanged transcripts.
  const { fullReads } = reader.getStats();
  for (const { items, deferred } of await list(0)) {
    assert.deepEqual(
      items.map(({ id }) => id),
      ['task'],
    );
    assert.equal(deferred, false);
  }
  assert.equal(reader.getStats().fullReads, fullReads);

  // A vanished transcript drops its result too.
  const [gone] = files;
  await unlink(gone.path);
  await assert.rejects(reader.readWaitItems({ ...gone, revision: 'changed' }), { code: 'ENOENT' });
  assert.deepEqual((await reader.readCatalogWaitItems(gone, 0)).items, []);
});

test('ClaudeWaitScanner bounds terminatedRuns and orphan cronByToolUse / stopTargets maps', () => {
  const scanner = createClaudeWaitScanner();

  // Ingest far more terminated runs than CLAUDE_WAIT_TERMINATED_RUNS_MAX (fixed-width IDs).
  const fixedId = (prefix: string, n: number) => `${prefix}-${String(n).padStart(6, '0')}`;
  for (let i = 0; i < CLAUDE_WAIT_TERMINATED_RUNS_MAX + 500; i++) {
    scanner.ingest({
      type: 'system',
      subtype: 'task_notification',
      timestamp: at,
      task_id: fixedId('task', i),
      run_id: fixedId('run', i),
    });
  }
  const bytesAfterTerminated = scanner.estimateBytes();

  // Ingest another 1,000 terminated runs -> byte footprint must plateau strictly at the cap.
  const base = CLAUDE_WAIT_TERMINATED_RUNS_MAX + 500;
  for (let i = base; i < base + 1_000; i++) {
    scanner.ingest({
      type: 'system',
      subtype: 'task_notification',
      timestamp: at,
      task_id: fixedId('task', i),
      run_id: fixedId('run', i),
    });
  }
  assert.equal(
    scanner.estimateBytes(),
    bytesAfterTerminated,
    `terminatedRuns must stay capped at ${CLAUDE_WAIT_TERMINATED_RUNS_MAX} (${bytesAfterTerminated} -> ${scanner.estimateBytes()})`,
  );

  // Ingest far more orphan CronCreate and TaskStop tool calls than CLAUDE_WAIT_PENDING_MAP_MAX.
  for (let i = 0; i < CLAUDE_WAIT_PENDING_MAP_MAX + 600; i++) {
    scanner.ingest({
      type: 'assistant',
      timestamp: at,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: fixedId('cron', i),
            name: 'CronCreate',
            input: { prompt: `Schedule ${String(i).padStart(6, '0')}` },
          },
          {
            type: 'tool_use',
            id: fixedId('stop', i),
            name: 'TaskStop',
            input: { task_id: fixedId('targ', i) },
          },
        ],
      },
    });
  }
  const bytesAfterMaps = scanner.estimateBytes();
  const mapBase = CLAUDE_WAIT_PENDING_MAP_MAX + 600;
  for (let i = mapBase; i < mapBase + 500; i++) {
    scanner.ingest({
      type: 'assistant',
      timestamp: at,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: fixedId('cron', i),
            name: 'CronCreate',
            input: { prompt: `Schedule ${String(i).padStart(6, '0')}` },
          },
          {
            type: 'tool_use',
            id: fixedId('stop', i),
            name: 'TaskStop',
            input: { task_id: fixedId('targ', i) },
          },
        ],
      },
    });
  }
  assert.equal(
    scanner.estimateBytes(),
    bytesAfterMaps,
    `orphan cronByToolUse/stopTargets maps must stay bounded (${bytesAfterMaps} -> ${scanner.estimateBytes()})`,
  );
});

test(
  'observeClaude bounds internal tracking maps and uses a single directory watch for sessions/',
  { timeout: 15_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'pier-claude-watch-bounds-'));
    const sessionsDir = join(profile, 'sessions');
    const projectDir = join(profile, 'projects', 'proj-1');
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    t.after(() => rm(profile, { recursive: true, force: true }));

    // Seed 80 historical dead PID `.json` files in sessions/.
    for (let pid = 1000; pid < 1080; pid++) {
      await writeFile(
        join(sessionsDir, `${pid}.json`),
        JSON.stringify({ pid, startedAt: 1000, sessionId: `dead-${pid}` }),
      );
    }

    const beforeWatches = countProcessInotifyWatches();
    const bus = new EventEmitter();
    const observer = await observeClaude(
      profile,
      async () => ({ sessions: new Map(), reportsStatus: true }),
      async () => [],
      (change) => bus.emit(change.nativeId, change.scope),
      { maxTrackedTranscripts: 4, maxEmittedTerminals: 5, maxTrackedOwners: 4 },
    );
    t.after(() => observer.close());

    // On Linux, watching sessions/ as a single parent dir uses O(1) inotify watches, never 80+.
    const afterWatches = countProcessInotifyWatches();
    if (beforeWatches !== undefined && afterWatches !== undefined) {
      const delta = afterWatches - beforeWatches;
      assert.ok(
        delta < 20,
        `expected O(1) parent-directory watch for 80 sessions/*.json files, got +${delta} inotify watches`,
      );
    }

    // Creating, modifying, and removing a PID registration in sessions/ still emits hints.
    const liveSessionId = randomUUID();
    const liveFile = join(sessionsDir, '9999.json');
    const onCreate = once(bus, liveSessionId);
    await writeFile(
      liveFile,
      JSON.stringify({ pid: 9999, startedAt: 2000, sessionId: liveSessionId }),
    );
    assert.deepEqual(await onCreate, ['session']);

    const onUnlink = once(bus, liveSessionId);
    await unlink(liveFile);
    assert.deepEqual(await onUnlink, ['session']);

    // Emitted terminal dedupe set respects its LRU cap.
    for (let i = 0; i < 12; i++) {
      observer.terminal(`sess-${i}`, `turn-${i}`, 'completed');
    }
    assert.equal(observer.stats().emitted, 5);
  },
);

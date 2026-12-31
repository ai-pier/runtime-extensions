import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FSWatcher } from 'chokidar';
import type { NativeChange } from '@ai-pier/core';
import { observeAgyFiles, WATCH_KNOWN_FILES_MAX, type AgyWatchFactory } from '../src/watch.ts';

class FakeWatcher extends EventEmitter {
  closeCount = 0;
  closeDelayMs = 0;
  async close(): Promise<void> {
    this.closeCount += 1;
    if (this.closeDelayMs) await new Promise((resolve) => setTimeout(resolve, this.closeDelayMs));
  }
}

interface FactoryHarness {
  watchers: FakeWatcher[];
  factory: AgyWatchFactory;
}

function harness(): FactoryHarness {
  const watchers: FakeWatcher[] = [];
  const factory = ((_profile: string, _options: unknown) => {
    const watcher = new FakeWatcher();
    watchers.push(watcher);
    return watcher;
  }) as unknown as AgyWatchFactory;
  return { watchers, factory };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 250; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function enospc(): NodeJS.ErrnoException {
  return Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
}

test('agy watch captures a pre-ready fatal error, closes the watcher and rebuilds with backoff', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-watch-pre-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const { watchers, factory } = harness();
  const diagnostics: unknown[] = [];
  const diagnosticChannel = channel('ai-pier.agy.watch');
  const onDiagnostic = (message: unknown) => diagnostics.push(message);
  diagnosticChannel.subscribe(onDiagnostic);
  const warnings: Array<Error & { code?: string }> = [];
  const onWarning = (warning: Error) => warnings.push(warning as Error & { code?: string });
  process.on('warning', onWarning);
  t.after(() => {
    diagnosticChannel.unsubscribe(onDiagnostic);
    process.off('warning', onWarning);
  });

  const observePromise = observeAgyFiles(profile, () => {}, {
    retryDelaysMs: [30],
    watchFactory: factory,
  });
  assert.equal(watchers.length, 1);
  watchers[0]!.emit('error', enospc());
  const stop = await observePromise;

  assert.equal(watchers[0]!.closeCount, 1);
  assert.deepEqual(diagnostics, [{ stage: 'error', code: 'ENOSPC', attempt: 1 }]);
  await waitFor(() => warnings.some((warning) => warning.code === 'ENOSPC'), 'warning');

  await waitFor(() => watchers.length >= 2, 'backoff rebuild');
  assert.equal(watchers[0]!.closeCount, 1);
  watchers[1]!.emit('ready');
  await flushMicrotasks();

  stop();
  assert.equal(watchers[1]!.closeCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(watchers.length, 2);
});

test('agy watch rebuilds after a runtime error on a healthy watcher and closes the dead one', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-watch-runtime-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const { watchers, factory } = harness();

  const observePromise = observeAgyFiles(profile, () => {}, {
    retryDelaysMs: [20],
    watchFactory: factory,
  });
  watchers[0]!.emit('ready');
  const stop = await observePromise;
  assert.equal(watchers.length, 1);

  watchers[0]!.emit('error', enospc());
  assert.equal(watchers[0]!.closeCount, 1);
  await waitFor(() => watchers.length >= 2, 'runtime rebuild');

  watchers[1]!.emit('ready');
  await flushMicrotasks();
  stop();
  assert.equal(watchers[1]!.closeCount, 1);
});

test('agy watch advances the backoff schedule and caps at the final delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const profile = '/tmp/pier-agy-watch-backoff';
  const { watchers, factory } = harness();

  const observePromise = observeAgyFiles(profile, () => {}, {
    retryDelaysMs: [10, 20, 40],
    watchFactory: factory,
  });
  watchers[0]!.emit('error', enospc());
  await observePromise;

  const assertCountAt = (ms: number, expected: number) => {
    t.mock.timers.tick(ms);
    assert.equal(watchers.length, expected);
  };
  assertCountAt(9, 1);
  assertCountAt(1, 2);

  watchers[1]!.emit('error', enospc());
  assertCountAt(19, 2);
  assertCountAt(1, 3);

  watchers[2]!.emit('error', enospc());
  assertCountAt(39, 3);
  assertCountAt(1, 4);

  watchers[3]!.emit('error', enospc());
  assertCountAt(39, 4);
  assertCountAt(1, 5);

  // The schedule stays at the 40ms ceiling instead of growing unbounded.
  watchers[4]!.emit('error', enospc());
  assertCountAt(39, 5);
  assertCountAt(1, 6);
});

test('agy watch stop cancels a pending rebuild and closes the current watcher', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-watch-stop-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const { watchers, factory } = harness();

  const pendingPromise = observeAgyFiles(profile, () => {}, {
    retryDelaysMs: [500],
    watchFactory: factory,
  });
  watchers[0]!.emit('error', enospc());
  const stopPending = await pendingPromise;
  stopPending();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(watchers.length, 1);

  const healthy = harness();
  const healthyPromise = observeAgyFiles(profile, () => {}, {
    retryDelaysMs: [10],
    watchFactory: healthy.factory,
  });
  healthy.watchers[0]!.emit('ready');
  const stopHealthy = await healthyPromise;
  stopHealthy();
  assert.equal(healthy.watchers[0]!.closeCount, 1);
});

test('agy watch classifies presence, annotations and conversation changes through the single dir watch', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-watch-events-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await mkdir(join(profile, 'conversations'), { recursive: true });
  const { watchers, factory } = harness();
  const changes: NativeChange[] = [];

  const observePromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
  });
  watchers[0]!.emit('ready');
  const stop = await observePromise;
  const watcher = watchers[0]!;

  const nonEmptyWal = join(profile, 'conversations', 'session-4.db-wal');
  await writeFile(nonEmptyWal, Buffer.from('wal-frame-bytes'));

  watcher.emit('all', 'add', join(profile, 'presence', 'session-1.lock'));
  watcher.emit('all', 'change', join(profile, 'annotations', 'session-2.pbtxt'));
  watcher.emit('all', 'change', join(profile, 'conversations', 'session-3.db'));
  watcher.emit('all', 'add', nonEmptyWal);
  watcher.emit('all', 'add', join(profile, 'presence', 'unrelated.txt'));

  assert.deepEqual(changes, [
    { nativeId: 'session-1', scope: 'session' },
    { nativeId: 'session-2', scope: 'session' },
    { nativeId: 'session-3', scope: 'messages' },
    { nativeId: 'session-4', scope: 'session' },
  ]);
  stop();
});

test('agy watch ignores 0-byte and vanished .db-wal churn while emitting on real non-empty WAL writes', async (t) => {
  assert.ok(WATCH_KNOWN_FILES_MAX >= 16_384);
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-watch-wal-zero-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const convDir = join(profile, 'conversations');
  await mkdir(convDir, { recursive: true });

  const { watchers, factory } = harness();
  const changes: NativeChange[] = [];
  const observePromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
    coalesceMessagesMs: 0,
  });
  watchers[0]!.emit('ready');
  const stop = await observePromise;
  t.after(() => stop());
  const watcher = watchers[0]!;

  // 1. 0-byte .db-wal add -> change (still 0) -> unlink must emit ZERO hints.
  const emptyWal = join(convDir, 'idle-session-1.db-wal');
  await writeFile(emptyWal, Buffer.alloc(0));
  watcher.emit('all', 'add', emptyWal);
  watcher.emit('all', 'change', emptyWal);
  await unlink(emptyWal);
  watcher.emit('all', 'unlink', emptyWal);

  // 2. Transient .db-wal that already vanished before probe must emit ZERO hints.
  watcher.emit('all', 'add', join(convDir, 'vanished-session-2.db-wal'));
  watcher.emit('all', 'unlink', join(convDir, 'vanished-session-2.db-wal'));

  assert.deepEqual(changes, []);

  // 3. 0-byte .db-wal that later receives real WAL frames DOES emit once non-empty.
  const activeWal = join(convDir, 'active-session-3.db-wal');
  await writeFile(activeWal, Buffer.alloc(0));
  watcher.emit('all', 'add', activeWal);
  assert.deepEqual(changes, []);

  await writeFile(activeWal, Buffer.from('real-wal-transaction-frame-1'));
  watcher.emit('all', 'change', activeWal);
  assert.deepEqual(changes, [{ nativeId: 'active-session-3', scope: 'messages' }]);

  // 4. Duplicate notification with unchanged WAL content emits 0 extra hints.
  watcher.emit('all', 'change', activeWal);
  assert.equal(changes.length, 1);

  // 5. Checkpoint truncate back to 0 bytes + subsequent unlink emits 0 noisy hints.
  await truncate(activeWal, 0);
  watcher.emit('all', 'change', activeWal);
  await unlink(activeWal);
  watcher.emit('all', 'unlink', activeWal);
  assert.equal(changes.length, 1);

  // 6. Direct unlink of a previously non-empty WAL DOES emit a session hint.
  const directWal = join(convDir, 'active-session-4.db-wal');
  await writeFile(directWal, Buffer.from('real-wal-frame'));
  watcher.emit('all', 'add', directWal);
  await unlink(directWal);
  watcher.emit('all', 'unlink', directWal);
  assert.deepEqual(changes.slice(1), [
    { nativeId: 'active-session-4', scope: 'session' },
    { nativeId: 'active-session-4', scope: 'session' },
  ]);
});

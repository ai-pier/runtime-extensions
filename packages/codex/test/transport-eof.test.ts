import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCodexAdapter } from '../src/index.ts';

test(
  'stdio EOF retires a live child before an independent request',
  { timeout: 10000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-eof-'));
    const executable = join(home, 'rpc.mjs');
    const log = join(home, 'calls');
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { appendFileSync, closeSync, existsSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
const log = join(home, 'calls');
const first = !existsSync(log);
let ended = false;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  appendFileSync(log, (first ? '1 ' : '2 ') + method + '\\n');
  if (ended) process.exit(1);
  if (method === 'initialized') return;
  const thread = { id: 'parent', cwd: home, status: { type: 'idle' }, preview: '', updatedAt: 1700000000 };
  const result = method === 'initialize' ? { codexHome: home } : { thread };
  writeSync(1, JSON.stringify({ id, result }) + '\\n');
  if (first && method === 'thread/read') {
    closeSync(1);
    ended = true;
  }
});`,
      { mode: 0o700 },
    );
    const adapter = createCodexAdapter({ home, executable, endpoint: 'stdio://' });
    // Synchronize with the real pipe EOF, independently of the adapter's own disconnect signal.
    const eof = new Promise<number | null>((resolve) => {
      const spawned = tracingChannel('child_process.spawn').end;
      const observe = (event: unknown) => {
        if (!event || typeof event !== 'object' || !('process' in event)) return;
        const child = event.process;
        if (!(child instanceof ChildProcess) || child.spawnfile !== executable) return;
        child.once('spawn', () => {
          assert.ok(child.stdout);
          child.stdout.once('end', () => resolve(child.exitCode));
        });
      };
      spawned.subscribe(observe);
      t.after(() => {
        spawned.unsubscribe(observe);
      });
    });
    t.after(async () => {
      await adapter.close?.();
      await rm(home, { recursive: true, force: true });
    });
    assert.equal((await adapter.lookup('parent')).nativeId, 'parent');
    assert.equal(await eof, null);
    await setImmediate();
    assert.equal((await adapter.lookup('parent')).nativeId, 'parent');
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [
      '1 initialize',
      '1 initialized',
      '1 thread/read',
      '2 initialize',
      '2 initialized',
      '2 thread/read',
    ]);
  },
);

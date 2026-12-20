import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('Codex matter dispatch keeps the original receipt, binding and delegation across processes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-dispatch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('./codex-dispatch-case.ts', import.meta.url));
  const requests = [randomUUID(), randomUUID()];
  const run = (phase: string) =>
    promisify(execFile)(process.execPath, [entry, dir, phase, ...requests], {
      env: { HOME: dir, TMPDIR: dir },
      timeout: 30_000,
    });
  const first = await run('create');
  const reopened = await run('reopen');
  assert.ok(first.stdout.trim());
  assert.equal(reopened.stdout, first.stdout);
});

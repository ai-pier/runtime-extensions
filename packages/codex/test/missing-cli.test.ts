import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';

test('Codex list returns [] with a cli_not_installed warning when the binary is absent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-missing-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = createCodexAdapter({
    home: join(dir, '.codex'),
    executable: join(dir, 'absent-codex'),
  });
  const issues: PierError[] = [];
  const sessions = await adapter.list!((error) => issues.push(error));
  assert.deepEqual(sessions, []);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'cli_not_installed');
  assert.equal(issues[0]?.severity, 'warning');
  await adapter.close?.();
});

test('Codex list keeps a crashing executable as a real error, not a missing-CLI warning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-crash-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const crashCli = join(dir, 'crash-codex.mjs');
  await writeFile(
    crashCli,
    `#!/usr/bin/env node
process.stderr.write('boom\\n');
process.exit(2);
`,
    { mode: 0o755 },
  );
  const adapter = createCodexAdapter({ home: join(dir, '.codex'), executable: crashCli });
  await assert.rejects(
    () => adapter.list!(() => {}),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.notEqual(error.code, 'cli_not_installed');
      assert.notEqual(error.severity, 'warning');
      return true;
    },
  );
  await adapter.close?.();
});

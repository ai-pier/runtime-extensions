import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { connectCodex } from '../src/transport.ts';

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
  assert.equal(issues[0]?.status, 503);
  assert.equal(issues[0]?.severity, 'warning');
  assert.match(issues[0]!.message, /npm i -g @openai\/codex/);
  await adapter.close?.();
});

test('Codex direct spawn failure surfaces 503 cli_not_installed with install command', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-missing-spawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      connectCodex(
        { home: join(dir, '.codex'), executable: join(dir, 'absent-codex'), endpoint: 'stdio://' },
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.status, 503);
      assert.equal(error.severity, 'warning');
      assert.match(error.message, /npm i -g @openai\/codex/);
      return true;
    },
  );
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

test('missing unix socket ENOENT is a connection fault, not a missing CLI', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-missing-sock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'absent-app-server.sock');
  await assert.rejects(
    () => connectCodex({ home: dir, executable: 'codex', endpoint: 'unix://' + socket }, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'codex_unavailable');
      assert.notEqual(error.code, 'cli_not_installed');
      assert.notEqual(error.severity, 'warning');
      return true;
    },
  );
});

test('a missing CODEX_HOME ENOENT after initialize is not classified as a missing CLI', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-missing-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missingHome = join(dir, 'does-not-exist-home');
  const fakeCli = join(dir, 'fake-codex.mjs');
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize' && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: process.env.CODEX_HOME } }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );
  await assert.rejects(
    () => connectCodex({ home: missingHome, executable: fakeCli, endpoint: 'stdio://' }, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'codex_unavailable');
      assert.notEqual(error.code, 'cli_not_installed');
      assert.notEqual(error.severity, 'warning');
      return true;
    },
  );
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPermissionReader } from '../src/permissions.ts';

test('permission reader keys cache by executable (mtimeMs, size), skips caching empty lists, and honors refresh: true', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-perm-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'fake-claude.mjs');
  const statePath = join(dir, 'perm-state.txt');
  const countPath = join(dir, 'perm-count.txt');

  const writeCli = async (banner: string) => {
    await writeFile(
      binPath,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const countPath = ${JSON.stringify(countPath)};
const n = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) + 1 : 1;
writeFileSync(countPath, String(n));
const mode = readFileSync(statePath, 'utf8').trim();
if (mode === 'empty-choices') {
  process.stdout.write(${JSON.stringify(banner)} + '\\n  --permission-mode <mode> (choices: "unknownMode")\\n');
} else if (mode === 'v1') {
  process.stdout.write(${JSON.stringify(banner)} + '\\n  --permission-mode <mode> (choices: "plan", "acceptEdits")\\n');
} else {
  process.stdout.write(${JSON.stringify(banner)} + '\\n  --allow-dangerously-skip-permissions\\n  --permission-mode <mode> (choices: "plan", "acceptEdits", "bypassPermissions")\\n');
}
`,
      { mode: 0o755 },
    );
  };

  await writeCli('v1');
  const reader = createPermissionReader(binPath, { PATH: process.env.PATH ?? '' }, 'plan');

  // 1. Empty resolved permission list is never persisted; next read re-probes immediately.
  await writeFile(statePath, 'empty-choices');
  assert.deepEqual(await reader(), []);
  assert.equal(Number(await readFile(countPath, 'utf8')), 1);

  await writeFile(statePath, 'v1');
  const v1Modes = await reader();
  assert.deepEqual(
    v1Modes.map((m) => m.id),
    ['acceptEdits', 'plan'],
  );
  assert.equal(reader.supportsAllowBypass(), false);
  assert.equal(Number(await readFile(countPath, 'utf8')), 2);

  // 2. Same binary (mtimeMs, size) hits cache without respawning --help.
  const cachedModes = await reader();
  assert.deepEqual(
    cachedModes.map((m) => m.id),
    ['acceptEdits', 'plan'],
  );
  assert.equal(Number(await readFile(countPath, 'utf8')), 2);

  // 3. Explicit refresh: true bypasses cache even when binary metadata is unchanged.
  await writeFile(statePath, 'v2');
  const refreshedModes = await reader({ refresh: true });
  assert.deepEqual(
    refreshedModes.map((m) => m.id),
    ['acceptEdits', 'plan', 'bypassPermissions'],
  );
  assert.equal(reader.supportsAllowBypass(), true);
  assert.equal(Number(await readFile(countPath, 'utf8')), 3);

  // 4. In-place binary upgrade (mtimeMs, size change) invalidates cache automatically without refresh.
  await writeFile(statePath, 'v1');
  await writeCli('v2-in-place-binary-upgrade-different-size');
  const future = new Date(Date.now() + 5_000);
  await utimes(binPath, future, future);
  const upgradedModes = await reader();
  assert.deepEqual(
    upgradedModes.map((m) => m.id),
    ['acceptEdits', 'plan'],
  );
  assert.equal(reader.supportsAllowBypass(), false);
  assert.equal(Number(await readFile(countPath, 'utf8')), 4);
});

import { lstat, mkdir, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
const coreIndex = args.indexOf('--core');
if (coreIndex < 0 || !args[coreIndex + 1])
  throw new Error(
    'Usage: node scripts/link-core.mjs --core <isolated-pier-worktree> [--contract <built-core-package>]',
  );
const core = await realpath(resolve(args[coreIndex + 1]));
if (core === root) throw new Error('Core and runtime worktrees must be independent.');
if (
  basename(root) !== 'feat-codex-claude-ownership' ||
  basename(core) !== 'feat-session-ownership' ||
  dirname(core) !== dirname(root) ||
  basename(dirname(root)) !== '.pier-worktrees'
)
  throw new Error('This validation helper only links the two designated isolated worktrees.');
const contractIndex = args.indexOf('--contract');
const contract =
  contractIndex < 0
    ? join(core, 'packages/core')
    : await realpath(resolve(args[contractIndex + 1]));
const contractPath = relative(core, contract);
if (contractPath === '..' || contractPath.startsWith('../'))
  throw new Error('The contract must come from the explicitly supplied core worktree.');

const links = [
  ['apps', join(core, 'apps')],
  ['plugins', join(core, 'plugins')],
  ['packages/core', join(core, 'packages/core')],
  ['packages/sdk', join(core, 'packages/sdk')],
  ['tests/fixtures', join(core, 'tests/fixtures')],
  ['node_modules/@ai-pier/core', contract],
  ['node_modules/playwright', join(core, 'node_modules/playwright')],
  ['node_modules/@ai-pier/codex-runtime', join(root, 'packages/codex-runtime')],
  ...['acp', 'agy', 'claude', 'codex'].map((id) => [
    'node_modules/@ai-pier/adapter-' + id,
    join(root, 'packages', id),
  ]),
];
// Validate all dependencies before creating links. No implicit installation or source fallback.
for (const [, target] of links) await lstat(target);
for (const [name, target] of links) {
  const destination = join(root, name);
  let existing;
  try {
    existing = await lstat(destination);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing) {
    if (!existing.isSymbolicLink())
      throw new Error('Refusing to replace non-symlink path: ' + name);
    const previous = resolve(dirname(destination), await readlink(destination));
    if (previous === target) continue;
    await unlink(destination);
  }
  await mkdir(dirname(destination), { recursive: true });
  await symlink(relative(dirname(destination), target), destination);
}
console.error('Linked isolated core contracts and read-only integration fixtures from', core);

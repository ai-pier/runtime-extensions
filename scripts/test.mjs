import { existsSync, globSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const available = globSync(['tests/*.test.{ts,mjs}', 'packages/*/test/*.test.{ts,mjs}']).sort();
const selected = process.argv.slice(2).filter((argument) => argument !== '--');
const files = selected.length ? selected : available;
for (const file of files)
  if (
    !existsSync(file) ||
    !available.some((candidate) => realpathSync(candidate) === realpathSync(file))
  )
    throw new Error('Unknown test file selector: ' + file);
if (!files.length) throw new Error('No tests selected.');
const args = ['--test', '--test-concurrency=1', ...files.map((file) => resolve(file))];
console.error('node', ...args);
const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

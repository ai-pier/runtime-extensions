import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ['test', 'fixtures'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (/\.(?:ts|js|mjs)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test('open-source runtime production sources contain no private product or gateway literals', async () => {
  const prohibited = ['beswork', 'byted_proxy', 'codev', 'abp', 'fakemodel'];
  for (const file of await sourceFiles(new URL('../packages', import.meta.url).pathname)) {
    const source = await readFile(file, 'utf8');
    for (const token of prohibited)
      assert.ok(!source.toLowerCase().includes(token), `${file} contains a private literal`);
  }
});

test('new native context module stays below its independent production-file budget and has no any', async () => {
  const file = new URL('../packages/codex/src/native-context.ts', import.meta.url);
  const source = await readFile(file, 'utf8');
  assert.ok(source.split('\n').length <= 350);
  assert.ok(!/\bany\b/.test(source));
});

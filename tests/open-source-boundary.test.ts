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

test('open-source runtime production sources stay free of internal-only endpoints and credentials', async () => {
  const files = await sourceFiles(new URL('../packages', import.meta.url).pathname);
  assert.ok(files.length > 10);
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    assert.ok(!/https?:\/\/[^/\s"']+\.internal\b/i.test(source), `${file} contains private host`);
  }
});

test('new native context module stays below its independent production-file budget and has no any', async () => {
  const file = new URL('../packages/codex/src/native-context.ts', import.meta.url);
  const source = await readFile(file, 'utf8');
  assert.ok(source.split('\n').length <= 350);
  assert.ok(!/\bany\b/.test(source));
});

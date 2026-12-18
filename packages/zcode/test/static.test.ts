import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

// Hashes keep prohibited product/vendor names out of the open package itself.
const prohibitedTokens = new Set([
  '357666105af68d79dba73688682c720f82f793e008a449c694e00a5efb06e152',
  '5d32e9c23dcd77d4a800dceb87c6c4404a1e1ef5a43823b4c0936ced4b27d882',
  '19b2103a51e2bd7de52760989ddb1250735eacb1440c47f76a655f8de151ec65',
  '5388bc10736a0eff09be2ab9c8369a9c1cd14ef7916dafe4e177da6903aefdec',
  'f65b4875f5fd126aa79887f5d488d7065805d52fa17c2b63aaf5ba00fd1846fb',
  'e654cb6610e3667fe6c1aa21932985c59ca2817c0a283c3b344414ee78470ca5',
  'e5ef9ccb881eb55fd652d7ddcf8ff6c0cedc3b9fe0830db835e8410899a86c4d',
]);
test('production sources are bounded, strictly typed and free of private product literals', async () => {
  const directory = new URL('../src/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = await readFile(new URL(file, directory), 'utf8');
    assert.ok(text.trimEnd().split('\n').length <= 600, `${file} exceeds production size limit`);
    assert.doesNotMatch(text, /\bany\b/, `${file} contains an unsafe type`);
    for (const token of text.toLowerCase().match(/[a-z][a-z0-9]*|[\u4e00-\u9fff]+/g) ?? []) {
      const hash = createHash('sha256').update(token).digest('hex');
      assert.ok(!prohibitedTokens.has(hash), `${file} contains a prohibited literal`);
    }
    assert.doesNotMatch(text, /immutable\s*=\s*1|PRAGMA\s+(journal_mode|wal_checkpoint)/i);
    assert.doesNotMatch(text, /(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|ALTER\s+TABLE)/i);
  }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runtimeProtocolVersion } from '@ai-pier/core/runtime';
import dshExtension from '../src/extension.ts';
import { resolveDshConfig } from '../src/config.ts';

// SHA-256 hashes keep prohibited private/internal tokens out of open-source tests.
const prohibitedTokens = new Set([
  '357666105af68d79dba73688682c720f82f793e008a449c694e00a5efb06e152',
  '5d32e9c23dcd77d4a800dceb87c6c4404a1e1ef5a43823b4c0936ced4b27d882',
  '19b2103a51e2bd7de52760989ddb1250735eacb1440c47f76a655f8de151ec65',
  '5388bc10736a0eff09be2ab9c8369a9c1cd14ef7916dafe4e177da6903aefdec',
  'f65b4875f5fd126aa79887f5d488d7065805d52fa17c2b63aaf5ba00fd1846fb',
  'e654cb6610e3667fe6c1aa21932985c59ca2817c0a283c3b344414ee78470ca5',
  'e5ef9ccb881eb55fd652d7ddcf8ff6c0cedc3b9fe0830db835e8410899a86c4d',
]);

test('production sources respect line budget, strict typing, read-only SQLite, and open-source boundaries', async () => {
  const directory = new URL('../src/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = await readFile(new URL(file, directory), 'utf8');
    const lines = text.trimEnd().split('\n').length;
    assert.ok(lines <= 600, `${file} has ${lines} lines (limit 600)`);
    assert.doesNotMatch(text, /\bany\b/, `${file} must not use any`);
    assert.doesNotMatch(text, /\bsetInterval\b/, `${file} must not use setInterval`);
    assert.doesNotMatch(text, /catch\s*\{\s*\}/, `${file} must not have empty catch blocks`);
    assert.doesNotMatch(
      text,
      /(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|ALTER\s+TABLE|CREATE\s+TABLE)/i,
      `${file} must remain strictly read-only against native storage`,
    );
    for (const token of text.toLowerCase().match(/[a-z][a-z0-9]*|[\u4e00-\u9fff]+/g) ?? []) {
      const hash = createHash('sha256').update(token).digest('hex');
      assert.ok(!prohibitedTokens.has(hash), `${file} contains a prohibited token`);
    }
  }
});

test('runtime extension metadata, broker hosting, release workflow, and Zod options validation behave strictly', async () => {
  assert.equal(dshExtension.protocolVersion, runtimeProtocolVersion);
  assert.equal(dshExtension.hosting, 'broker');
  assert.equal(dshExtension.id, 'dsh');
  assert.equal(dshExtension.label, 'DeepSeek Harness');

  const builtBundle = new URL('../../../dist/dsh/index.js', import.meta.url);
  if (existsSync(builtBundle)) {
    const loaded = (await import(pathToFileURL(builtBundle.pathname).href)) as {
      default: { id: string; hosting?: string; protocolVersion: number };
    };
    assert.equal(loaded.default.id, 'dsh');
    assert.equal(loaded.default.hosting, 'broker');
    assert.equal(loaded.default.protocolVersion, runtimeProtocolVersion);
  }

  const releaseWorkflow = await readFile(
    new URL('../../../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  assert.match(releaseWorkflow, /'dsh-v\*'/);
  assert.match(releaseWorkflow, /^\s*- dsh$/m);
  assert.match(releaseWorkflow, /dsh-v\*\)/);
  assert.match(releaseWorkflow, /TARGETS="[^"]*,dsh"/);
  assert.match(releaseWorkflow, /packages\/dsh\/test\/\*\.test\.ts/);

  const cfg = resolveDshConfig(
    { executable: '/usr/local/bin/dsh', args: ['--profile', 'acp'], profile: '/tmp/custom-dsh' },
    { HOME: '/tmp/home' },
  );
  assert.equal(cfg.command, '/usr/local/bin/dsh');
  assert.deepEqual(cfg.args, ['--profile', 'acp']);
  assert.equal(cfg.childEnv.DSH_HOME, cfg.dshHome);

  assert.throws(() => resolveDshConfig({ unknownKey: true }, {}), {
    code: 'invalid_runtime_options',
    status: 400,
  });
  assert.throws(() => resolveDshConfig({ executable: '   ' }, {}), {
    code: 'invalid_runtime_options',
    status: 400,
  });
});

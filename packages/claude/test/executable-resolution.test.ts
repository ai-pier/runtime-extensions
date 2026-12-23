import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import {
  CLAUDE_CLI_INSTALL_COMMAND,
  createClaudeAdapter,
  resolveClaudeExecutable,
} from '../src/index.ts';
import {
  resolveSdkBundledClaudeExecutable,
  sdkBinaryPackageCandidates,
} from '../src/executable.ts';

const fakeClaudeScript = String.raw`#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('  --model <model>  Model override');
  console.log('  --effort <level>  Effort override');
  console.log('  --allow-dangerously-skip-permissions  Allow bypass');
  console.log('  --permission-mode <mode>  (choices: "dontAsk", "acceptEdits", "plan", "bypassPermissions")');
  process.exit(0);
}
if (args[0] === 'agents') {
  console.log('[]');
  process.exit(0);
}
const sessionIdIdx = args.indexOf('--session-id');
const sessionId = sessionIdIdx >= 0 ? args[sessionIdIdx + 1] : 'unknown';
const profile = process.env.CLAUDE_CONFIG_DIR;
const projectKey = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
const projectDir = join(profile, 'projects', projectKey);
mkdirSync(projectDir, { recursive: true });
const file = join(projectDir, sessionId + '.jsonl');
if (process.env.RECORD_INVOCATION) {
  writeFileSync(process.env.RECORD_INVOCATION, process.argv[1]);
}
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
  appendFileSync(
    file,
    JSON.stringify({
      type: 'user',
      uuid: frame.uuid ?? 'u1',
      parentUuid: null,
      sessionId,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      message: frame.message,
    }) + '\n',
  );
  appendFileSync(
    file,
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: frame.uuid ?? 'u1',
      sessionId,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
    }) + '\n',
  );
  console.log(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      user_message_uuid: frame.uuid,
    }),
  );
  break;
}
`;

test('explicit non-default executable is strictly honored without falling back to PATH or SDK', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-exec-explicit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pathDir = join(dir, 'bin');
  await mkdir(pathDir, { recursive: true });
  const pathBin = join(pathDir, 'claude');
  const explicitBin = join(dir, 'custom-claude');
  const sdkBin = join(dir, 'sdk-claude');
  await writeFile(pathBin, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(explicitBin, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(sdkBin, '#!/bin/sh\n', { mode: 0o755 });

  let sdkProbed = false;
  const presentExplicit = resolveClaudeExecutable(explicitBin, {
    env: { PATH: pathDir },
    platform: 'linux',
    resolveSdkBinary: () => {
      sdkProbed = true;
      return sdkBin;
    },
  });
  assert.deepEqual(presentExplicit, {
    executable: explicitBin,
    resolvedPath: explicitBin,
    source: 'explicit',
    present: true,
  });
  assert.equal(sdkProbed, false);

  const absentExplicit = join(dir, 'missing-custom-claude');
  const missingResult = resolveClaudeExecutable(absentExplicit, {
    env: { PATH: pathDir },
    platform: 'linux',
    resolveSdkBinary: () => {
      sdkProbed = true;
      return sdkBin;
    },
  });
  assert.deepEqual(missingResult, {
    executable: absentExplicit,
    source: 'explicit',
    present: false,
  });
  assert.equal(sdkProbed, false);
});

test('user-installed claude on PATH strictly takes precedence over bundled SDK binary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-exec-path-first-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pathDir = join(dir, 'bin');
  await mkdir(pathDir, { recursive: true });
  const pathBin = join(pathDir, 'claude');
  const sdkBin = join(dir, 'sdk-claude');
  await writeFile(pathBin, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(sdkBin, '#!/bin/sh\n', { mode: 0o755 });

  let sdkProbed = false;
  for (const input of [undefined, 'claude']) {
    const resolved = resolveClaudeExecutable(input, {
      env: { PATH: pathDir },
      platform: 'linux',
      resolveSdkBinary: () => {
        sdkProbed = true;
        return sdkBin;
      },
    });
    assert.deepEqual(resolved, {
      executable: pathBin,
      resolvedPath: pathBin,
      source: 'path',
      present: true,
    });
  }
  assert.equal(sdkProbed, false);
});

test('non-executable PATH entry is skipped and falls back to verified SDK binary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-exec-skip-noexec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pathDir = join(dir, 'bin');
  await mkdir(pathDir, { recursive: true });
  await writeFile(join(pathDir, 'claude'), 'not executable\n', { mode: 0o644 });

  const sdkBin = join(dir, 'sdk-claude');
  await writeFile(sdkBin, '#!/bin/sh\n', { mode: 0o755 });

  const resolved = resolveClaudeExecutable(undefined, {
    env: { PATH: pathDir },
    platform: 'linux',
    resolveSdkBinary: () => sdkBin,
  });
  assert.deepEqual(resolved, {
    executable: sdkBin,
    resolvedPath: sdkBin,
    source: 'sdk',
    present: true,
  });
});

test('SDK package candidate mapping covers linux glibc/musl, darwin, and win32 .exe', async (t) => {
  assert.deepEqual(sdkBinaryPackageCandidates('linux', 'x64', false), [
    '@anthropic-ai/claude-agent-sdk-linux-x64',
    '@anthropic-ai/claude-agent-sdk-linux-x64-musl',
  ]);
  assert.deepEqual(sdkBinaryPackageCandidates('linux', 'arm64', true), [
    '@anthropic-ai/claude-agent-sdk-linux-arm64-musl',
    '@anthropic-ai/claude-agent-sdk-linux-arm64',
  ]);
  assert.deepEqual(sdkBinaryPackageCandidates('darwin', 'arm64', false), [
    '@anthropic-ai/claude-agent-sdk-darwin-arm64',
  ]);
  assert.deepEqual(sdkBinaryPackageCandidates('win32', 'x64', false), [
    '@anthropic-ai/claude-agent-sdk-win32-x64',
  ]);

  const dir = await mkdtemp(join(tmpdir(), 'claude-sdk-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const winExe = join(dir, 'claude.exe');
  await writeFile(winExe, 'MZ');

  const resolvedWin = resolveSdkBundledClaudeExecutable({
    platform: 'win32',
    arch: 'x64',
    resolveSpecifier(specifier) {
      if (specifier === '@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe') return winExe;
      throw new Error('not found');
    },
  });
  assert.equal(resolvedWin, winExe);

  // Non-executable POSIX SDK binary must be rejected.
  const badPosix = join(dir, 'claude-noexec');
  await writeFile(badPosix, 'not-exec', { mode: 0o644 });
  const rejected = resolveSdkBundledClaudeExecutable({
    platform: 'linux',
    arch: 'x64',
    preferMusl: false,
    resolveSpecifier(specifier) {
      if (specifier === '@anthropic-ai/claude-agent-sdk-linux-x64/claude') return badPosix;
      throw new Error('not found');
    },
  });
  assert.equal(rejected, undefined);
});

test('empty PATH falls back to the real installed @anthropic-ai/claude-agent-sdk native binary', () => {
  const realSdkBin = resolveSdkBundledClaudeExecutable();
  if (!realSdkBin) {
    // Only assert real SDK fallback when the current host has its optional binary installed.
    return;
  }
  const resolved = resolveClaudeExecutable(undefined, { env: { PATH: '' } });
  assert.equal(resolved.source, 'sdk');
  assert.equal(resolved.present, true);
  assert.equal(resolved.executable, realSdkBin);
  assert.equal(resolved.resolvedPath, realSdkBin);
});

test('0-CLI adapter falls back to SDK binary across list/doctor, permissionModes, and create', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-zero-cli-sdk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, '.claude');
  const workspace = join(dir, 'workspace');
  await mkdir(workspace, { recursive: true });

  const sdkBin = join(dir, 'bundled-claude.mjs');
  await writeFile(sdkBin, fakeClaudeScript, { mode: 0o755 });

  // Provide only node on PATH so the fake Node-based CLI script can run, while `claude` is absent.
  const nodeBinDir = join(process.execPath, '..');
  const adapter = createClaudeAdapter({
    profile,
    env: { PATH: nodeBinDir },
    resolveSdkBinary: () => sdkBin,
  });
  t.after(() => adapter.close?.());

  const issues: PierError[] = [];
  const sessions = await adapter.list!((error) => issues.push(error));
  assert.deepEqual(sessions, []);
  assert.equal(
    issues.some((issue) => issue.code === 'cli_not_installed'),
    false,
  );

  const modes = await adapter.permissionModes!();
  assert.ok(modes.some((mode) => mode.id === 'bypassPermissions'));

  const receipt = await adapter.create!(
    workspace,
    'say OK',
    [],
    { permissionMode: 'bypassPermissions' },
    { requestId: randomUUID() },
  );
  assert.ok(receipt.nativeId);
  assert.ok(receipt.turnId);
});

test('missing PATH and missing SDK binary return 503 cli_not_installed with install hint everywhere', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-both-missing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, '.claude');
  const workspace = join(dir, 'workspace');
  await mkdir(workspace, { recursive: true });

  const resolved = resolveClaudeExecutable(undefined, {
    env: { PATH: '' },
    resolveSdkBinary: () => undefined,
  });
  assert.deepEqual(resolved, {
    executable: 'claude',
    source: 'missing',
    present: false,
  });

  const adapter = createClaudeAdapter({
    profile,
    env: { PATH: '' },
    resolveSdkBinary: () => undefined,
  });
  t.after(() => adapter.close?.());

  const issues: PierError[] = [];
  await adapter.list!((error) => issues.push(error));
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'cli_not_installed');
  assert.equal(issues[0]?.status, 503);
  assert.equal(issues[0]?.severity, 'warning');
  assert.ok(issues[0]?.message.includes(CLAUDE_CLI_INSTALL_COMMAND));

  // permissionModes must propagate 503 cli_not_installed directly instead of 502 permissions_unavailable.
  await assert.rejects(
    () => adapter.permissionModes!(),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.status, 503);
      assert.ok(error.message.includes(CLAUDE_CLI_INSTALL_COMMAND));
      return true;
    },
  );

  // create with an explicit permissionMode must also fail with 503 cli_not_installed, not 502.
  await assert.rejects(
    () =>
      adapter.create!(
        workspace,
        'hello',
        [],
        { permissionMode: 'bypassPermissions' },
        { requestId: randomUUID() },
      ),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.status, 503);
      assert.ok(error.message.includes(CLAUDE_CLI_INSTALL_COMMAND));
      return true;
    },
  );

  // create without permissionMode fails at spawn with the same 503 cli_not_installed message.
  await assert.rejects(
    () => adapter.create!(workspace, 'hello', [], undefined, { requestId: randomUUID() }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.status, 503);
      assert.ok(error.message.includes(CLAUDE_CLI_INSTALL_COMMAND));
      return true;
    },
  );

  // createModels also surfaces 503 cli_not_installed when the CLI is missing.
  await assert.rejects(
    () => adapter.createModels!(workspace),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'cli_not_installed');
      assert.equal(error.status, 503);
      assert.ok(error.message.includes(CLAUDE_CLI_INSTALL_COMMAND));
      return true;
    },
  );
});

import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { probePiCli, resolvePiLaunch, validatePiVersion } from '../src/cli.ts';
import { connectPi, type PiRpc } from '../src/rpc.ts';
import { mockPiPackage } from './rpc-fixture.ts';

async function processFixture(
  t: test.TestContext,
  deadlines: { requestTimeoutMs?: number; shutdownTimeoutMs?: number } = {},
) {
  const fixture = await mockPiPackage();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const rpc = await connectPi({
    executable: fixture.executable,
    agentDir: join(fixture.directory, 'agent with spaces'),
    sessionDir: join(fixture.directory, 'sessions with spaces'),
    cwd: fixture.directory,
    ...deadlines,
  });
  t.after(() => rpc.close());
  return { ...fixture, rpc };
}

function nextEvent(rpc: PiRpc, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const dispose = rpc.observe((event) => {
      if (event === null) {
        dispose();
        reject(new Error('Disconnected before event.'));
      } else if (event.type === type) {
        dispose();
        resolve(event);
      }
    });
  });
}

test('CLI probe validates the actual official package, bin target and stable native RPC version', async (t) => {
  const fixture = await mockPiPackage();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const launch = await probePiCli({ executable: fixture.executable });
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [fixture.executable]);
  assert.equal(launch.version, '1.10.0');
  assert.equal(validatePiVersion(' 1.11.2\n'), '1.11.2');
  for (const version of ['0.87.0', '1.9.9', '1.10.0-preview', 'Pi 1.10.0', '01.10.0']) {
    assert.throws(() => validatePiVersion(version), { name: 'PierError' });
  }
  await writeFile(
    join(fixture.packageDir, 'package.json'),
    JSON.stringify({
      name: 'unrelated-package',
      version: '1.10.0',
      bin: { pi: 'dist/bundle/cli.js' },
    }),
  );
  await assert.rejects(probePiCli({ executable: fixture.executable }), {
    code: 'pi_identity_invalid',
  });
});

test('CLI manifest/version disagreement and a missing executable fail closed', async (t) => {
  const fixture = await mockPiPackage('1.10.0', '1.11.0');
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await assert.rejects(probePiCli({ executable: fixture.executable }), {
    code: 'pi_identity_invalid',
  });
  await assert.rejects(resolvePiLaunch({ executable: join(fixture.directory, 'absent') }), {
    code: 'pi_not_installed',
  });
});

test('Windows npm cmd and PowerShell shims with spaces are validated, bypassed and never run as shell code', async (t) => {
  const fixture = await mockPiPackage();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  for (const extension of ['cmd', 'ps1']) {
    const shim = join(fixture.directory, `pi.${extension}`);
    await writeFile(
      shim,
      '@echo off\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\n',
    );
    const launch = await resolvePiLaunch({ executable: shim, platform: 'win32' });
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [fixture.executable]);
    await writeFile(shim, 'echo not-pi\n');
    await assert.rejects(resolvePiLaunch({ executable: shim, platform: 'win32' }), {
      code: 'pi_identity_invalid',
    });
  }
});

test('native RPC preserves argv spaces, correlates concurrent out-of-order commands and returns structured models', async (t) => {
  const { rpc, directory } = await processFixture(t);
  const state = await rpc.request('get_state');
  assert.deepEqual(state.args, [
    '--mode',
    'rpc',
    '--agent-dir',
    join(directory, 'agent with spaces'),
    '--session-dir',
    join(directory, 'sessions with spaces'),
  ]);
  const slow = rpc.request('echo', { payload: 'slow', delay: 30 });
  const fast = rpc.request('echo', { payload: 'fast' });
  const [first, second] = await Promise.all([slow, fast]);
  assert.equal(first.payload, 'slow');
  assert.equal(second.payload, 'fast');
  assert.notEqual(first.id, second.id);
  const models = await rpc.request('get_available_models');
  assert.deepEqual(models.models, [
    { provider: 'demo', id: 'text-model', name: 'Text', input: ['text'] },
  ]);
  await assert.rejects(rpc.request('get_state', { id: 'override' }), {
    code: 'pi_command_invalid',
  });
  await assert.rejects(rpc.request('get_state', { type: 'override' }), {
    code: 'pi_command_invalid',
  });
});

test('strict LF framing preserves Unicode separators and extension responses have no ordinary ACK', async (t) => {
  const { rpc } = await processFixture(t);
  const text = nextEvent(rpc, 'message_update');
  await rpc.request('emit');
  assert.equal((await text).text, 'hello\u2028world\u2029!');
  const dialog = nextEvent(rpc, 'extension_ui_request');
  await rpc.request('dialog');
  assert.equal((await dialog).id, 'dialog-1');
  const answer = nextEvent(rpc, 'dialog_answer');
  await rpc.respond('dialog-1', { value: 'answer' });
  assert.equal((await answer).value, 'answer');
});

test('definite native command failures do not imply disconnection or an unknown response', async (t) => {
  const { rpc } = await processFixture(t);
  await assert.rejects(rpc.request('fail'), {
    code: 'pi_command_failed',
    message: 'native provider refused',
  });
  assert.equal((await rpc.request('echo', { payload: 'still live' })).payload, 'still live');
});

for (const [command, code] of [
  ['malformed', 'pi_protocol_invalid'],
  ['partial', 'pi_protocol_invalid'],
  ['mismatch', 'pi_protocol_invalid'],
  ['exit', 'pi_disconnected'],
  ['never', 'pi_command_timeout'],
] as const) {
  test(`RPC ${command} rejects pending work, notifies owners and prohibits reuse`, async (t) => {
    const { rpc } = await processFixture(t, { requestTimeoutMs: 120, shutdownTimeoutMs: 120 });
    let disconnected = 0;
    rpc.observe((event) => {
      if (event === null) disconnected++;
    });
    await assert.rejects(rpc.request(command), { code });
    assert.equal(disconnected, 1);
    await assert.rejects(rpc.request('get_state'), { code });
    await rpc.close();
    assert.equal(rpc.cleanlyClosed, false);
  });
}

test('clean EOF shutdown is reported only after the exact child exits successfully', async (t) => {
  const { rpc } = await processFixture(t);
  assert.equal(rpc.cleanlyClosed, false);
  await rpc.request('get_state');
  await rpc.close();
  assert.equal(rpc.cleanlyClosed, true);
  await rpc.close();
  assert.equal(rpc.cleanlyClosed, true);
});

test('an unrequested code-zero exit is never retroactively treated as a clean owner release', async (t) => {
  const fixture = await mockPiPackage();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const text = await readFile(fixture.executable, 'utf8');
  assert.ok(text.includes("case 'exit': process.exit(7)"));
  await writeFile(
    fixture.executable,
    text.replace("case 'exit': process.exit(7)", "case 'exit': process.exit(0)"),
  );
  const rpc = await connectPi({
    executable: fixture.executable,
    agentDir: join(fixture.directory, 'agent'),
    sessionDir: join(fixture.directory, 'sessions'),
    cwd: fixture.directory,
  });
  t.after(() => rpc.close());
  await assert.rejects(rpc.request('exit'), { code: 'pi_disconnected' });
  await rpc.close();
  assert.equal(rpc.cleanlyClosed, false);
});

test('close is idempotent, drains an exact owned process, and escalates only that child after EOF', async (t) => {
  const { rpc } = await processFixture(t, { shutdownTimeoutMs: 80 });
  const state = await rpc.request('get_state');
  assert.equal(typeof state.pid, 'number');
  await rpc.request('linger');
  const firstClose = rpc.close();
  assert.equal(rpc.close(), firstClose);
  await firstClose;
  assert.equal(rpc.cleanlyClosed, false);
  assert.throws(() => process.kill(Number(state.pid), 0), { code: 'ESRCH' });
  await assert.rejects(rpc.request('get_state'), { code: 'pi_disconnected' });
});

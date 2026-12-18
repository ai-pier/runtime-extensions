import { strict as assert } from 'node:assert';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import extension from '../src/extension.ts';
import { detectZCodeExecutable, parseZCodeVersion, validateZCodeIdentity } from '../src/cli.ts';
import { resolveZCodeDbPath } from '../src/config.ts';
import { createZCodeAdapter } from '../src/index.ts';
import { sqliteFixture } from './sqlite-fixture.ts';

const doctor = {
  cli: { name: 'zcode', processName: 'zcode-cli', version: '3.14.3' },
  runtime: { sea: false, platform: process.platform, node: process.version },
  packaging: { default: 'node-bundle', sea: 'optional' },
};
const publicEnv = { PATH: process.env.PATH };
async function mockExecutable(root: string): Promise<string> {
  const executable = join(root, 'zcode');
  await copyFile(new URL('./mock-zcode.mjs', import.meta.url), executable);
  await chmod(executable, 0o755);
  return executable;
}
async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Expected adapter native state was not observed');
}

test('pure CLI identity/version boundaries reject another same-named command and unsupported versions', async () => {
  assert.equal(parseZCodeVersion('3.14.3\n'), '3.14.3');
  assert.equal(parseZCodeVersion('4.2.0'), '4.2.0');
  assert.deepEqual(validateZCodeIdentity(doctor, '3.14.3'), {
    version: '3.14.3',
    packaging: 'node-bundle',
  });
  for (const output of ['0.0.1', '3.14.4', '4.2.1', 'zcode 3.14.3', '3.14.3-beta.1', ''])
    assert.throws(() => parseZCodeVersion(output), { code: 'executable_unsupported' });
  assert.throws(
    () =>
      validateZCodeIdentity(
        {
          ...doctor,
          cli: { ...doctor.cli, processName: 'other-cli' },
        },
        '3.14.3',
      ),
    { code: 'executable_unsupported' },
  );
  assert.throws(
    () =>
      validateZCodeIdentity(
        {
          ...doctor,
          cli: { ...doctor.cli, version: '4.2.0' },
        },
        '3.14.3',
      ),
    { code: 'executable_unsupported' },
  );
  const f = await sqliteFixture();
  try {
    const executable = await mockExecutable(f.root);
    const found = await detectZCodeExecutable({ executable, env: publicEnv });
    assert.equal(found.executable, executable);
    assert.equal(found.version, '3.14.3');
    const unrelated = join(f.root, 'unrelated');
    await mkdir(unrelated);
    const sameName = join(unrelated, 'zcode');
    await writeFile(
      sameName,
      [
        '#!/usr/bin/env node',
        'if (process.argv.includes("--version")) console.log("3.14.3");',
        'else console.log(JSON.stringify({cli:{name:"not-zcode"}}));',
        '',
      ].join('\n'),
    );
    await chmod(sameName, 0o755);
    await assert.rejects(detectZCodeExecutable({ executable: sameName, env: publicEnv }), {
      code: 'executable_unsupported',
    });
    await assert.rejects(
      detectZCodeExecutable({ executable: join(f.root, 'not-zcode'), env: publicEnv }),
      { code: 'executable_unsupported' },
    );
  } finally {
    await f.close();
  }
});

test('official database path precedence is explicit and does not recognize unrelated storage aliases', () => {
  const home = resolve('node_modules/.zcode-home');
  const env = {
    ZCODE_SESSION_DB_PATH: join(home, 'session-path.sqlite'),
    ZCODE_SESSION_DB: join(home, 'session-db.sqlite'),
    ZCODE_STORAGE_DIR: join(home, 'environment-root'),
    ZCODE_HOME: join(home, 'unrecognized-root'),
  };
  assert.equal(
    resolveZCodeDbPath(
      { dbPath: join(home, 'explicit.sqlite'), storageDir: join(home, 'option-root') },
      env,
      home,
    ),
    join(home, 'explicit.sqlite'),
  );
  assert.equal(
    resolveZCodeDbPath({ storageDir: join(home, 'option-root') }, env, home),
    join(home, 'option-root', 'cli', 'db', 'db.sqlite'),
  );
  assert.equal(resolveZCodeDbPath({}, env, home), env.ZCODE_SESSION_DB_PATH);
  assert.equal(
    resolveZCodeDbPath({}, { ...env, ZCODE_SESSION_DB_PATH: undefined }, home),
    env.ZCODE_SESSION_DB,
  );
  assert.equal(
    resolveZCodeDbPath({}, { ZCODE_STORAGE_DIR: env.ZCODE_STORAGE_DIR }, home),
    join(env.ZCODE_STORAGE_DIR, 'cli', 'db', 'db.sqlite'),
  );
  assert.equal(
    resolveZCodeDbPath({}, { ZCODE_HOME: env.ZCODE_HOME }, home),
    join(home, '.zcode', 'cli', 'db', 'db.sqlite'),
  );
  assert.equal(
    resolveZCodeDbPath({ dbPath: '~/custom.sqlite' }, {}, home),
    join(home, 'custom.sqlite'),
  );
  assert.throws(() => resolveZCodeDbPath({ dbPath: 'relative.sqlite' }, {}, home), {
    code: 'invalid_runtime_options',
  });
});

test('extension contract and cold native ownership remain pure with executable unavailable and WAL history intact', async () => {
  const f = await sqliteFixture();
  const executable = join(f.root, 'missing', 'zcode');
  const adapter = createZCodeAdapter({ dbPath: f.dbPath, executable, env: publicEnv });
  try {
    f.message('u', 'user', 0);
    f.message('a', 'assistant', 1);
    f.part('user-text', 'u', 0, { type: 'text', text: 'Persisted prompt' });
    f.part('assistant-text', 'a', 0, { type: 'text', text: 'Persisted complete reply' });
    const before = await readFile(f.dbPath);
    assert.equal(extension.protocolVersion, 1);
    assert.equal(extension.id, 'zcode');
    assert.equal(extension.label, 'ZCode');
    const binding = await extension.create({
      env: publicEnv,
      options: { dbPath: f.dbPath, executable },
      sessionMcp: () => {
        throw new Error('ZCode Phase 1 must not initialize unrelated MCP providers');
      },
    });
    assert.equal(binding.source, f.dbPath);
    assert.equal(binding.adapter.agent, 'zcode');
    await binding.adapter.close?.();
    assert.deepEqual(adapter.nativeSessionRef('s'), {
      family: 'zcode',
      storage: f.root,
      nativeId: 's',
    });
    assert.throws(() => adapter.nativeSessionRef('../outside'), { code: 'invalid_native_id' });
    assert.equal((await adapter.lookup('s')).nativeId, 's', 'cold lookup requires no list');
    assert.deepEqual(await adapter.locate!('s'), { nativeId: 's', cwd: '/public/project' });
    const detail = await adapter.read('s');
    assert.deepEqual(
      detail.messages.map((message) => message.text),
      ['Persisted prompt', 'Persisted complete reply'],
    );
    assert.equal(detail.access.mode, 'read-only');
    assert.equal(detail.provider, 'native');
    assert.equal(adapter.sessionProvider!('s'), 'native');
    assert.equal(adapter.supportedWireApis, undefined);
    assert.equal(detail.canFork, false);
    for (const operation of [
      () => adapter.create!(f.root, 'write'),
      () => adapter.send('s', 'write'),
      () => adapter.fork!('s', {}),
      () => adapter.interrupt!('s', 'old-turn'),
      () => adapter.decideApproval!('s', 'approval', 'accept'),
      () => adapter.answerQuestion!('s', { key: 'question', action: 'skip' }, 'question-request'),
    ])
      await assert.rejects(operation(), { code: 'executable_unavailable' });
    assert.deepEqual(await readFile(f.dbPath), before);
    assert.equal((await adapter.read('s')).messages.length, 2);
  } finally {
    await adapter.close?.();
    assert.deepEqual(adapter.nativeSessionRef('s'), {
      family: 'zcode',
      storage: f.root,
      nativeId: 's',
    });
    await f.close();
  }
});

test('adapter uses official app-server for create, cold native send, guarded stop, approval, questions and fork', async () => {
  const f = await sqliteFixture();
  const executable = await mockExecutable(f.root);
  f.writer.prepare('UPDATE session SET directory=? WHERE id=?').run(f.root, 's');
  const adapter = createZCodeAdapter({ dbPath: f.dbPath, executable, env: publicEnv });
  try {
    const created = await adapter.create!(f.root, 'hello', [], undefined, {
      requestId: 'adapter-create',
    });
    assert.ok(created.nativeId.startsWith('session-'));
    assert.ok(created.turnId);
    const sent = await adapter.send('s', 'cold native send', [], undefined, {
      requestId: 'adapter-cold',
    });
    assert.equal(sent.nativeId, 's');
    const fork = await adapter.fork!('s', { requestId: 'adapter-fork' });
    assert.notEqual(fork.nativeId, 's');
    const stopped = adapter.send('s', 'hold', [], undefined, { requestId: 'adapter-held' });
    await until(async () => Boolean((await adapter.read('s')).interruptibleTurnId));
    const turnId = (await adapter.read('s')).interruptibleTurnId!;
    await assert.rejects(adapter.interrupt!('s', 'stale'), { code: 'turn_changed' });
    await adapter.interrupt!('s', turnId);
    assert.equal((await stopped).turnId, turnId);
    for (const decision of ['accept', 'decline'] as const) {
      const sending = adapter.send('s', `interaction:${decision}`, [], undefined, {
        requestId: `adapter-${decision}`,
      });
      await until(async () => (await adapter.inspectApprovals!('s')).length > 0);
      const approval = (await adapter.inspectApprovals!('s'))[0];
      assert.deepEqual(approval.choices, ['accept', 'decline']);
      await adapter.decideApproval!('s', approval.key, decision);
      assert.equal((await sending).turnStatus, decision === 'decline' ? 'failed' : undefined);
    }
    for (const kind of ['question', 'multi-question']) {
      const questionSend = adapter.send('s', `interaction:${kind}`, [], undefined, {
        requestId: `adapter-${kind}`,
      });
      await until(async () => Boolean((await adapter.read('s')).pendingQuestions?.length));
      const question = (await adapter.read('s')).pendingQuestions![0];
      const answers: Record<string, string[]> =
        kind === 'question'
          ? { answer: ['yes'] }
          : {
              'Which library should we use?': ['public-library'],
              'Which features should be enabled?': ['read', 'write'],
            };
      if (kind === 'multi-question') {
        assert.deepEqual(
          question.questions.map((item) => item.id),
          ['Which library should we use?', 'Which features should be enabled?'],
        );
      }
      await adapter.answerQuestion!(
        's',
        { key: question.key, action: 'submit', answers },
        'question-response',
      );
      await questionSend;
    }
    await assert.rejects(
      adapter.send('s', 'no image', [{ mediaType: 'image/png', data: 'aGVsbG8=' }]),
      { code: 'image_input_unavailable' },
    );
    const requests = (await readFile(join(f.root, 'requests.ndjson'), 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            jsonrpc?: string;
            params?: { type?: string; commandId?: string };
          },
      );
    assert.ok(requests.every((request) => request.jsonrpc === undefined));
    assert.ok(requests.some((request) => request.params?.commandId === 'adapter-cold'));
    assert.ok(
      !requests.some(
        (request) => request.method === 'session/send' || request.method === 'session/stop',
      ),
    );
    assert.equal(
      f.writer.prepare('SELECT count(*) AS count FROM message').get()?.count,
      0,
      'adapter must never write prompt, queue or history directly to SQLite',
    );
  } finally {
    await adapter.close?.();
    await f.close();
  }
});

test('invalid runtime options are rejected before any native process or storage initialization', () => {
  for (const options of [{ unknown: 'value' }, { dbPath: 3 }, { dbPath: '' }])
    assert.throws(
      () => createZCodeAdapter(options as unknown as Parameters<typeof createZCodeAdapter>[0]),
      (error: unknown) => error instanceof PierError && error.code === 'invalid_runtime_options',
    );
});

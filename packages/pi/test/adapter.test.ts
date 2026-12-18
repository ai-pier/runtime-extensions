import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import split from 'split2';
import type { NativeChange, NativeStreamUpdate, PendingQuestion, ReplyImage } from '@ai-pier/core';
import { createPiAdapter, type PiAdapter } from '../src/index.ts';
import { piImages } from '../src/images.ts';
import { PiCatalog } from '../src/catalog.ts';
import { mockPi } from './mock-pi.ts';

async function fixture(t: TestContext, config?: Parameters<typeof mockPi>[0]) {
  const mock = await mockPi(config);
  const adapters: PiAdapter[] = [];
  const adapter = () => {
    const value = createPiAdapter({ ...mock.options, authorizeResume: async () => true });
    adapters.push(value);
    return value;
  };
  t.after(async () => {
    try {
      for (const value of adapters) await value.close!();
    } finally {
      await mock.close();
    }
  });
  return { ...mock, adapter };
}

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error('Expected mock Pi state was not observed');
}

function assertUniqueCommands(records: Record<string, unknown>[]) {
  const commands = records.filter(
    (record) =>
      !['launch', 'eof', 'signal', 'mock-phase', 'extension_ui_response'].includes(
        String(record.type),
      ),
  );
  const ids = commands.map((command) => command.id);
  assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(commands.every((command) => command.jsonrpc === undefined));
}

const image: ReplyImage = {
  mediaType: 'image/png',
  data: Buffer.from('mock image data').toString('base64'),
};

test('Pi native model catalog and create/send image protocol use exact spaced argv and real session identity', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  assert.equal(adapter.agent, 'pi');
  assert.equal(adapter.supportedWireApis, undefined);
  assert.equal(adapter.supportsTurnDelivery, undefined);
  assert.deepEqual(await adapter.permissionModes!(), []);
  const models = await adapter.createModels!(mock.cwd);
  assert.equal(models.models[0]?.id, 'example/mock-model');
  assert.equal(models.models[0]?.acceptsImages, true);
  assert.equal((await readdir(mock.sessionDir)).length, 0, 'model discovery must be ephemeral');

  const receipt = await adapter.create!(
    mock.cwd,
    'Hello Pi',
    [image],
    {
      provider: 'native',
      model: 'example/mock-model',
      effort: 'high',
    },
    { requestId: randomUUID() },
  );
  assert.match(receipt.nativeId, /^[a-f0-9-]{36}$/);
  assert.ok(receipt.turnId);
  const detail = await adapter.read(receipt.nativeId);
  assert.equal(detail.provider, 'native');
  assert.equal(detail.access.mode, 'reply');
  assert.equal(detail.session.cwd, mock.cwd);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.ok(
    detail.messages.some((message) => message.role === 'user' && message.text.includes('Hello Pi')),
  );
  assert.ok(
    detail.messages.some(
      (message) => message.role === 'assistant' && message.text === 'Native response',
    ),
  );
  assert.deepEqual(adapter.nativeSessionRef(receipt.nativeId), {
    family: 'pi',
    storage: mock.sessionDir,
    nativeId: receipt.nativeId,
  });
  const next = await adapter.send(receipt.nativeId, 'Second prompt', [image]);
  assert.equal(next.nativeId, receipt.nativeId);
  assert.notEqual(next.turnId, receipt.turnId);
  const records = await mock.commands();
  const prompt = records.find(
    (record) => record.type === 'prompt' && record.message === 'Hello Pi',
  );
  assert.deepEqual(prompt?.images, [
    { type: 'image', mimeType: image.mediaType, data: image.data },
  ]);
  const launch = records.find(
    (record) =>
      record.type === 'launch' &&
      Array.isArray(record.args) &&
      !record.args.includes('--no-session'),
  );
  assert.ok(launch && Array.isArray(launch.args));
  assert.ok(launch.args.includes(mock.sessionDir));
  assert.ok(launch.args.includes(mock.agentDir));
  assert.equal(launch.cwd, mock.cwd);
  assert.ok(
    !launch.args.some(
      (argument) =>
        typeof argument === 'string' && (argument.startsWith('@') || argument === '--approve'),
    ),
  );
  assertUniqueCommands(records);
});

test('agent_end never completes a turn before automatic continuation reaches agent_settled', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const changes: NativeChange[] = [];
  const unsubscribe = await adapter.observe!((hint) => changes.push(hint));
  t.after(unsubscribe);
  let completed = false;
  const pending = adapter.send(first.nativeId, 'continue-after-end').then((receipt) => {
    completed = true;
    return receipt;
  });
  await until(async () =>
    (await mock.commands()).find(
      (command) => command.type === 'prompt' && command.message === 'continue-after-end',
    ),
  );
  await delay(50);
  assert.equal(completed, false);
  assert.equal(
    changes.some((hint) => hint.transition?.type === 'turn.completed'),
    false,
  );
  const live = await adapter.read(first.nativeId);
  assert.equal(live.session.activity?.state, 'running');
  assert.equal(
    live.turns?.at(-1)?.status,
    'running',
    'persisted low-level assistant completion is not session settlement',
  );
  const observed = await adapter.readObserved!(first.nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(observed.detail.turns?.at(-1)?.status, 'running');
  assert.ok(observed.history?.turns.some((turn) => turn.id === observed.detail.turns?.at(-1)?.id));
  const receipt = await pending;
  assert.ok(receipt.turnId);
  assert.equal(receipt.turnStatus, undefined);
  assert.ok(
    changes.some(
      (hint) =>
        hint.transition?.type === 'turn.completed' && hint.transition.turnId === receipt.turnId,
    ),
  );
  const detail = await adapter.read(first.nativeId);
  assert.equal(
    detail.messages
      .filter((message) => message.role === 'assistant' && !message.presentation)
      .at(-1)?.text,
    'Final after continuation',
  );
});

test('native provider errors and aborted settlement produce accurate terminal activity and receipts', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const failed = await adapter.send(first.nativeId, 'provider-error');
  assert.equal(failed.turnStatus, 'failed');
  assert.equal((await adapter.read(first.nativeId)).session.activity?.state, 'failed');
  const aborted = await adapter.send(first.nativeId, 'aborted');
  assert.equal(aborted.turnStatus, undefined);
  assert.equal((await adapter.read(first.nativeId)).session.activity?.state, 'interrupted');
});

test('interrupt guards the exact owned native turn and drains settled before returning', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const pending = adapter.send(first.nativeId, 'wait');
  const turnId = await until(async () => (await adapter.read(first.nativeId)).interruptibleTurnId);
  await assert.rejects(adapter.interrupt!(first.nativeId, `${turnId}-stale`), {
    code: 'turn_not_active',
  });
  assert.equal((await mock.commands()).filter((command) => command.type === 'abort').length, 0);
  await adapter.interrupt!(first.nativeId, turnId);
  const receipt = await pending;
  assert.equal(receipt.turnId, turnId);
  assert.equal((await adapter.read(first.nativeId)).session.activity?.state, 'interrupted');
  await assert.rejects(adapter.interrupt!(first.nativeId, turnId), { code: 'turn_not_active' });
  assert.equal((await mock.commands()).filter((command) => command.type === 'abort').length, 1);
});

test('clone and entry fork confirm new IDs/files and leave the source byte-for-byte unchanged', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const second = await adapter.send(first.nativeId, 'Second prompt');
  assert.ok(second.turnId);
  const encoded = join(mock.sessionDir, '--encoded-directory-do-not-decode--');
  const sourceFile = join(encoded, `${first.nativeId}.jsonl`);
  const before = await readFile(sourceFile);
  const cloned = await adapter.fork!(first.nativeId, {});
  assert.notEqual(cloned.nativeId, first.nativeId);
  assert.equal(cloned.turnId, undefined);
  const cloneDetail = await adapter.read(cloned.nativeId);
  assert.equal(cloneDetail.messages.filter((message) => message.role === 'user').length, 2);
  const forked = await adapter.forkAt(first.nativeId, second.turnId, { text: 'Fork prompt' });
  assert.notEqual(forked.nativeId, first.nativeId);
  assert.notEqual(forked.nativeId, cloned.nativeId);
  const forkDetail = await adapter.read(forked.nativeId);
  assert.ok(forkDetail.messages.some((message) => message.text === 'Fork prompt'));
  assert.ok(!forkDetail.messages.some((message) => message.text === 'Second prompt'));
  assert.deepEqual(await readFile(sourceFile), before);
  const cloneFile = join(encoded, `${cloned.nativeId}.jsonl`);
  const forkFile = join(encoded, `${forked.nativeId}.jsonl`);
  assert.notEqual(cloneFile, sourceFile);
  assert.notEqual(forkFile, sourceFile);
  assert.ok((await readFile(cloneFile, 'utf8')).includes(sourceFile));
  assert.ok((await readFile(forkFile, 'utf8')).includes(sourceFile));
});

test('extension confirm/select/input/editor dialogs are native questions with matching response IDs', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const answered: { method: string; pending: PendingQuestion }[] = [];
  for (const [method, value] of [
    ['confirm', 'yes'],
    ['select', 'Second'],
    ['input', 'custom input'],
    ['editor', 'line one\nline two'],
  ] as const) {
    const pendingSend = adapter.send(first.nativeId, `dialog-${method}`);
    const pending = await until(
      async () => (await adapter.read(first.nativeId)).pendingQuestions?.[0],
    );
    assert.equal((await adapter.read(first.nativeId)).session.activity?.state, 'waiting-input');
    assert.ok(pending.blocking);
    assert.equal(pending.questions.length, 1);
    await assert.rejects(
      adapter.answerQuestion!(
        first.nativeId,
        {
          key: `${pending.key}-stale`,
          action: 'submit',
          answers: { [pending.questions[0]!.id]: [value] },
        },
        randomUUID(),
      ),
      { code: 'question_stale' },
    );
    await adapter.answerQuestion!(
      first.nativeId,
      {
        key: pending.key,
        action: 'submit',
        answers: { [pending.questions[0]!.id]: [value] },
      },
      randomUUID(),
    );
    const receipt = await pendingSend;
    assert.equal(receipt.turnId, pending.turnId);
    assert.equal((await adapter.read(first.nativeId)).pendingQuestions?.length, 0);
    answered.push({ method, pending });
  }
  const records = await mock.commands();
  const responses = records.filter((record) => record.type === 'extension_ui_response');
  assert.equal(responses.length, 4);
  for (const { method, pending } of answered) {
    const response = responses.find((record) => record.id === pending.questions[0]!.id);
    assert.ok(response);
    if (method === 'confirm') assert.equal(response.confirmed, true);
    else assert.equal(typeof response.value, 'string');
  }
  const old = answered[0]!.pending;
  await assert.rejects(
    adapter.answerQuestion!(first.nativeId, { key: old.key, action: 'skip' }, randomUUID()),
    { code: 'question_stale' },
  );
});

test('dialog skip replies cancelled and handled prompts do not wait for a nonexistent run', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const pendingSend = adapter.send(first.nativeId, 'dialog-select');
  const pending = await until(
    async () => (await adapter.read(first.nativeId)).pendingQuestions?.[0],
  );
  await adapter.answerQuestion!(first.nativeId, { key: pending.key, action: 'skip' }, randomUUID());
  await pendingSend;
  assert.ok(
    (await mock.commands()).some(
      (command) => command.type === 'extension_ui_response' && command.cancelled === true,
    ),
  );
  const handled = await adapter.send(first.nativeId, 'handled');
  assert.equal(handled.nativeId, first.nativeId);
  assert.equal(handled.turnId, undefined);
});

test('native extension timeout expires local questions without fabricating approval or replay', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const pendingSend = adapter.send(first.nativeId, 'dialog-timeout');
  const pending = await until(
    async () => (await adapter.read(first.nativeId)).pendingQuestions?.[0],
  );
  await delay(150);
  assert.equal((await adapter.read(first.nativeId)).pendingQuestions?.length, 0);
  await assert.rejects(
    adapter.answerQuestion!(first.nativeId, { key: pending.key, action: 'skip' }, randomUUID()),
    { code: 'question_stale' },
  );
  await pendingSend;
  assert.equal(
    (await mock.commands()).filter((command) => command.type === 'extension_ui_response').length,
    0,
  );
});

test('unexpected queued disposition is rejected without automatic prompt replay', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  await assert.rejects(adapter.send(first.nativeId, 'queued'), { code: 'pi_protocol' });
  assert.equal(
    (await mock.commands()).filter(
      (command) => command.type === 'prompt' && command.message === 'queued',
    ).length,
    1,
  );
});

test('clean owned release supports cold lookup/read/send without list and requires explicit resume authority', async (t) => {
  const mock = await fixture(t);
  const original = mock.adapter();
  const first = await original.create!(mock.cwd, 'First prompt');
  await original.close!();
  const withoutAuthority = createPiAdapter(mock.options);
  t.after(() => withoutAuthority.close!());
  assert.equal((await withoutAuthority.lookup(first.nativeId)).cwd, mock.cwd);
  assert.equal((await withoutAuthority.read(first.nativeId)).access.mode, 'read-only');
  await assert.rejects(withoutAuthority.send(first.nativeId, 'Unsafe resume'), {
    code: 'session_in_use',
  });
  const fresh = mock.adapter();
  assert.deepEqual(fresh.nativeSessionRef(first.nativeId), {
    family: 'pi',
    storage: mock.sessionDir,
    nativeId: first.nativeId,
  });
  assert.equal((await fresh.locate!(first.nativeId)).cwd, mock.cwd);
  assert.ok((await fresh.read(first.nativeId)).messages.length > 0);
  const next = await fresh.send(first.nativeId, 'Cold restart prompt');
  assert.equal(next.nativeId, first.nativeId);
  assert.notEqual(next.turnId, first.turnId);
  const records = await mock.commands();
  assert.ok(records.some((command) => command.type === 'eof'));
  assert.ok(
    records.some(
      (command) =>
        command.type === 'launch' &&
        Array.isArray(command.args) &&
        command.args.includes('--session'),
    ),
  );
});

test('unexpected owned process exit rejects pending work and leaves unclean admission fail-closed', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  await assert.rejects(adapter.send(first.nativeId, 'crash'), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /exit|disconnect|closed/i);
    return true;
  });
  await adapter.close!();
  const fresh = mock.adapter();
  assert.ok((await fresh.read(first.nativeId)).messages.length > 0);
  await assert.rejects(fresh.send(first.nativeId, 'Do not replay unknown work'), {
    code: 'session_in_use',
  });
  const commands = await mock.commands();
  assert.equal(
    commands.filter((command) => command.type === 'prompt' && command.message === 'crash').length,
    1,
  );
  assert.equal(
    commands.filter(
      (command) => command.type === 'prompt' && command.message === 'Do not replay unknown work',
    ).length,
    0,
  );
});

test('external active native process stays read-only and adapter close never kills it', async (t) => {
  const mock = await fixture(t);
  const externalId = randomUUID();
  const externalFile = join(mock.sessionDir, `${externalId}.jsonl`);
  await writeFile(
    externalFile,
    JSON.stringify({
      type: 'session',
      version: 3,
      id: externalId,
      timestamp: new Date().toISOString(),
      cwd: mock.cwd,
    }) + '\n',
  );
  const child = spawn(
    process.execPath,
    [
      mock.executable,
      '--mode',
      'rpc',
      '--agent-dir',
      mock.agentDir,
      '--session-dir',
      mock.sessionDir,
      '--session',
      externalFile,
    ],
    { cwd: mock.cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const records: Record<string, unknown>[] = [];
  const parser = split(/\n/);
  child.stdout.pipe(parser);
  parser.on('data', (line: string) => records.push(JSON.parse(line) as Record<string, unknown>));
  child.stderr.resume();
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  t.after(async () => {
    child.stdin.end();
    await exited;
  });
  child.stdin.write(
    JSON.stringify({ id: 'external-prompt', type: 'prompt', message: 'wait' }) + '\n',
  );
  await until(async () => records.find((record) => record.type === 'agent_start'));
  const adapter = mock.adapter();
  assert.equal((await adapter.read(externalId)).access.mode, 'read-only');
  await assert.rejects(adapter.send(externalId, 'Never attach external stdin'), {
    code: 'session_in_use',
  });
  await assert.rejects(adapter.interrupt!(externalId, 'entry-1'), { code: 'turn_not_active' });
  await adapter.close!();
  assert.equal(child.exitCode, null);
  assert.ok(child.pid);
  assert.doesNotThrow(() => process.kill(child.pid!, 0));
  child.stdin.write(JSON.stringify({ id: 'external-abort', type: 'abort' }) + '\n');
  await until(async () => records.find((record) => record.type === 'agent_settled'));
  child.stdin.end();
  await exited;
});

test('image input budgets and native-only model boundaries reject before unsafe prompt submission', async (t) => {
  assert.throws(() => piImages([{ ...image, data: '@arbitrary-file' }]), {
    code: 'invalid_request',
  });
  assert.throws(() => piImages(Array.from({ length: 5 }, () => image)), {
    code: 'invalid_request',
  });
  assert.throws(() => piImages([{ ...image, data: '' }]), { code: 'invalid_request' });
  assert.throws(() => piImages([{ ...image, data: 'AB==' }]), { code: 'invalid_request' });
  assert.throws(
    () => piImages([{ ...image, data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') }]),
    { code: 'invalid_request' },
  );
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  await assert.rejects(
    adapter.send(first.nativeId, 'Do not submit invalid image', [{ ...image, data: '@file' }]),
    { code: 'invalid_request' },
  );
  await assert.rejects(
    adapter.send(first.nativeId, 'Do not silently switch providers', [], {
      provider: 'unconfigured-provider',
    }),
    { code: 'reply_settings_invalid' },
  );
  assert.equal((await mock.commands()).filter((command) => command.type === 'prompt').length, 1);
});

test('Pi production sources remain modular and strictly typed', async () => {
  const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const files = (await readdir(source)).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length > 5);
  for (const file of files) {
    const text = await readFile(join(source, file), 'utf8');
    assert.ok(text.split('\n').length <= 600, `${file} exceeds 600 lines`);
    assert.ok(!/\bany\b/.test(text), `${file} contains an unsafe any`);
  }
});

test('native mock history stays append-only while concurrent catalog scans read each turn', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const receipt = await adapter.create!(mock.cwd, 'Append baseline');
  const file = join(
    mock.sessionDir,
    '--encoded-directory-do-not-decode--',
    `${receipt.nativeId}.jsonl`,
  );
  const baseline = await readFile(file);
  const identity = await stat(file);
  const catalog = new PiCatalog({
    sessionDir: mock.sessionDir,
    stateDir: join(mock.dir, 'catalog-state'),
  });
  let samples = 0;
  let finished = false;
  let startSending!: () => void;
  const firstScan = new Promise<void>((resolve) => {
    startSending = resolve;
  });

  async function scan() {
    let previousSize = identity.size;
    for (let index = 0; index < 400 && !finished; index++) {
      const sessions = await catalog.list();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.nativeId, receipt.nativeId);
      const current = await stat(file);
      assert.equal(current.dev, identity.dev);
      assert.equal(current.ino, identity.ino);
      assert.ok(current.size >= previousSize, 'an ordinary append cannot shrink the history');
      previousSize = current.size;
      samples++;
      startSending();
    }
  }
  async function send() {
    await firstScan;
    try {
      for (let index = 0; index < 12; index++) {
        await adapter.send(receipt.nativeId, `Append turn ${index}`);
        assert.deepEqual((await readFile(file)).subarray(0, baseline.length), baseline);
      }
    } finally {
      finished = true;
    }
  }
  try {
    await Promise.all([scan(), send()]);
    assert.ok(samples > 1, 'catalog scans must overlap native prompt appends');
    assert.equal(
      (
        await adapter.readObserved!(receipt.nativeId, {
          changedTurns: [],
          rewritten: false,
        })
      ).history?.turns.length,
      13,
    );
  } finally {
    catalog.close();
  }
});

test('prompt ACK precedes delayed native user append; identity binds only after message_end barrier', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const next = await adapter.send(first.nativeId, 'delayed-user');
  assert.ok(next.turnId);
  assert.notEqual(next.turnId, first.turnId);
  const commands = await mock.commands();
  const prompt = commands.find(
    (command) => command.type === 'prompt' && command.message === 'delayed-user',
  );
  assert.ok(prompt);
  const phases = commands.filter(
    (command) => command.type === 'mock-phase' && command.commandId === prompt.id,
  );
  assert.deepEqual(
    phases.map((command) => command.phase),
    ['prompt-ack', 'user-end'],
  );
  assert.equal(
    commands.filter((command) => command.type === 'prompt' && command.message === 'delayed-user')
      .length,
    1,
  );
  const detail = await adapter.read(first.nativeId);
  assert.ok(
    detail.messages.some(
      (message) =>
        message.role === 'user' &&
        message.sourceMessageId === next.turnId &&
        message.text === 'delayed-user',
    ),
  );
});

test('settlement without authoritative assistant stopReason is a protocol failure, never a successful receipt', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  await assert.rejects(adapter.send(first.nativeId, 'missing-stop-reason'), {
    code: 'pi_protocol',
  });
  assert.equal(
    (await mock.commands()).filter(
      (command) => command.type === 'prompt' && command.message === 'missing-stop-reason',
    ).length,
    1,
  );
});

test('RPC dotted native session IDs persist stable public locators across cold resume without list', async (t) => {
  const mock = await fixture(t, { sessionId: 'custom.session' });
  const original = mock.adapter();
  const first = await original.create!(mock.cwd, 'First prompt');
  assert.match(first.nativeId, /^pi-[a-f0-9]{64}$/);
  assert.ok(!first.nativeId.includes('.'));
  const ref = original.nativeSessionRef(first.nativeId);
  assert.ok(ref);
  assert.match(ref.nativeId, /^custom\.session-/);
  assert.equal(ref.storage, mock.sessionDir);
  await original.close!();
  const fresh = mock.adapter();
  assert.deepEqual(fresh.nativeSessionRef(first.nativeId), ref);
  assert.equal((await fresh.lookup(first.nativeId)).nativeId, first.nativeId);
  assert.ok(
    (await fresh.read(first.nativeId)).messages.some((message) => message.text === 'First prompt'),
  );
  const next = await fresh.send(first.nativeId, 'Cold dotted ID prompt');
  assert.equal(next.nativeId, first.nativeId);
  assert.deepEqual(fresh.nativeSessionRef(next.nativeId), ref);
});

test('cancelled clone and invalid empty fork entry do not switch the owned source or remove its writer', async (t) => {
  const mock = await fixture(t, { cancelClone: true });
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  await assert.rejects(adapter.forkAt(first.nativeId, '', {}), { code: 'invalid_request' });
  await assert.rejects(adapter.fork!(first.nativeId, {}), { code: 'pi_fork_cancelled' });
  assert.equal((await adapter.read(first.nativeId)).access.mode, 'reply');
  const next = await adapter.send(first.nativeId, 'Continue original after cancelled clone');
  assert.equal(next.nativeId, first.nativeId);
  const commands = await mock.commands();
  assert.equal(commands.filter((command) => command.type === 'clone').length, 1);
  assert.equal(commands.filter((command) => command.type === 'fork').length, 0);
  assert.equal(
    commands.filter((command) => command.type === 'launch').length,
    1,
    'clone must not launch a second original-session writer',
  );
});

test('racing send admissions reject the second caller before any duplicate prompt reaches the owner', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const pending = adapter.send(first.nativeId, 'wait');
  await assert.rejects(adapter.send(first.nativeId, 'Concurrent prompt'), {
    code: 'session_in_use',
  });
  const turnId = await until(async () => (await adapter.read(first.nativeId)).interruptibleTurnId);
  await adapter.interrupt!(first.nativeId, turnId);
  assert.equal((await pending).turnId, turnId);
  const commands = await mock.commands();
  assert.equal(
    commands.filter((command) => command.type === 'prompt' && command.message === 'wait').length,
    1,
  );
  assert.equal(
    commands.filter(
      (command) => command.type === 'prompt' && command.message === 'Concurrent prompt',
    ).length,
    0,
  );
});

test('message_end replaces provisional deltas and stream complete references the real native assistant entry', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'First prompt');
  const changes: NativeChange[] = [];
  const stream: NativeStreamUpdate[] = [];
  const stop = await adapter.observe!((hint) => changes.push(hint));
  t.after(stop);
  const next = await adapter.send(first.nativeId, 'Stream reconciliation', [], undefined, {
    requestId: randomUUID(),
    onStream: (update) => stream.push(update),
  });
  assert.ok(
    stream.some(
      (update) => update.type === 'delta' && update.text === 'Native\u2028stream\u2029text',
    ),
  );
  assert.equal(
    changes.filter((change) => change.liveText).at(-1)?.liveText?.text,
    'Native response',
  );
  const detail = await adapter.read(first.nativeId);
  const assistant = detail.messages.find(
    (message) => message.role === 'assistant' && message.turnId === next.turnId,
  );
  assert.ok(assistant?.sourceMessageId);
  const complete = stream.find((update) => update.type === 'complete');
  assert.ok(complete && complete.type === 'complete');
  assert.equal(complete.sourceMessageId, assistant.sourceMessageId);
});

test('readObserved provides complete initial/rewrite coverage and exact incremental changed-turn materialization', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const first = await adapter.create!(mock.cwd, 'Turn one');
  for (let index = 2; index <= 6; index++) await adapter.send(first.nativeId, `Turn ${index}`);
  const bounded = await adapter.read(first.nativeId);
  assert.equal(bounded.turns?.length, 4);
  const initial = await adapter.readObserved!(first.nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(initial.history?.turns.length, 6);
  assert.equal(initial.history?.readTurns.length, 6);
  assert.equal(initial.detail.turns?.length, 6);
  const checkpoint = initial.history!.turns;
  const unchanged = await adapter.readObserved!(first.nativeId, {
    checkpoint,
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(unchanged.detail.messages.length, 0);
  assert.equal(unchanged.history?.readTurns.length, 0);
  const changedTurn = checkpoint[0]!.id;
  const changed = await adapter.readObserved!(first.nativeId, {
    checkpoint,
    changedTurns: [changedTurn],
    rewritten: false,
  });
  assert.deepEqual(changed.history?.readTurns, [changedTurn]);
  assert.ok(changed.detail.messages.length > 0);
  assert.ok(changed.detail.messages.every((message) => message.turnId === changedTurn));
  const rewritten = await adapter.readObserved!(first.nativeId, {
    checkpoint,
    changedTurns: [],
    rewritten: true,
  });
  assert.equal(rewritten.history?.readTurns.length, 6);
  assert.equal(rewritten.detail.turns?.length, 6);
});

test('an accepted bounded image remains readable when its encoded native JSONL line exceeds four MiB', async (t) => {
  const mock = await fixture(t);
  const adapter = mock.adapter();
  const large: ReplyImage = {
    mediaType: 'image/png',
    data: Buffer.alloc(3 * 1024 * 1024, 1).toString('base64'),
  };
  const receipt = await adapter.create!(mock.cwd, 'Large bounded image', [large]);
  const detail = await adapter.read(receipt.nativeId);
  const attachment = detail.messages.find((message) => message.presentation?.kind === 'attachment');
  assert.ok(attachment?.presentation?.kind === 'attachment' && attachment.presentation.imageKey);
  const bytes = await adapter.readImage!(receipt.nativeId, attachment.presentation.imageKey);
  assert.equal(bytes.length, 3 * 1024 * 1024);
});

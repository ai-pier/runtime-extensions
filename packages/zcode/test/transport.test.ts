import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { PierError } from '@ai-pier/core';
import { createZCodeCommands } from '../src/conversation.ts';
import { connectZCode } from '../src/transport.ts';
import { createWireAssembler } from '../src/wire.ts';

const executable = new URL('./mock-zcode.mjs', import.meta.url).pathname;
async function fixture(config: Record<string, unknown> = {}) {
  await chmod(executable, 0o755);
  const cwd = await mkdtemp(join(process.cwd(), 'node_modules/.zcode-transport-'));
  await writeFile(join(cwd, 'mock-config.json'), JSON.stringify(config));
  const client = await connectZCode({ executable, env: process.env, cwd, timeoutMs: 2000 });
  const commands = createZCodeCommands(client, { timeoutMs: 3000 });
  return {
    cwd,
    client,
    commands,
    async requests() {
      return (await readFile(join(cwd, 'requests.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              method: string;
              params?: Record<string, unknown>;
              jsonrpc?: string;
            },
        );
    },
    async close() {
      await commands.close();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Expected mock native state was not observed');
}

test('native LF NDJSON capability handshake, sourceCommandId terminal send and CAS fork', async () => {
  const f = await fixture({ fragments: true });
  try {
    const events: string[] = [];
    f.commands.observe((change) => {
      if (change.transition) events.push(change.transition.type);
    });
    const created = await f.commands.create(f.cwd, 'hello', 'create-exact');
    assert.ok(created.nativeId.startsWith('session-'));
    assert.ok(created.turnId);
    const initial = f.commands.current(created.nativeId)!;
    assert.equal(initial.rows.window[0].sourceCommandId, 'create-exact');
    assert.equal(initial.rows.window.at(-1)?.text, 'Native final answer \u2028 intact');
    let completed = false;
    const sending = f.commands.send(created.nativeId, 'follow up', 'send-exact').then((receipt) => {
      completed = true;
      return receipt;
    });
    await until(
      () =>
        f.commands
          .current(created.nativeId)
          ?.rows.window.some(
            (row) =>
              row.kind === 'turnHeader' &&
              row.sourceCommandId === 'send-exact' &&
              row.state === 'running',
          ) === true,
    );
    assert.equal(completed, false, 'accepted ACK must not masquerade as terminal assistant output');
    const sent = await sending;
    assert.equal(sent.nativeId, created.nativeId);
    assert.notEqual(sent.turnId, created.turnId);
    assert.ok(events.includes('turn.started'));
    assert.ok(events.includes('turn.completed'));
    const fork = await f.commands.fork(created.nativeId, 'fork-exact');
    assert.notEqual(fork.nativeId, created.nativeId);
    assert.equal(f.commands.current(fork.nativeId)?.rows.window[0].kind, 'timelineMarker');
    assert.deepEqual(f.commands.current(fork.nativeId)?.rows.window[0].marker, {
      type: 'forkNotice',
      parentSessionId: created.nativeId,
      parentRowId: 0,
    });
    assert.equal(f.commands.current(fork.nativeId)?.rows.window[0].payload, undefined);
    const requests = await f.requests();
    assert.equal(requests[0].method, 'runtime/capabilities');
    assert.ok(requests.every((request) => request.jsonrpc === undefined));
    assert.ok(!requests.some((request) => request.method === 'initialize'));
    const command = requests.find((request) => request.params?.type === 'forkAssistant')?.params;
    assert.equal(command?.baseRevision, f.commands.current(created.nativeId)?.revision);
    assert.equal(command?.baseLogEpoch, f.commands.current(created.nativeId)?.logEpoch);
  } finally {
    await f.close();
  }
});

test('fork confirms the official child marker and rejects wrong parent or invented payload aliases', async () => {
  for (const config of [{ legacyForkPayload: true }, { forkParentMismatch: true }]) {
    const f = await fixture(config);
    try {
      const created = await f.commands.create(f.cwd, 'hello');
      await assert.rejects(f.commands.fork(created.nativeId), { code: 'zcode_protocol' });
    } finally {
      await f.close();
    }
  }
});

test('guarded native interrupt rejects stale turns and confirms exact active execution ended', async () => {
  const f = await fixture();
  try {
    const created = await f.commands.create(f.cwd, 'hello');
    const sending = f.commands.send(created.nativeId, 'hold', 'held-command');
    await until(
      () =>
        f.commands
          .current(created.nativeId)
          ?.rows.window.some(
            (row) => row.sourceCommandId === 'held-command' && row.state === 'running',
          ) === true,
    );
    await assert.rejects(f.commands.interrupt(created.nativeId, created.turnId!), {
      code: 'turn_changed',
    });
    const row = f.commands
      .current(created.nativeId)!
      .rows.window.find((item) => item.sourceCommandId === 'held-command')!;
    await f.commands.interrupt(created.nativeId, row.turnId!);
    const receipt = await sending;
    assert.equal(receipt.turnId, row.turnId);
    const stop = (await f.requests()).find((request) => request.params?.type === 'stop')?.params;
    assert.deepEqual(stop?.payload, { expectedForegroundExecutionId: `execution-${row.turnId}` });
    assert.equal(f.commands.current(created.nativeId)?.control.phase, 'completedInterrupted');
  } finally {
    await f.close();
  }
});

test('correlated terminal does not wait for unrelated work and guide links through exact native userInput', async () => {
  const following = await fixture({ followingWork: true });
  try {
    const receipt = await following.commands.create(following.cwd, 'hello', 'exact-original');
    assert.ok(receipt.turnId);
    const state = following.commands.current(receipt.nativeId)!;
    assert.equal(state.control.activeWorks.length, 1);
    assert.equal(
      state.rows.window.find((row) => row.turnId === receipt.turnId)?.state,
      'completedSuccess',
    );
    assert.equal(state.rows.window.at(-1)?.sourceCommandId, 'different-following-command');
  } finally {
    await following.close();
  }
  const f = await fixture();
  try {
    const created = await f.commands.create(f.cwd, 'hello');
    const held = f.commands.send(created.nativeId, 'hold', 'exact-held');
    await until(
      () =>
        f.commands
          .current(created.nativeId)
          ?.rows.window.some((row) => row.sourceCommandId === 'exact-held') === true,
    );
    const guided = await f.commands.send(created.nativeId, 'guide', 'exact-guide');
    assert.equal(guided.turnId, (await held).turnId);
    const state = f.commands.current(created.nativeId)!;
    assert.ok(
      state.rows.window.some(
        (row) =>
          row.kind === 'userInput' &&
          row.sourceCommandId === 'exact-guide' &&
          row.turnId === guided.turnId,
      ),
    );
    assert.ok(
      !state.rows.window.some(
        (row) => row.kind === 'turnHeader' && row.sourceCommandId === 'exact-guide',
      ),
    );
  } finally {
    await f.close();
  }
});

test('unrelated source command input cannot complete a pending guided command', async () => {
  const f = await fixture({ wrongGuideSource: true });
  try {
    const created = await f.commands.create(f.cwd, 'hello');
    const held = f.commands.send(created.nativeId, 'hold', 'held-native').then(
      () => 'completed',
      (error: unknown) => error,
    );
    await until(
      () =>
        f.commands
          .current(created.nativeId)
          ?.rows.window.some((row) => row.sourceCommandId === 'held-native') === true,
    );
    let complete = false;
    const guided = f.commands.send(created.nativeId, 'guide', 'correct-guide').then(
      () => {
        complete = true;
      },
      (error: unknown) => error,
    );
    await until(
      () =>
        f.commands
          .current(created.nativeId)
          ?.rows.window.some((row) => row.sourceCommandId === 'wrong-command') === true,
    );
    assert.equal(complete, false);
    await f.commands.close();
    assert.ok((await guided) instanceof PierError);
    assert.ok((await held) instanceof PierError);
  } finally {
    await f.close();
  }
});

test('native resolveInteraction preserves accept, decline and structured question answers', async () => {
  const f = await fixture();
  try {
    const created = await f.commands.create(f.cwd, 'hello');
    for (const [name, answer] of [
      ['accept', { action: 'accept' as const }],
      ['decline', { action: 'decline' as const }],
      [
        'question',
        {
          action: 'accept' as const,
          freeText: 'typed answer',
          content: { answer: ['yes'] },
        },
      ],
      [
        'multi-question',
        {
          action: 'accept' as const,
          content: {
            answers: {
              'Which library should we use?': ['public-library'],
              'Which features should be enabled?': ['read', 'write'],
            },
          },
        },
      ],
    ] as const) {
      const sending = f.commands.send(created.nativeId, `interaction:${name}`, `question-${name}`);
      await until(() => Boolean(f.commands.current(created.nativeId)?.pendingInteractions.length));
      const interaction = f.commands.current(created.nativeId)!.pendingInteractions[0];
      await f.commands.resolveInteraction(created.nativeId, interaction.interactionId, answer);
      const receipt = await sending;
      assert.equal(receipt.turnStatus, name === 'decline' ? 'failed' : undefined);
      await assert.rejects(
        f.commands.resolveInteraction(created.nativeId, interaction.interactionId, answer),
        { code: 'approval_stale' },
      );
    }
    const commands = (await f.requests()).filter(
      (request) => request.params?.type === 'resolveInteraction',
    );
    assert.deepEqual((commands.at(-1)?.params?.payload as { answer: unknown }).answer, {
      action: 'accept',
      content: {
        answers: {
          'Which library should we use?': ['public-library'],
          'Which features should be enabled?': ['read', 'write'],
        },
      },
    });
  } finally {
    await f.close();
  }
});

test('command rejection is explicit; abnormal exit rejects pending terminal waits and cleans owned process', async () => {
  const f = await fixture();
  try {
    const created = await f.commands.create(f.cwd, 'hello');
    await assert.rejects(f.commands.send(created.nativeId, 'reject'), {
      code: 'zcode_command_rejected',
    });
    await assert.rejects(f.client.request('unknown-method'), { code: 'zcode_request_failed' });
    await assert.rejects(f.commands.send(created.nativeId, 'crash'), {
      code: 'zcode_disconnected',
    });
    assert.equal(f.client.closed, true);
    await assert.rejects(f.commands.send(created.nativeId, 'never-replayed'), {
      code: 'zcode_disconnected',
    });
    assert.ok(
      !(await f.requests()).some(
        (request) =>
          (request.params?.payload as { text?: string } | undefined)?.text === 'never-replayed',
      ),
    );
  } finally {
    await f.close();
  }
});

test('executable missing and invalid protocol frames fail closed without replacing CLI', async () => {
  await assert.rejects(
    connectZCode({
      executable: join(process.cwd(), 'node_modules/.missing-zcode'),
      env: process.env,
      timeoutMs: 100,
    }),
    { code: 'executable_unavailable' },
  );
  for (const config of [{ malformed: true }, { unknownResponse: true }, { crashHandshake: true }]) {
    const cwd = await mkdtemp(join(process.cwd(), 'node_modules/.zcode-invalid-'));
    try {
      await writeFile(join(cwd, 'mock-config.json'), JSON.stringify(config));
      await assert.rejects(
        connectZCode({ executable, env: process.env, cwd, timeoutMs: 1000 }),
        (error: unknown) =>
          error instanceof PierError &&
          ['zcode_protocol', 'zcode_disconnected'].includes(error.code),
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test('wire-3 fragment reassembly verifies CRC, dimensions, identity and staged budgets', () => {
  const faults: string[] = [];
  const assembler = createWireAssembler((error) => faults.push(error.code));
  const frame = {
    topic: 'conversation/a',
    subscriptionId: 's',
    fromSeq: 0,
    toSeq: 0,
    sentAt: 1,
    payload: {
      kind: 'snapshot',
      snapshot: {
        protocolVersion: 1,
        sessionId: 'a',
        logEpoch: 'e',
        seq: 0,
        revision: 0,
        control: { phase: 'draft', canStop: false, activeWorks: [] },
        pendingInteractions: [],
        rows: { window: [], totalCount: 0, firstRowId: null },
      },
    },
  };
  const bytes = Buffer.from(JSON.stringify(frame));
  const base = {
    wireVersion: 3,
    kind: 'fragment',
    deliveryKind: 'initial',
    logicalFrameId: 'l',
    logicalFrameOrdinal: 1,
    topic: frame.topic,
    subscriptionId: 's',
    fragmentCount: 2,
    logicalBytes: bytes.length,
    checksum: { algorithm: 'crc32', value: crc32(bytes).toString(16).padStart(8, '0') },
  };
  const first = {
    ...base,
    fragmentIndex: 0,
    dataBase64: bytes.subarray(0, 100).toString('base64'),
  };
  const second = { ...base, fragmentIndex: 1, dataBase64: bytes.subarray(100).toString('base64') };
  assert.equal(assembler.accept(second), undefined);
  assert.deepEqual(assembler.accept(first), frame);
  assert.throws(() => assembler.accept({ ...first, fragmentIndex: 2 }), { code: 'zcode_protocol' });
  assert.equal(assembler.accept({ ...first, logicalFrameId: 'duplicate' }), undefined);
  assert.throws(() => assembler.accept({ ...first, logicalFrameId: 'duplicate' }), {
    code: 'zcode_protocol',
  });
  const wrong = createWireAssembler(() => assert.fail('unexpected asynchronous fault'));
  assert.equal(
    wrong.accept({ ...first, checksum: { algorithm: 'crc32', value: '00000000' } }),
    undefined,
  );
  assert.throws(
    () => wrong.accept({ ...second, checksum: { algorithm: 'crc32', value: '00000000' } }),
    { code: 'zcode_protocol' },
  );
  wrong.close();
  assembler.close();
  assert.deepEqual(faults, []);
});

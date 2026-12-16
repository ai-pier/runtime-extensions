import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { codexModel } from '../../../tests/fixtures/model-endpoints.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createCodexAdapter } from '../src/index.ts';
import { connectCodex } from '../src/transport.ts';

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, describe: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + describe);
}

// Only the model is simulated. The real app-server creates, holds, executes, stores and rereads the native thread.
test(
  'native Codex follow-up persists in the original existing thread',
  {
    skip: process.env.PIER_NATIVE_CODEX !== '1',
    timeout: 60_000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-native-'));
    const home = join(dir, 'codex');
    await mkdir(home);
    const endpoint = 'unix://' + join(dir, 'control.sock');
    let receivedFollowup = false;
    let receivedImage = false;
    let askedApproval = false;
    const testQuestions = process.env.PIER_CODEX_QUESTIONS === '1';
    let askedQuestion = false;
    let receivedAnswer = false;
    let resumeQuestion: (() => void) | undefined;
    let fixtureTools: string[] = [];
    let holdModel = false;
    let heldRequest = false;
    let configuredRequest: { model?: string; reasoning?: { effort?: string } } | undefined;
    let createdRequest: { model?: string; reasoning?: { effort?: string } } | undefined;
    let releaseInitialResponse!: () => void;
    const initialResponse = new Promise<void>((resolve) => {
      releaseInitialResponse = resolve;
    });
    let pendingInitialResponse = true;
    const respond = codexModel((input) => {
      if (input.includes('configured historical follow-up')) configuredRequest = JSON.parse(input);
      if (input.includes('new session with screenshot')) createdRequest = JSON.parse(input);
      receivedFollowup ||= input.includes('follow-up from pier');
      receivedImage ||= JSON.parse(input).input?.some(
        (item: { content?: unknown }) =>
          Array.isArray(item.content) && item.content.some((block) => block.type === 'input_image'),
      );
      if (testQuestions && input.includes('native-question-fixture')) {
        if (!askedQuestion) {
          askedQuestion = true;
          fixtureTools = JSON.parse(input).tools.map((tool: { name?: string }) => tool.name ?? '');
          return {
            id: 'fc_question',
            call_id: 'call_question',
            name: 'request_user_input_async',
            arguments: JSON.stringify({
              questions: [{ title: 'Where?', options: ['Home', 'Away'] }],
            }),
          };
        }
        receivedAnswer ||=
          input.includes('send_user_message_question_reply') && input.includes('At a park');
      }
      if (input.includes('native-approval-fixture') && !askedApproval) {
        fixtureTools = JSON.parse(input).tools.map((tool: { name?: string }) => tool.name ?? '');
        askedApproval = true;
        return {
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'printf native-approved',
            sandbox_permissions: 'require_escalated',
            justification: 'Print an isolated smoke-test marker once.',
          }),
        };
      }
      return receivedFollowup ? 'fixture follow-up reply' : 'fixture original reply';
    });
    const model = createServer((req, res) => {
      if (askedQuestion && !resumeQuestion && req.url?.includes('/responses')) {
        req.pause();
        resumeQuestion = () => {
          respond(req, res);
          req.resume();
        };
        return;
      }
      if (holdModel && req.url?.includes('/responses')) {
        heldRequest = true;
        req.resume();
        return; // Codex owns this in-progress turn until interrupted.
      }
      if (pendingInitialResponse && req.url?.includes('/responses')) {
        req.pause();
        void initialResponse.then(() => {
          respond(req, res);
          req.resume();
        });
        return;
      }
      return respond(req, res);
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const address = model.address();
    assert.ok(address && typeof address === 'object');
    // Codex only registers request_user_input_async for models advertising this capability.
    const catalog = join(home, 'models.json');
    if (testQuestions) {
      await writeFile(
        catalog,
        JSON.stringify({
          models: [
            {
              slug: 'fixture',
              display_name: 'Fixture',
              base_instructions: 'Test agent.',
              supported_reasoning_levels: [{ effort: 'high', description: 'High' }],
              shell_type: 'shell_command',
              visibility: 'list',
              supported_in_api: true,
              priority: 1,
              support_verbosity: false,
              input_modalities: ['text', 'image'],
              truncation_policy: { mode: 'tokens', limit: 10000 },
              experimental_supported_tools: ['request_user_input_async'],
            },
          ],
        }),
      );
    }
    await writeFile(
      join(home, 'config.toml'),
      [
        'model_provider = "fixture"',
        'model = "fixture"',
        'approval_policy = "on-request"',
        'sandbox_mode = "read-only"',
        ...(testQuestions ? ['model_catalog_json = ' + JSON.stringify(catalog)] : []),
        '[model_providers.fixture]',
        'name = "Fixture"',
        `base_url = "http://127.0.0.1:${address.port}/v1"`,
        'wire_api = "responses"',
        'requires_openai_auth = false',
        'supports_websockets = false',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'),
    );
    const executable = process.env.PIER_CODEX_BIN ?? 'codex';
    const processOwner = spawn(executable, ['app-server', '--listen', endpoint], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, CODEX_HOME: home, RUST_LOG: 'warn' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let diagnostics = '';
    processOwner.stderr.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-3000);
    });
    const exited = once(processOwner, 'exit');
    t.after(async () => {
      if (processOwner.exitCode === null && processOwner.signalCode === null)
        processOwner.kill('SIGKILL');
      await exited;
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    });
    await until(
      async () => {
        if (processOwner.exitCode !== null) throw new Error(diagnostics);
        return stat(join(dir, 'control.sock')).then(
          (s) => s.isSocket(),
          () => false,
        );
      },
      Boolean,
      'app-server socket',
    );
    const options = { home: await realpath(home), executable, endpoint };
    const native = await connectCodex({ ...options, experimentalApi: true }, () => {});
    const adapter = createCodexAdapter(options);
    t.after(async () => {
      await adapter.close?.();
      await native.close?.();
    });
    const photo =
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==';
    const initialModels = await adapter.createModels!(dir);
    const initialModel = initialModels.models.find((entry) =>
      entry.efforts.some((effort) => effort.id === 'high'),
    );
    assert.ok(initialModel);
    const created = await adapter.create!(
      dir,
      'new session with screenshot',
      [{ mediaType: 'image/png', data: photo }],
      { model: initialModel.id, effort: 'high' },
    );
    assert.ok(created.nativeId && created.turnId);
    const initialDetail = await adapter.read(created.nativeId, { recentTurns: 1 });
    assert.ok(
      initialDetail.messages.some(
        (row) => row.role === 'user' && row.text === 'new session with screenshot',
      ),
    );
    assert.ok(!initialDetail.messages.some((row) => row.role === 'assistant'));
    pendingInitialResponse = false;
    releaseInitialResponse();
    await until(
      async () =>
        JSON.stringify(
          await native.request('thread/read', { threadId: created.nativeId, includeTurns: true }),
        ),
      (snapshot) =>
        snapshot.includes('fixture original reply') && snapshot.includes('"type":"idle"'),
      'new session with text and image',
    );
    assert.ok(receivedImage, 'the new Codex session sent the image to the native model');
    assert.equal(createdRequest?.model, initialModel.id);
    assert.equal(createdRequest?.reasoning?.effort, 'high');
    const createdDetail = await createCodexAdapter(options).read(created.nativeId);
    assert.ok(createdDetail.messages.some((row) => row.text === 'new session with screenshot'));
    assert.ok(createdDetail.messages.some((row) => row.presentation?.kind === 'attachment'));
    receivedImage = false;
    const mode = process.env.PIER_CODEX_HISTORY_MODE ?? 'legacy';
    const original = (await native.request('thread/start', { cwd: dir, historyMode: mode })) as {
      thread: { id: string; historyMode: string };
    };
    assert.equal(original.thread.historyMode, mode, 'native persisted history contract');
    const nativeId = original.thread.id;
    const start = (text: string) =>
      native.request('turn/start', { threadId: nativeId, input: [{ type: 'text', text }] });
    const completed = new Set<string>();
    let approvalSeenByOwner = false;
    const executed = new Map<
      string,
      { exitCode?: number; aggregatedOutput?: string; status?: string }
    >();
    native.observe!((frame) => {
      const notice = frame as {
        method?: string;
        params?: {
          threadId?: string;
          turnId?: string;
          turn?: { id?: string; status?: string };
          item?: { type?: string; exitCode?: number; aggregatedOutput?: string; status?: string };
        };
      } | null;
      if (
        notice?.method === 'item/completed' &&
        notice.params?.threadId === nativeId &&
        notice.params.turnId &&
        notice.params.item?.type === 'commandExecution'
      ) {
        executed.set(notice.params.turnId, notice.params.item);
      }
      if (notice?.method === 'item/commandExecution/requestApproval') approvalSeenByOwner = true;
      if (
        notice?.method === 'turn/completed' &&
        notice.params?.threadId === nativeId &&
        notice.params.turn?.id
      ) {
        completed.add(notice.params.turn.id);
      }
    });
    const first = (await start('original message')) as { turn: { id: string } };
    await until(
      async () => completed.has(first.turn.id),
      Boolean,
      'original native turn completed',
    );
    const readNative = async () => {
      return JSON.stringify(
        await native.request('thread/read', { threadId: nativeId, includeTurns: true }),
      );
    };
    await until(
      readNative,
      (s) => s.includes('fixture original reply') && s.includes('"type":"idle"'),
      'native original reply, owner idle',
    );
    // No catalog warm-up before sending through an independently initialized adapter.
    const receipt = await adapter.send(nativeId, 'follow-up from pier');
    assert.equal(receipt.nativeId, nativeId);
    await until(
      async () => completed.has(receipt.turnId!),
      Boolean,
      'follow-up native turn completed',
    );
    await until(readNative, (s) => s.includes('fixture follow-up reply'), 'native follow-up reply');
    assert.ok(receivedFollowup);
    assert.ok((await adapter.list()).some((s) => s.nativeId === nativeId));
    const reopened = createCodexAdapter(options);
    try {
      const { messages, session } = await reopened.read(nativeId);
      assert.equal(session.nativeId, nativeId);
      for (const expected of [
        'original message',
        'fixture original reply',
        'follow-up from pier',
        'fixture follow-up reply',
      ]) {
        assert.ok(
          messages.some((m) => m.text === expected),
          expected,
        );
      }
    } finally {
      await reopened.close?.();
    }
    const autoTurn = await adapter.send(nativeId, 'native auto review fixture', [], {
      permissionMode: 'auto-review',
    });
    await until(async () => completed.has(autoTurn.turnId!), Boolean, 'auto-review turn completed');
    const autoConfig = (await native.request('thread/resume', {
      threadId: nativeId,
      excludeTurns: true,
    })) as { approvalPolicy: string; approvalsReviewer: string; sandbox: { type: string } };
    assert.equal(autoConfig.approvalPolicy, 'on-request');
    assert.equal(autoConfig.approvalsReviewer, 'auto_review');
    assert.equal(autoConfig.sandbox.type, 'workspaceWrite');
    const readOnlyTurn = await adapter.send(nativeId, 'native read-only fixture', [], {
      permissionMode: 'read-only',
    });
    await until(
      async () => completed.has(readOnlyTurn.turnId!),
      Boolean,
      'read-only turn completed',
    );
    const readOnlyConfig = (await native.request('thread/resume', {
      threadId: nativeId,
      excludeTurns: true,
    })) as { approvalPolicy: string; approvalsReviewer: string; sandbox: { type: string } };
    assert.equal(readOnlyConfig.approvalPolicy, 'never');
    assert.equal(readOnlyConfig.approvalsReviewer, 'user');
    assert.equal(readOnlyConfig.sandbox.type, 'readOnly');
    const readOnlyCold = createCodexAdapter(options);
    try {
      const readOnlyDetail = await readOnlyCold.read(nativeId, { recentTurns: 1 });
      assert.equal(readOnlyDetail.replySelection?.permissionMode, 'read-only');
    } finally {
      await readOnlyCold.close?.();
    }
    const readOnlyFork = await adapter.fork!(nativeId, {
      settings: { permissionMode: 'read-only' },
    });
    const forkedConfig = (await native.request('thread/resume', {
      threadId: readOnlyFork.nativeId,
      excludeTurns: true,
    })) as { approvalPolicy: string; approvalsReviewer: string; sandbox: { type: string } };
    assert.equal(forkedConfig.approvalPolicy, 'never');
    assert.equal(forkedConfig.approvalsReviewer, 'user');
    assert.equal(forkedConfig.sandbox.type, 'readOnly');
    assert.equal(
      (await adapter.read(readOnlyFork.nativeId)).replySelection?.permissionMode,
      'read-only',
    );
    if (testQuestions) {
      const turn = await adapter.send(nativeId, 'native-question-fixture');
      const resume = await until(
        async () => resumeQuestion,
        Boolean,
        'model after native question',
      );
      assert.ok(fixtureTools.includes('request_user_input_async'), fixtureTools.join(', '));
      const fresh = createCodexAdapter(options);
      try {
        const current = await fresh.read(nativeId, { recentTurns: 1 });
        const question = current.pendingQuestions?.[0];
        assert.ok(
          question,
          'expected a pending question, got ' +
            current.messages.map((m) => m.nativeType).join(', '),
        );
        assert.equal(question.turnId, turn.turnId);
        assert.equal(question.questions[0].title, 'Where?');
        assert.match(question.questions[0].id, /call_question/);
        assert.equal(current.steerableTurnId, question.turnId);
        assert.equal(current.queueableTurnId, question.turnId);
        const steer = await fresh.send(nativeId, 'same turn', [], undefined, {
          requestId: crypto.randomUUID(),
          delivery: { mode: 'steer', turnId: question.turnId },
        });
        assert.equal(steer.turnId, turn.turnId);
        const queued = await fresh.send(nativeId, 'next turn', [], undefined, {
          requestId: crypto.randomUUID(),
          delivery: { mode: 'queue', turnId: question.turnId },
        });
        assert.ok(queued.queuedId);
        const refreshed = await fresh.read(nativeId);
        assert.equal(refreshed.queuedMessages?.[0].id, queued.queuedId);
        assert.equal(refreshed.pendingQuestions?.[0].key, question.key);
        assert.ok(!refreshed.messages.some((m) => m.text === 'next turn'));
        await fresh.answerQuestion!(
          nativeId,
          {
            key: question.key,
            action: 'submit',
            answers: { [question.questions[0].id]: ['At a park'] },
          },
          'native-question-receipt',
        );
        assert.ok(!(await fresh.read(nativeId, { recentTurns: 1 })).pendingQuestions?.length);
      } finally {
        resume!();
        await fresh.close?.();
      }
      await until(async () => completed.has(turn.turnId!), Boolean, 'native answer consumed');
      assert.ok(receivedAnswer, 'model received the answer with its Codex envelope');
      const answered = await until(
        () => adapter.read(nativeId),
        (d) =>
          d.messages.some((m) => m.text === 'next turn' && m.turnId && completed.has(m.turnId)),
        'queued message consumed by a subsequent turn',
      );
      assert.notEqual(answered.messages.find((m) => m.text === 'next turn')?.turnId, turn.turnId);
      assert.equal(answered.messages.find((m) => m.text === 'same turn')?.turnId, turn.turnId);
      assert.ok(!answered.pendingQuestions?.length);
      assert.ok(answered.messages.some((m) => m.role === 'user' && m.text === 'At a park'));
    }
    if (process.env.PIER_CODEX_APPROVAL === '1') {
      const approvalTurn = await adapter.send(nativeId, 'native-approval-fixture', [], {
        permissionMode: 'ask-user',
      });
      await until(
        async () => {
          if (completed.has(approvalTurn.turnId!) && !approvalSeenByOwner) {
            const snapshot = await readNative();
            throw new Error(
              'Native turn ended without an approval. Advertised tools: ' +
                fixtureTools.join(',') +
                '; items: ' +
                snapshot.slice(-4200),
            );
          }
          return approvalSeenByOwner;
        },
        Boolean,
        'original native client receives command approval',
      );
      const review = createCodexAdapter(options);
      const decision = createCodexAdapter(options);
      try {
        const cards = await review.inspectApprovals!(nativeId);
        const card = cards.find((c) => c.description.includes('printf native-approved'));
        assert.ok(card, 'fresh join replays the original command');
        assert.ok(card.choices.includes('accept'));
        await decision.decideApproval!(nativeId, card.key, 'accept');
        await until(
          async () => completed.has(approvalTurn.turnId!),
          Boolean,
          'approved native turn completed',
        );
        const command = executed.get(approvalTurn.turnId!);
        assert.ok(command, 'original native client emits completed command item');
        assert.equal(command.exitCode, 0);
        assert.equal(command.status, 'completed');
        assert.match(command.aggregatedOutput ?? '', /native-approved/);
        const saved = (await review.read(nativeId)).messages.find(
          (m) =>
            m.turnId === approvalTurn.turnId &&
            m.presentation?.kind === 'tool' &&
            JSON.stringify(m.presentation.input).includes('printf native-approved'),
        );
        assert.ok(
          saved?.presentation?.kind === 'tool',
          'fresh public read exposes the persisted native command',
        );
        assert.match(JSON.stringify(saved.presentation.output), /native-approved/);
        await assert.rejects(decision.decideApproval!(nativeId, card.key, 'accept'), {
          code: 'approval_stale',
        });
      } finally {
        await review.close?.();
        await decision.close?.();
      }
    }
    if (process.env.PIER_NATIVE_IMAGES === '1') {
      assert.equal(adapter.supportsImageInput, true);
      const photo =
        'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==';
      const turn = await adapter.send(nativeId, '', [{ mediaType: 'image/png', data: photo }]);
      await until(
        async () => completed.has(turn.turnId!),
        Boolean,
        'photo-only turn completed in the original Codex',
      );
      assert.ok(receivedImage, 'loopback model saw an input image');
      const picture = (await adapter.read(nativeId)).messages.find(
        (m) =>
          m.turnId === turn.turnId &&
          m.presentation?.kind === 'attachment' &&
          m.presentation.imageSource === 'input',
      );
      assert.ok(picture?.presentation?.kind === 'attachment' && picture.presentation.imageKey);
    }
    if (process.env.PIER_CODEX_INTERRUPT === '1') {
      holdModel = true;
      const turn = await adapter.send(nativeId, 'native interruption fixture');
      assert.ok(turn.turnId);
      await until(async () => heldRequest, Boolean, 'original native model request in flight');
      const fresh = createCodexAdapter(options);
      try {
        const detail = await fresh.read(nativeId);
        assert.equal(detail.interruptibleTurnId, turn.turnId);
        await assert.rejects(fresh.interrupt!(nativeId, receipt.turnId!), { code: 'turn_changed' });
        await fresh.interrupt!(nativeId, turn.turnId);
        await until(
          async () => completed.has(turn.turnId!),
          Boolean,
          'original native client sees interrupt',
        );
        const result = (await native.request('thread/read', {
          threadId: nativeId,
          includeTurns: true,
        })) as { thread: { turns: { id: string; status: string }[] } };
        assert.equal(result.thread.turns.find((t) => t.id === turn.turnId)?.status, 'interrupted');
        await assert.rejects(fresh.interrupt!(nativeId, turn.turnId), { code: 'turn_changed' });
      } finally {
        await fresh.close?.();
      }
    }
    holdModel = false;
    const recorded = (await native.request('thread/read', {
      threadId: nativeId,
      includeTurns: false,
    })) as { thread: { path: string } };
    const cold = createCodexAdapter({ home: options.home, executable, endpoint: 'stdio://' });
    try {
      const occupied = await cold.read(nativeId);
      assert.equal(occupied.access.mode, 'read-only');
      await assert.rejects(cold.send(nativeId, 'cannot send to another writer'), {
        code: 'session_read_only',
      });
      processOwner.kill('SIGTERM');
      await exited;
      const dormant = await cold.read(nativeId);
      assert.equal(dormant.access.mode, 'reply');
      assert.equal(dormant.resumesOnSend, true);
      assert.equal(dormant.canConfigureReply, true);
      const { models } = await cold.replyModels!(nativeId);
      const selection = models.find((entry) =>
        entry.efforts.some((effort) => effort.id === 'high'),
      );
      assert.ok(selection);
      receivedImage = false;
      const resumed = await cold.send(
        nativeId,
        'configured historical follow-up',
        [{ mediaType: 'image/png', data: photo }],
        {
          model: selection.id,
          effort: 'high',
          permissionMode: 'full-access',
        },
      );
      assert.equal(resumed.nativeId, nativeId);
      const result = await until(
        () => cold.read(nativeId),
        (detail) =>
          detail.turns?.some((turn) => turn.id === resumed.turnId && turn.status === 'completed') ??
          false,
        'resumed turn completed',
      );
      assert.ok(result.messages.some((message) => message.text === 'original message'));
      assert.ok(
        result.messages.some((message) => message.text === 'configured historical follow-up'),
      );
      assert.equal(configuredRequest?.model, selection.id);
      assert.equal(configuredRequest?.reasoning?.effort, 'high');
      assert.ok(receivedImage, 'the configured follow-up also sent an image');
      const events = (await readFile(recorded.thread.path, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const setting = events.filter((event) => event.type === 'turn_context').at(-1)?.payload;
      assert.equal(setting?.approval_policy, 'never');
      assert.equal(setting?.sandbox_policy?.type, 'danger-full-access');
    } finally {
      await cold.close?.();
    }
  },
);

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { NativeChange, NativeDetail, NativeStreamUpdate } from '@ai-pier/core';
import { selectConversation } from '@ai-pier/core/agent-view';
import { visibleAnswer } from '@ai-pier/core/timeline';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

const promptError = 'Prompt is too long';
const contextReason = '本轮上下文过长';
const text = (text: string) => ({ type: 'text', text });

async function transcript(t: TestContext) {
  const profile = await mkdtemp(join(tmpdir(), 'claude-native-failure-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const project = join(profile, 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  const nativeId = randomUUID();
  const file = join(project, nativeId + '.jsonl');
  const executable = join(profile, 'fixture.mjs');
  const open = (agent: string) =>
    createClaudeCompatibleAdapter({
      agent,
      profile,
      executable,
      env: { PATH: process.env.PATH, HOME: profile },
      permissionMode: 'manual',
      inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    });
  let parentUuid: string | null = null;
  let time = Date.parse('2026-01-01T00:00:00Z');
  function row(
    type: 'user' | 'assistant',
    content: unknown,
    fields: Record<string, unknown> = {},
    metadata: Record<string, unknown> = {},
  ) {
    const record = {
      type,
      uuid: randomUUID(),
      parentUuid,
      cwd: profile,
      sessionId: nativeId,
      timestamp: new Date(time++).toISOString(),
      isSidechain: false,
      message: { role: type, content, ...fields },
      ...metadata,
    };
    parentUuid = record.uuid;
    return record;
  }
  function failure(fields: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) {
    return row(
      'assistant',
      [text(promptError)],
      { model: '<synthetic>', stop_reason: 'stop_sequence', ...fields },
      { isApiErrorMessage: true, error: 'invalid_request', ...metadata },
    );
  }
  const lines = (...rows: ReturnType<typeof row>[]) =>
    rows.map((record) => JSON.stringify(record) + '\n').join('');
  return { nativeId, file, executable, open, row, failure, lines };
}

function summary(detail: NativeDetail, agent: string) {
  const { session } = detail;
  assert.ok(session.activity);
  return selectConversation(
    {
      ...detail,
      acceptsImages: false,
      session: { ...session, agent, id: session.nativeId, activity: session.activity },
    },
    1,
  ).exchanges[0];
}

for (const agent of ['claude', 'relay']) {
  test(
    `${agent} confirms one context failure after progress and reopens the same native turn`,
    { timeout: 15_000 },
    async (t) => {
      const { nativeId, file, executable, open, row, failure, lines } = await transcript(t);
      const first = row('user', 'before');
      const success = { model: 'fixture', stop_reason: 'end_turn' };
      await writeFile(file, lines(first, row('assistant', [text('done')], success)));
      const prompt = row('user', 'inspect');
      const progress = row('assistant', [text('in progress')], {
        model: 'fixture',
        stop_reason: 'tool_use',
      });
      const error = failure();
      const requestId = prompt.uuid;
      // Flush the native transcript only after the CLI result, when the writer closes.
      await writeFile(
        executable,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const session_id = ${JSON.stringify(nativeId)};
const emit = (row) => console.log(JSON.stringify({ ...row, session_id }));
emit({ type: 'system', subtype: 'init' });
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  if (input.uuid !== ${JSON.stringify(requestId)} || input.message.content[0].text !== 'inspect') throw new Error('unexpected input');
  emit(input);
  emit({type:'result',subtype:'success',is_error:true,user_message_uuid:input.uuid,result:'private-result'});
}
appendFileSync(${JSON.stringify(file)},${JSON.stringify(lines(prompt, progress, error))});
`,
        { mode: 0o700 },
      );

      const live = open(agent);
      const stream: NativeStreamUpdate[] = [];
      const transitions: NativeChange['transition'][] = [];
      const stop = await live.observe!(({ transition }) => {
        if (transition) transitions.push(transition);
      });
      let current: NativeDetail;
      try {
        const receipt = await live.send(nativeId, 'inspect', [], undefined, {
          requestId,
          onStream: (event) => stream.push(event),
        });
        assert.deepEqual(receipt, { nativeId, turnId: requestId, turnStatus: 'failed' });
        assert.deepEqual(stream, [{ type: 'turnFailed', turnId: requestId }]);
        current = (
          await live.readObserved!(nativeId, { changedTurns: [requestId], rewritten: false })
        ).detail;
        assert.deepEqual(transitions, [{ type: 'turn.failed', turnId: requestId }]);
      } finally {
        stop();
        await live.close!();
      }
      assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 5);
      const fresh = open(agent);
      try {
        const replay = await fresh.read(nativeId);
        assert.deepEqual(replay.turns, current.turns);
        assert.deepEqual(replay.messages, current.messages);
        assert.deepEqual(
          replay.turns?.map((turn) => [turn.id, turn.status]),
          [
            [first.uuid, 'completed'],
            [requestId, 'failed'],
          ],
        );
        const after = row('user', 'after');
        await appendFile(file, lines(after, row('assistant', [text('next')], success)));
        const recent = await fresh.read(nativeId, { recentTurns: 1 });
        assert.deepEqual(
          recent.turns?.map((turn) => [turn.id, turn.status]),
          [[after.uuid, 'completed']],
        );
        assert.deepEqual(
          visibleAnswer(recent.messages).map((message) => message.text),
          ['next'],
        );
        const before = recent.history?.before;
        assert.ok(before);
        const page = await fresh.readHistory!(nativeId, { turns: 1, before });
        const messages = current.messages.filter((m) => m.turnId === requestId);
        assert.deepEqual(page.messages, messages);
        assert.deepEqual(page.turns, current.turns?.slice(-1));
        assert.deepEqual(
          visibleAnswer(messages).map((m) => [m.role, m.text]),
          [
            ['assistant', 'in progress'],
            ['system', contextReason],
          ],
        );
        const notice = messages.at(-1);
        assert.equal(notice?.nativeType, 'api_error');
        assert.equal(notice.sourceMessageId, error.uuid);
        assert.deepEqual(notice.presentation, {
          kind: 'notice',
          title: contextReason,
          status: 'failed',
        });
        assert.doesNotMatch(
          JSON.stringify(current),
          /Prompt is too long|invalid_request|private-result/,
        );
        for (const detail of [current, replay]) {
          const exchange = summary(detail, agent);
          assert.equal(exchange.turnStatus, 'failed');
          assert.deepEqual(
            exchange.messages.filter((m) => m.kind === 'notice').map((m) => [m.text, m.status]),
            [[contextReason, 'failed']],
          );
        }
      } finally {
        await fresh.close!();
      }
    },
  );
}

test('only the exact native error is attributed and unknown payloads stay private', async (t) => {
  const { nativeId, file, open, row, failure, lines } = await transcript(t);
  const generic = '本轮回复失败';
  const prompt = row('user', 'request');
  const cases = [
    [
      failure(
        { content: [text('Request timed out')], stop_reason: 'end_turn' },
        { error: undefined },
      ),
      '本轮回复超时',
    ],
    [failure({ content: [text('Prompt is too long: private-body')] }), generic],
    [failure({ content: [text(promptError), text('private-extra')] }), generic],
    [
      failure({ content: [{ type: 'thinking', text: promptError, thinking: 'private-thinking' }] }),
      generic,
    ],
    [failure({ stop_reason: 'end_turn' }), generic],
    [failure({}, { error: undefined }), generic],
    [failure({}, { error: 'private-code' }), generic],
    [failure({}, { error: { type: 'invalid_request', message: 'private-message' } }), generic],
    [failure({ content: [text('private-response')] }, { error: 'unknown' }), generic],
    [failure(), contextReason],
  ] as const;
  await writeFile(file, lines(prompt, ...cases.map(([record]) => record)));
  const adapter = open('claude');
  try {
    const detail = await adapter.read(nativeId);
    assert.doesNotMatch(
      JSON.stringify(detail),
      /private-|invalid_request|Prompt is too long|Request timed out/,
    );
    assert.deepEqual(
      detail.messages
        .slice(1)
        .map((m) => [m.sourceMessageId, m.nativeType, m.text, m.presentation]),
      cases.map(([record, title]) => [
        record.uuid,
        'api_error',
        title,
        { kind: 'notice', title, status: 'failed' },
      ]),
    );
  } finally {
    await adapter.close!();
  }
});

test('matching words and discarded branches cannot turn a normal answer into a context error', async (t) => {
  const { nativeId, file, open, row, failure, lines } = await transcript(t);
  const prompt = row(
    'user',
    promptError,
    {},
    { isApiErrorMessage: true, error: 'invalid_request' },
  );
  const discarded = failure();
  const answer = row(
    'assistant',
    [text(promptError)],
    { model: 'fixture', stop_reason: 'stop_sequence' },
    { parentUuid: prompt.uuid, error: 'invalid_request' },
  );
  const next = row('user', 'continue');
  const unmarked = failure({}, { isApiErrorMessage: false });
  await writeFile(file, lines(prompt, discarded, answer, next, unmarked));
  const adapter = open('relay');
  try {
    const detail = await adapter.read(nativeId);
    assert.deepEqual(
      detail.turns?.map((m) => [m.id, m.status]),
      [
        [prompt.uuid, 'completed'],
        [next.uuid, 'completed'],
      ],
    );
    assert.deepEqual(
      detail.messages.map((m) => [m.sourceMessageId, m.role, m.text]),
      [
        [prompt.uuid, 'user', promptError],
        [answer.uuid, 'assistant', promptError],
        [next.uuid, 'user', 'continue'],
        [unmarked.uuid, 'assistant', promptError],
      ],
    );
  } finally {
    await adapter.close!();
  }
});

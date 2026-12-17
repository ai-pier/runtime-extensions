import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectExchanges, prependTranscript } from '@ai-pier/core/timeline';
import { sessionActivity } from '../src/activity.ts';
import { createProfileReader } from '../src/profile-reader.ts';
import { classifyMessage } from '../src/synthetic-messages.ts';
import { convertMessages, latestOpenTurn, unfinishedTurns } from '../src/timeline.ts';
import type { HistoryRow } from '../src/turns.ts';

const session = 'test-session';
const timestamp = '2026-12-15T00:00:00.000Z';
const later = '2026-12-15T00:01:00.000Z';
function user(uuid: string, content: unknown, extra: Partial<HistoryRow> = {}): HistoryRow {
  return {
    uuid,
    timestamp,
    type: 'user',
    session_id: session,
    parent_agent_id: null,
    parent_tool_use_id: null,
    message: { role: 'user', content },
    ...extra,
  };
}
function assistant(uuid: string, text: string, stop_reason = 'end_turn'): HistoryRow {
  return {
    ...user(uuid, ''),
    type: 'assistant',
    message: { role: 'assistant', id: uuid, content: [{ type: 'text', text }], stop_reason },
  };
}

// Redacted CLI envelopes, including a legacy notification without origin/isMeta.
const failure = `<task-notification>
<task-id>job123</task-id>
<tool-use-id>call_private</tool-use-id>
<output-file>/private/tmp/claude-501/project/tasks/job123.output</output-file>
<status>failed</status>
<summary>Background command &quot;Check projects &amp; sizes&quot; failed with exit code 1</summary>
</task-notification>`;
const completed = `<task-notification>
<task-id>worker</task-id>
<tool-use-id>toolu_hidden</tool-use-id>
<output-file>/tmp/claude-1001/tasks/worker.output</output-file>
<status>completed</status>
<summary>Agent "Check files" completed</summary>
<result>internal & unescaped <summary>spoof</summary><status>failed</status></result>
<usage><total_tokens>1200</total_tokens><tool_uses>3</tool_uses><duration_ms>6000</duration_ms></usage>
<worktree><worktreePath>internal</worktreePath></worktree>
</task-notification>`;
const origin = { kind: 'task-notification', runId: 'not-public' };
const question = user('question', 'inspect');
const failed = user('late', failure, { timestamp: later });
const done = user('worker', [{ type: 'text', text: completed }], { origin, timestamp: later });

test('legacy and current notifications are notices, with only direct public fields and no fake prompts', () => {
  const rows = [
    question,
    assistant('reply', 'initial'),
    failed,
    assistant('after', 'explanation'),
    done,
    assistant('final', 'follow-up'),
  ];
  const messages = convertMessages(rows, session);
  assert.ok(messages.every((m) => m.turnId === question.uuid));
  const notices = messages.filter((m) => m.role === 'system');
  assert.deepEqual(
    notices.map((m) => m.presentation),
    [
      {
        kind: 'notice',
        title: 'Background command "Check projects & sizes" failed with exit code 1',
        status: 'failed',
      },
      { kind: 'notice', title: 'Agent "Check files" completed', status: 'completed' },
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(notices),
    /<|job123|call_|toolu_|\/tmp|internal|spoof|1200|not-public/,
  );
  const exchanges = selectExchanges(messages);
  assert.deepEqual(
    exchanges.map((x) => x.prompt.map((m) => m.text)),
    [['inspect'], [], []],
  );
  assert.deepEqual(
    exchanges.map((x) => x.answer.map((m) => m.id)),
    [['reply:0'], ['late:0', 'after:0'], ['final:0']],
  );
  assert.deepEqual(
    exchanges[2].steps.map((m) => m.id),
    ['worker:0'],
  );
  assert.equal(latestOpenTurn(rows.slice(0, 3)), undefined);
  assert.equal(latestOpenTurn(rows.slice(0, 5)), undefined);
});

test('a batch of wakeups remains in its turn and a subsequent tool stop is real activity', () => {
  const wakeup = user('batch', failure + '\n' + completed);
  const rows = [question, assistant('answer', 'done'), wakeup];
  const notices = convertMessages(rows, session).slice(2);
  assert.deepEqual(
    notices.map((m) => m.id),
    ['batch:0', 'batch:0/notice/1'],
  );
  assert.ok(notices.every((m) => m.role === 'system' && m.turnId === 'question'));
  assert.equal(latestOpenTurn(rows), undefined);
  rows.push({ ...assistant('continued', 'checking', 'tool_use'), timestamp: later });
  assert.deepEqual(latestOpenTurn(rows), { id: question.uuid, startedAt: later, changedAt: later });
  assert.deepEqual(unfinishedTurns(rows), [{ id: question.uuid, latest: true }]);
  rows.push(assistant('confirmed', 'ok'));
  assert.equal(latestOpenTurn(rows), undefined);
});

test('notifications neither steal an outstanding tool call nor extend its activity', async () => {
  const rows = [question, assistant('call', 'checking', 'tool_use'), done, failed];
  assert.deepEqual(unfinishedTurns(rows), [{ id: 'question', latest: true }]);
  assert.deepEqual(latestOpenTurn(rows), {
    id: 'question',
    startedAt: timestamp,
    changedAt: timestamp,
  });
  const completedRows = [...rows, assistant('reply', 'all done'), done];
  assert.deepEqual(unfinishedTurns(completedRows), []);
  const inventory = {
    reportsStatus: false,
    sessions: new Map([
      [session, [{ pid: 42, sessionId: session, startedAt: Date.parse(timestamp) - 1000 }]],
    ]),
  };
  assert.deepEqual(
    await sessionActivity('.', inventory, session, async () => latestOpenTurn(rows)),
    { state: 'running', since: timestamp },
  );
  assert.deepEqual(
    await sessionActivity('.', inventory, session, async () => latestOpenTurn(completedRows)),
    { state: 'unknown' },
  );
  assert.deepEqual(unfinishedTurns([...rows, user('next', 'next')]), [
    { id: 'question', latest: false },
  ]);
});

const command =
  '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>';
const wrappers = [
  command,
  '<command-message>bes-cota</command-message><command-name>/bes-cota</command-name><command-args>private</command-args>',
  '<command-name>/compact</command-name>',
  '<command-message>clear</command-message>',
  '<command-args>private</command-args>',
  '<command-message>skill</command-message><command-name>skill</command-name><skill-format>true</skill-format>',
  '<local-command-stdout>ok</local-command-stdout>',
  '<local-command-stderr>oops</local-command-stderr>',
  '<local-command-caveat>do not respond</local-command-caveat>',
  '<bash-input>echo hello &amp;&amp; pwd</bash-input>',
  '<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>',
  '<bash-stderr>oops</bash-stderr>',
  '<teammate-message teammate_id="a" color="blue" summary="Review">done</teammate-message>',
  '<teammate-message teammate_id="a">a</teammate-message>\n<teammate-message teammate_id="b">b</teammate-message>',
  '<system-reminder>context</system-reminder>',
  '<channel source="test">incoming</channel>',
  '<tick>check</tick>',
  '<plugin-monitor-event>update</plugin-monitor-event>',
  '<fork-boilerplate>private</fork-boilerplate>\n\nYour directive: inspect',
  '<system-reminder>' + failure + '</system-reminder>',
  '<task-notification><summary>more tasks completed</summary><status>completed</status></task-notification>',
  failure + '\nRead the output file to retrieve the result: /tmp/claude-1/tasks/file',
  failure + '\nLast output:\ninternal',
  completed + '\nThe remote review produced the following findings:\ninternal',
  failure + '\nRemote review did not produce output (internal)',
];
test('all native wrappers share title, turn, activity and timeline semantics for strings and blocks', () => {
  for (const text of wrappers) {
    for (const content of [text, [{ type: 'text', text }]]) {
      const row = user('generated', content);
      assert.equal(classifyMessage(row).title, undefined, text);
      assert.equal(latestOpenTurn([row]), undefined, text);
      const messages = convertMessages([question, row], session);
      assert.equal(messages[1].role, 'system', text);
      assert.equal(messages[1].presentation?.kind, 'notice', text);
      assert.equal(messages[1].turnId, 'question', text);
      assert.doesNotMatch(JSON.stringify(messages[1]), /<|internal|private|do not respond/);
      assert.deepEqual(
        selectExchanges(messages).flatMap((x) => x.prompt),
        [messages[0]],
      );
    }
  }
  assert.equal(convertMessages([user('shell', wrappers[9])], session)[0].text, 'echo hello && pwd');
});

test('explicit non-human metadata is authoritative; interruption and compaction stay distinct', () => {
  for (const metadata of [
    { isMeta: true },
    { is_meta: true },
    { isVisibleInTranscriptOnly: true },
    { sourceToolUseID: 'call_skill' },
    { toolUseResult: { stdout: 'ok' } },
    { tool_use_result: [] },
    { origin: { kind: 'coordinator' } },
    { parent_agent_id: 'child' },
    { parent_tool_use_id: 'tool' },
    { origin: { kind: 'channel' } },
    { origin },
    { isCompactSummary: true, isVisibleInTranscriptOnly: true },
  ]) {
    const record = user('generated', 'private context', metadata);
    assert.equal(classifyMessage(record).isPrompt, false);
    assert.equal(convertMessages([record], session)[0].role, 'system');
    assert.equal(latestOpenTurn([record]), undefined);
  }
  for (const text of [
    '[Request interrupted by user]',
    '[Request interrupted by user for tool use]',
  ]) {
    const row = user('stop', [{ type: 'text', text }]);
    assert.equal(latestOpenTurn([question, row]), undefined);
    assert.equal(convertMessages([question, row], session)[1].nativeType, 'interruption');
    assert.equal(classifyMessage(row).title, undefined);
  }
  const task = user('task', '<task-notification>incomplete', { origin });
  assert.equal(convertMessages([task], session)[0].text, '后台任务');
  for (const status of ['killed', 'stopped', 'interrupted']) {
    const stopped = user('stop', failure.replace('failed', status));
    const p = convertMessages([stopped], session)[0].presentation;
    assert.ok(p?.kind === 'notice' && p.status === 'interrupted');
  }
  for (const secret of ['call_secret', '/private/tmp/claude-1', '&lt;output-file&gt;']) {
    const row = user('task', failure.replace('Background command', secret));
    assert.equal(convertMessages([row], session)[0].text, '后台任务');
  }
});

test('literal examples, unrecognized XML, user blocks and attachments remain genuine inputs', () => {
  for (const text of [
    'Please explain ' + failure,
    failure + '\nWhy?',
    '```xml\n' + failure + '\n```',
    '<task-notification>partial',
    '<project>mine</project>',
    '<persona-context>real input</persona-context>',
    '/compact',
    'echo "<bash-input>"',
  ]) {
    const row = user('genuine', text);
    assert.equal(classifyMessage(row).title, text);
    assert.equal(convertMessages([row], session)[0].role, 'user');
  }
  assert.equal(
    classifyMessage(user('explicit', failure, { origin: { kind: 'human' } })).title,
    failure,
  );
  const mixed = user('mixed', [
    { type: 'text', text: command },
    { type: 'text', text: 'actual input' },
    { type: 'image' },
  ]);
  assert.equal(classifyMessage(mixed).title, 'actual input');
  assert.deepEqual(
    convertMessages([mixed], session).map((m) => [m.id, m.role]),
    [
      ['mixed:0', 'system'],
      ['mixed:1', 'user'],
      ['mixed:2', 'user'],
    ],
  );
  assert.equal(classifyMessage(user('pic', [{ type: 'image' }])).title, '图片会话');
  assert.equal(classifyMessage(user('doc', [{ type: 'document' }])).title, '文档会话');
  const [tool] = convertMessages(
    [user('tool', [{ type: 'tool_result', tool_use_id: 'c', content: failure }])],
    session,
  );
  assert.equal(tool.role, 'tool');
});

test('fresh workers classify native and SDK facts consistently in the catalog, pages and open turn', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-synthetic-'));
  t.after(() => rm(profile, { force: true, recursive: true }));
  const dir = join(profile, 'projects', profile.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  const file = join(dir, id + '.jsonl');
  let parentUuid: string | null = null;
  function line(type: string, content: unknown, extra: Record<string, unknown> = {}) {
    const uuid = randomUUID();
    const entry = {
      type,
      uuid,
      parentUuid,
      sessionId: id,
      isSidechain: false,
      cwd: profile,
      timestamp,
      message: { role: type, content, ...(type === 'assistant' && { stop_reason: 'end_turn' }) },
      ...extra,
    };
    parentUuid = uuid;
    return JSON.stringify(entry) + '\r\n';
  }
  const prefix =
    line('user', command) +
    line('user', failure) +
    line('user', 'visible only', { isVisibleInTranscriptOnly: true }) +
    line('user', 'injected', { sourceToolUseID: 'call_test' }) +
    line('user', 'server payload', { origin: { kind: 'channel' } }) +
    line('user', 'agent message', { origin }) +
    line('user', 'hidden', { isMeta: true });
  const first = line('user', 'Real\u2028prompt\u2029here');
  const firstId = parentUuid;
  const reply =
    line('assistant', 'a\u2028b\u2029c') +
    line('system', undefined, {
      subtype: 'local_command',
      content: '<local-command-stdout>ok</local-command-stdout>',
      message: undefined,
    }) +
    line('user', completed, { origin });
  await writeFile(file, prefix + first + reply);
  const reader = createProfileReader(profile);
  let detailRevision: string;
  try {
    assert.equal((await reader.list()).sessions[0].title, 'Real prompt here');
    assert.equal((await reader.lookup(id)).title, 'Real prompt here');
    assert.equal(await reader.openTurn(id), undefined);
    const detail = await reader.read(id);
    const turn = detail.turns.find((turn) => turn.id === firstId);
    assert.ok(turn?.previousRevision);
    detailRevision = turn.previousRevision;
    assert.equal(detail.session.title, 'Real prompt here');
    assert.deepEqual(
      detail.messages.filter((m) => m.role === 'user').map((m) => m.turnId),
      [firstId],
    );
    assert.ok(detail.messages.some((m) => m.text === 'a\u2028b\u2029c'));
    assert.ok(
      detail.messages.some((m) => m.nativeType === 'local_command_stdout' && m.text === 'ok'),
    );
    assert.doesNotMatch(
      JSON.stringify(detail.messages),
      /task-notification|call_private|toolu_hidden|\/tmp\/claude-|injected/,
    );
  } finally {
    await reader.close();
  }
  await appendFile(
    file,
    line('user', 'next') +
      line('user', failure) +
      JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: 'Manual' }) +
      '\n',
  );
  const fresh = createProfileReader(profile);
  t.after(() => fresh.close());
  const latest = await fresh.read(id, 1);
  assert.equal(latest.session.title, 'Manual');
  assert.equal(latest.messages.length, 2);
  assert.equal(latest.openTurn?.id, latest.messages[0].sourceMessageId);
  assert.equal(latest.turns[0].status, 'running');
  assert.ok(latest.history?.before);
  const older = await fresh.page(id, { before: latest.history.before, turns: 1 });
  assert.deepEqual(older.turns, [
    {
      id: firstId,
      status: 'completed',
      startedAt: timestamp,
      completedAt: timestamp,
      previousRevision: detailRevision,
    },
  ]);
  const merged = prependTranscript(
    { messages: latest.messages, history: latest.history },
    latest.history.before,
    older,
  );
  assert.equal(selectExchanges(merged.messages).flatMap((x) => x.prompt).length, 2);
  await appendFile(file, '{bad\n' + line('user', 'after damage'));
  await assert.rejects(fresh.read(id), { code: 'source_unavailable' });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type NativeChange } from '@ai-pier/core';
import { PiCatalog } from '../src/catalog.ts';
import { resolvePiPaths } from '../src/config.ts';
import {
  activePiEntries,
  piObservedTurns,
  projectPiBranch,
  projectPiHistory,
  readPiImage,
  readPiSnapshot,
  readPiToolBody,
} from '../src/history.ts';
import { publicPiId } from '../src/locator.ts';
import { observePiFiles } from '../src/watch.ts';

const at = '2026-01-01T00:00:00.000Z';
const header = (id: string, version = 3, cwd = '/actual/project') => ({
  type: 'session',
  version,
  id,
  cwd,
  timestamp: at,
});
const message = (
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  extra: Readonly<Record<string, unknown>> = {},
) => ({
  type: 'message',
  id,
  parentId,
  timestamp: at,
  message: { role, content, timestamp: Date.parse(at), ...extra },
});
const lines = (records: readonly unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n';
async function fixture(t: TestContext, records: readonly unknown[], id = 'fixture') {
  const root = await mkdtemp(join(tmpdir(), 'pi-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionDir = join(root, 'sessions');
  const group = join(sessionDir, '--wrong-directory-encoding--');
  const stateDir = join(root, 'state');
  await mkdir(group, { recursive: true });
  const file = join(group, `${id}.jsonl`);
  await writeFile(file, lines(records));
  return { root, sessionDir, stateDir, file, group };
}
async function eventually(check: () => boolean) {
  for (let index = 0; index < 200; index++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Expected file observation did not arrive');
}
const errorCode = (code: string) => (error: unknown) =>
  error instanceof PierError && error.code === code;

test('Pi path precedence and actual header cwd never reverse directory encoding', async (t) => {
  const f = await fixture(t, [header(randomUUID(), 3, 'C:\\Projects\\directory with spaces')]);
  const env = {
    PI_CODING_AGENT_DIR: join(f.root, 'environment-agent'),
    PI_CODING_AGENT_SESSION_DIR: join(f.root, 'environment-session'),
  };
  assert.equal(resolvePiPaths({ env }).agentDir, env.PI_CODING_AGENT_DIR);
  assert.equal(resolvePiPaths({ env }).sessionDir, env.PI_CODING_AGENT_SESSION_DIR);
  assert.equal(
    resolvePiPaths({ agentDir: f.root, sessionDir: f.sessionDir, env }).agentDir,
    f.root,
  );
  assert.equal(
    resolvePiPaths({ agentDir: f.root, sessionDir: f.sessionDir, env }).sessionDir,
    f.sessionDir,
  );
  assert.equal(resolvePiPaths({ agentDir: f.root, env: {} }).sessionDir, join(f.root, 'sessions'));
  const absent = join(parse(process.cwd()).root, `pi-path-${randomUUID()}`, 'agent');
  assert.equal(resolvePiPaths({ agentDir: absent, env: {} }).agentDir, absent);
  const catalog = new PiCatalog(f);
  t.after(() => catalog.close());
  assert.equal((await catalog.list())[0].cwd, 'C:\\Projects\\directory with spaces');
});

test('native JSONL v1 normalizes only in memory, preserves legacy compaction and hook message', async (t) => {
  const f = await fixture(t, [
    header(randomUUID(), 1),
    { type: 'message', timestamp: at, message: { role: 'user', content: 'old user' } },
    {
      type: 'message',
      timestamp: at,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'old answer' }],
        stopReason: 'stop',
      },
    },
    { type: 'compaction', timestamp: at, summary: 'old summary', firstKeptEntryIndex: 2 },
    { type: 'message', timestamp: at, message: { role: 'hookMessage', content: 'extension text' } },
  ]);
  const before = await readFile(f.file);
  const snapshot = await readPiSnapshot(f.file);
  assert.deepEqual(
    snapshot.entries.map(({ id, parentId }) => [id, parentId]),
    [
      ['v1-0', null],
      ['v1-1', 'v1-0'],
      ['v1-2', 'v1-1'],
      ['v1-3', 'v1-2'],
    ],
  );
  assert.equal(snapshot.entries[2].firstKeptEntryId, 'v1-1');
  const branch = projectPiBranch(snapshot);
  assert.ok(branch.messages.some(({ text }) => text === 'old answer'));
  assert.ok(branch.messages.some(({ text }) => text === 'old summary'));
  assert.ok(branch.messages.some(({ text }) => text === 'extension text'));
  assert.deepEqual(await readFile(f.file), before);
});

test('native JSONL v2 branches project active parent chain and retain append inventory', async (t) => {
  const f = await fixture(t, [
    header(randomUUID(), 2),
    message('u1', null, 'user', 'first'),
    message('a1', 'u1', 'assistant', [{ type: 'text', text: 'first answer' }], {
      stopReason: 'stop',
    }),
    message('old-u2', 'a1', 'user', 'abandoned second'),
    message('old-a2', 'old-u2', 'assistant', [{ type: 'text', text: 'abandoned answer' }]),
    {
      type: 'branch_summary',
      id: 'branch',
      parentId: 'a1',
      timestamp: at,
      summary: 'left branch',
      fromId: 'old-a2',
    },
    message('new-u2', 'branch', 'user', 'active second'),
    message('new-a2', 'new-u2', 'assistant', [{ type: 'text', text: 'active answer' }], {
      stopReason: 'stop',
    }),
  ]);
  const snapshot = await readPiSnapshot(f.file);
  assert.equal(snapshot.entries.length, 7);
  assert.deepEqual(
    activePiEntries(snapshot).map(({ id }) => id),
    ['u1', 'a1', 'branch', 'new-u2', 'new-a2'],
  );
  const projection = projectPiBranch(snapshot);
  assert.ok(projection.messages.some(({ text }) => text === 'left branch'));
  assert.ok(!projection.messages.some(({ text }) => text.includes('abandoned')));
  assert.equal(projection.turns.length, 2);
  assert.equal(projection.turns[1].id, 'new-u2');
  assert.deepEqual(
    activePiEntries(snapshot, 'old-a2').map(({ id }) => id),
    ['u1', 'a1', 'old-u2', 'old-a2'],
  );
  assert.throws(() => activePiEntries(snapshot, 'missing'), errorCode('pi_branch_not_found'));
});

test('v3 thinking, images, toolCall/result, custom, usage and compaction all project read-only', async (t) => {
  const f = await fixture(t, [
    header(randomUUID()),
    message('u', null, 'user', [
      { type: 'text', text: 'question' },
      { type: 'image', mimeType: 'image/png', data: 'aGk=' },
    ]),
    message(
      'a',
      'u',
      'assistant',
      [
        { type: 'thinking', thinking: 'reasoning' },
        { type: 'toolCall', id: 'call', name: 'read', arguments: { path: '/actual/project/file' } },
        { type: 'text', text: 'done' },
      ],
      { stopReason: 'stop', usage: { input: 3, output: 4, totalTokens: 7 } },
    ),
    message('r', 'a', 'toolResult', [{ type: 'text', text: 'file body' }], {
      toolCallId: 'call',
      toolName: 'read',
      isError: false,
    }),
    {
      type: 'compaction',
      id: 'c',
      parentId: 'r',
      timestamp: at,
      summary: 'compact summary',
      firstKeptEntryId: 'r',
      tokensBefore: 9000,
    },
    {
      type: 'context_edit',
      id: 'edit',
      parentId: 'c',
      timestamp: at,
      targetId: 'u',
      replacement: null,
    },
    {
      type: 'custom',
      id: 'custom',
      parentId: 'edit',
      timestamp: at,
      customType: 'counter',
      data: { count: 1 },
    },
    {
      type: 'custom_message',
      id: 'injected',
      parentId: 'custom',
      timestamp: at,
      customType: 'note',
      content: 'injected content',
      display: true,
    },
    {
      type: 'usage',
      id: 'usage',
      parentId: 'injected',
      timestamp: at,
      kind: 'cache_warm',
      usage: { input: 0, totalTokens: 50 },
    },
  ]);
  const snapshot = await readPiSnapshot(f.file);
  const source = { nativeId: snapshot.header.id, cwd: snapshot.header.cwd, source: f.sessionDir };
  const projection = projectPiHistory(snapshot, source, { toolBodies: 'on-demand' });
  assert.ok(
    projection.messages.some(({ text }) => text === 'question'),
    'context edit must not erase original UI history',
  );
  assert.ok(projection.messages.some(({ text }) => text === 'reasoning'));
  assert.ok(projection.messages.some(({ text }) => text === 'compact summary'));
  assert.ok(projection.messages.some(({ text }) => text === 'injected content'));
  assert.equal(
    projection.messages.filter(
      ({ presentation }) => presentation?.kind === 'notice' && presentation.title === 'Usage',
    ).length,
    2,
  );
  const tool = projection.messages.find(({ id }) => id === 'a:1');
  assert.ok(tool?.presentation?.kind === 'tool' && tool.presentation.bodyRef);
  assert.equal(tool.presentation.callId, 'call');
  assert.equal(tool.presentation.status, 'completed');
  assert.equal(tool.presentation.output, undefined);
  const body = readPiToolBody(snapshot, source, tool.presentation.bodyRef);
  assert.deepEqual(body.body.input, { path: '/actual/project/file' });
  assert.equal(body.body.output, 'file body');
  assert.equal(Buffer.from(readPiImage(snapshot, 'u:1')).toString(), 'hi');
  assert.throws(() => readPiImage(snapshot, 'unknown'), errorCode('pi_image_not_found'));
  assert.equal(piObservedTurns(snapshot).length, 1);
});

test('history cursor pagination is bounded and bound to source/session/snapshot/branch', async (t) => {
  const records: unknown[] = [header(randomUUID())];
  for (let index = 0; index < 4; index++) {
    records.push(message(`u${index}`, index ? `a${index - 1}` : null, 'user', `question ${index}`));
    records.push(
      message(`a${index}`, `u${index}`, 'assistant', [{ type: 'text', text: `answer ${index}` }], {
        stopReason: 'stop',
      }),
    );
  }
  const f = await fixture(t, records);
  const snapshot = await readPiSnapshot(f.file);
  const source = { nativeId: snapshot.header.id, cwd: snapshot.header.cwd, source: f.sessionDir };
  const latest = projectPiHistory(snapshot, source, { recentTurns: 1 });
  assert.equal(latest.turns?.[0].id, 'u3');
  assert.ok(latest.history?.before);
  assert.ok(latest.history.before.length <= 512);
  const cursor = latest.history.before;
  const older = projectPiHistory(snapshot, source, { before: cursor, turns: 2 });
  assert.deepEqual(
    older.turns?.map(({ id }) => id),
    ['u1', 'u2'],
  );
  const oldest = projectPiHistory(snapshot, source, { before: older.history?.before, turns: 2 });
  assert.deepEqual(
    oldest.turns?.map(({ id }) => id),
    ['u0'],
  );
  assert.equal(oldest.history?.before, undefined);
  assert.throws(
    () => projectPiHistory(snapshot, source, { recentTurns: 21 }),
    errorCode('invalid_history_request'),
  );
  assert.throws(
    () =>
      projectPiHistory(
        snapshot,
        { ...source, source: '/other/storage' },
        { before: cursor, turns: 1 },
      ),
    errorCode('pi_history_cursor_stale'),
  );
  assert.throws(
    () => projectPiHistory(snapshot, source, { before: cursor, turns: 1 }, 'a1'),
    errorCode('pi_history_cursor_stale'),
  );
  assert.throws(
    () => projectPiHistory(snapshot, source, { before: 'not-json', turns: 1 }),
    errorCode('pi_history_cursor_invalid'),
  );
  await appendFile(f.file, lines([message('u4', 'a3', 'user', 'append')]));
  const updated = await readPiSnapshot(f.file);
  assert.throws(
    () => projectPiHistory(updated, source, { before: cursor, turns: 1 }),
    errorCode('pi_history_cursor_stale'),
  );
});

test('dotted session IDs persist locators and cold direct resolve does not require list', async (t) => {
  const rawId = 'custom.session.1';
  const f = await fixture(t, [header(rawId), message('u', null, 'user', 'cold direct lookup')]);
  const first = new PiCatalog(f);
  const publicId = (await first.list())[0].nativeId;
  assert.equal(publicId, publicPiId(rawId));
  assert.ok(!publicId.includes('.'));
  first.close();
  const cold = new PiCatalog(f);
  t.after(() => cold.close());
  assert.deepEqual(cold.nativeSessionRef(publicId), {
    family: 'pi',
    storage: f.sessionDir,
    nativeId: rawId,
  });
  const record = await cold.resolve(publicId);
  assert.equal(record.rawId, rawId);
  assert.equal(record.file, f.file);
  const detail = projectPiHistory(await readPiSnapshot(record.file), {
    ...record,
    source: f.sessionDir,
  });
  assert.equal(detail.messages[0].text, 'cold direct lookup');
  await rm(f.file);
  assert.equal(
    cold.nativeSessionRef(publicId).nativeId,
    rawId,
    'pure reference has no file dependency',
  );
  const plain = randomUUID();
  assert.equal(cold.nativeSessionRef(plain).nativeId, plain);
});

test('dotted IDs fail explicitly without persistence and UUID IDs keep original spelling', async (t) => {
  const f = await fixture(t, [header('dot.id')]);
  const unpersisted = new PiCatalog({ sessionDir: f.sessionDir });
  t.after(() => unpersisted.close());
  await assert.rejects(() => unpersisted.list(), errorCode('pi_state_required'));
  const uuid = randomUUID();
  await writeFile(f.file, lines([header(uuid)]));
  assert.equal((await unpersisted.list())[0].nativeId, uuid);
});

test('same-source duplicate IDs and hardlinked files fail rather than silently select a winner', async (t) => {
  const id = randomUUID();
  const f = await fixture(t, [header(id)]);
  const duplicate = join(f.group, 'duplicate.jsonl');
  await writeFile(duplicate, lines([header(id)]));
  const catalog = new PiCatalog(f);
  t.after(() => catalog.close());
  await assert.rejects(() => catalog.resolve(id), errorCode('pi_session_conflict'));
  const issues: PierError[] = [];
  assert.deepEqual(await catalog.list((error) => issues.push(error)), []);
  assert.ok(issues.some(({ code }) => code === 'pi_session_conflict'));
  await rm(duplicate);
  await link(f.file, duplicate);
  issues.length = 0;
  assert.deepEqual(await catalog.list((error) => issues.push(error)), []);
  assert.ok(issues.some(({ code }) => code === 'pi_session_conflict'));
});

test('strict LF preserves Unicode separators and ignores only an unfinished append', async (t) => {
  const text = 'first\u2028second\u2029third';
  const f = await fixture(t, [header(randomUUID()), message('u', null, 'user', text)]);
  await appendFile(f.file, '{"type":"message"');
  const first = await readPiSnapshot(f.file);
  assert.equal(projectPiBranch(first).messages[0].text, text);
  assert.equal(first.entries.length, 1);
  await appendFile(
    f.file,
    ',"id":"a","parentId":"u","timestamp":"' +
      at +
      '","message":{"role":"assistant","content":"half now complete"}}\n',
  );
  assert.equal((await readPiSnapshot(f.file)).entries.length, 2);
  await appendFile(f.file, '{"broken":}\n');
  await assert.rejects(() => readPiSnapshot(f.file), errorCode('pi_history_corrupt'));
});

test('invalid versions, header cwd, repeated IDs, dangling parents and bounded scans report explicitly', async (t) => {
  const id = randomUUID();
  const f = await fixture(t, [header(id, 4)]);
  await assert.rejects(() => readPiSnapshot(f.file), errorCode('pi_history_corrupt'));
  await writeFile(f.file, lines([header(id, 3, 'relative/path')]));
  await assert.rejects(() => readPiSnapshot(f.file), errorCode('pi_history_corrupt'));
  await writeFile(f.file, lines([header(id), message('u', 'missing', 'user', 'dangling')]));
  await assert.rejects(() => readPiSnapshot(f.file), errorCode('pi_history_corrupt'));
  await writeFile(
    f.file,
    lines([header(id), message('u', null, 'user', 'one'), message('u', null, 'user', 'duplicate')]),
  );
  await assert.rejects(() => readPiSnapshot(f.file), errorCode('pi_history_corrupt'));
  await writeFile(f.file, lines([header(id)]));
  await writeFile(join(f.group, 'second.jsonl'), lines([header(randomUUID())]));
  const catalog = new PiCatalog({ ...f, maxFiles: 1 });
  t.after(() => catalog.close());
  await assert.rejects(() => catalog.list(), errorCode('pi_catalog_limit'));
  const issues: PierError[] = [];
  assert.equal((await catalog.list((error) => issues.push(error))).length, 1);
  assert.ok(issues.some(({ code }) => code === 'pi_catalog_limit'));
  await mkdir(join(f.group, 'unsupported-nesting'));
  const normal = new PiCatalog(f);
  t.after(() => normal.close());
  await assert.rejects(() => normal.list(), errorCode('pi_catalog_incomplete'));
});

test('file observer publishes completed append and historyRewritten on truncate and replacement', async (t) => {
  const id = randomUUID();
  const base = [header(id), message('u', null, 'user', 'first')];
  const f = await fixture(t, base);
  const catalog = new PiCatalog(f);
  t.after(() => catalog.close());
  const hints: NativeChange[] = [];
  const issues: PierError[] = [];
  const stop = await observePiFiles(
    catalog,
    (hint) => hints.push(hint),
    (error) => issues.push(error),
  );
  t.after(stop);
  await appendFile(f.file, '{"type":"message"');
  await delay(100);
  assert.equal(hints.length, 0);
  await appendFile(
    f.file,
    ',"id":"a","parentId":"u","timestamp":"' +
      at +
      '","message":{"role":"assistant","content":"complete"}}\n',
  );
  await eventually(() => hints.length > 0);
  assert.equal(hints[0].historyRewritten, undefined);
  hints.length = 0;
  await writeFile(f.file, lines(base));
  await eventually(() => hints.some((hint) => hint.historyRewritten === true));
  hints.length = 0;
  const replacement = join(f.root, 'replacement.jsonl');
  await writeFile(replacement, lines([...base, message('a2', 'u', 'assistant', 'replacement')]));
  await rename(replacement, f.file);
  await eventually(() => hints.some((hint) => hint.historyRewritten === true));
  assert.equal(issues.length, 0);
});

test('fan-out refresh only signals sessions whose stat revision changed', async (t) => {
  const idA = randomUUID();
  const idB = randomUUID();
  const f = await fixture(t, [header(idA), message('ua', null, 'user', 'a')], 'a');
  const fileB = join(f.group, 'b.jsonl');
  await writeFile(fileB, lines([header(idB), message('ub', null, 'user', 'b')]));
  const catalog = new PiCatalog(f);
  t.after(() => catalog.close());
  const hints: NativeChange[] = [];
  const issues: PierError[] = [];
  const stop = await observePiFiles(
    catalog,
    (hint) => hints.push(hint),
    (error) => issues.push(error),
  );
  t.after(stop);
  // Baseline refresh has already read both files; let watcher events settle.
  await delay(120);
  await appendFile(f.file, JSON.stringify(message('aa', 'ua', 'assistant', 'done-a')) + '\n');
  await eventually(() => hints.some((hint) => hint.nativeId === idA));
  await delay(150);
  assert.ok(
    !hints.some((hint) => hint.nativeId === idB),
    'unchanged sibling session must not emit',
  );
  assert.equal(issues.length, 0);
  // A later change to the sibling must still be observed: the gate is revision based.
  await appendFile(fileB, JSON.stringify(message('ab', 'ub', 'assistant', 'done-b')) + '\n');
  await eventually(() => hints.some((hint) => hint.nativeId === idB));
  assert.equal(issues.length, 0);
});

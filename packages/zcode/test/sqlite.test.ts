import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { PierError } from '@ai-pier/core';
import { createZCodeStore } from '../src/catalog.ts';
import { readSnapshot } from '../src/database.ts';
import { observeZCodeStore } from '../src/watch.ts';
import { sqliteFixture } from './sqlite-fixture.ts';

function code(expected: string) {
  return (error: unknown) => error instanceof PierError && error.code === expected;
}

test('public complete SQLite WAL schema supports cold lookup, parent relations and archive filtering', async () => {
  const f = await sqliteFixture();
  try {
    f.session('child', 's');
    f.session('archived');
    f.writer.exec("UPDATE session SET time_archived = 3000 WHERE id = 'archived'");
    const source = createZCodeStore(f.dbPath);
    assert.equal(source.lookup('s').cwd, '/public/project');
    assert.equal(source.lookup('child').parentId, 's');
    assert.equal(source.lookup('s').createdAt, new Date(1000).toISOString());
    assert.equal(source.lookup('s').schemaVersion, '3.14.3-compatible');
    assert.deepEqual(
      source.list().map((item) => item.nativeId),
      ['s'],
    );
    assert.throws(() => source.lookup('archived'), code('session_not_found'));
    assert.equal(source.read('s').messages.length, 0);
    assert.deepEqual(source.readDetail('s'), {
      session: source.lookup('s'),
      page: source.read('s'),
    });
    assert.equal(
      f.writer.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get()?.n,
      24,
    );
  } finally {
    await f.close();
  }
});

test('migration ledger enforces the public schema floor and rejects unknown versions or inconsistent columns', async () => {
  const f = await sqliteFixture();
  try {
    const source = createZCodeStore(f.dbPath);
    f.writer.exec("DELETE FROM schema_migration WHERE id='0022_backfilled_session_reasoning'");
    assert.throws(() => source.list(), code('schema_unsupported'));
    f.writer.exec(
      "INSERT INTO schema_migration VALUES('0022_backfilled_session_reasoning','synthetic-checksum',NULL,1)",
    );
    f.writer.exec(
      "INSERT INTO schema_migration VALUES('0028_unknown_future_schema','synthetic-checksum',NULL,1)",
    );
    assert.throws(() => source.read('s'), code('schema_unsupported'));
    f.writer.exec("DELETE FROM schema_migration WHERE id='0028_unknown_future_schema'");
    f.writer.exec(
      "INSERT INTO schema_migration VALUES('0023_session_soft_delete_outcome','synthetic-checksum',NULL,1)",
    );
    assert.throws(() => source.lookup('s'), code('schema_unsupported'));
    f.writer.exec('DROP TABLE schema_migration');
    assert.throws(() => source.lookup('s'), code('schema_unsupported'));
  } finally {
    await f.close();
  }
});

test('4.2.0 optional soft-delete is centralized across sessions, messages, parts, todos and entries', async () => {
  const f = await sqliteFixture(true);
  try {
    f.session('deleted');
    f.message('u', 'user', 0);
    f.message('hidden', 'assistant', 1);
    f.part('p', 'u', 0, { type: 'text', text: 'visible' });
    f.part('deleted-owner-p', 'hidden', 0, { type: 'text', text: 'deleted owner' });
    f.part('deleted-p', 'u', 1, { type: 'text', text: 'not visible' });
    f.writer.exec(
      "UPDATE session SET time_deleted=1 WHERE id='deleted'; UPDATE message SET time_deleted=1 WHERE id='hidden'; UPDATE part SET time_deleted=1 WHERE id='deleted-p'",
    );
    f.writer.exec("INSERT INTO todo VALUES('s','deleted plan','pending','high',0,1,1,1)");
    f.writer.exec(
      "INSERT INTO session_entry VALUES('e','s','runtime/workspace_checkpoint',1,1,'{\"text\":\"deleted context\"}',1)",
    );
    const source = createZCodeStore(f.dbPath);
    assert.equal(source.lookup('s').schemaVersion, '4.2.0-compatible');
    assert.throws(() => source.lookup('deleted'), code('session_not_found'));
    const detail = source.read('s');
    assert.deepEqual(
      detail.messages.map((message) => message.text),
      ['visible'],
    );
    assert.equal(detail.latestPlan, undefined);
  } finally {
    await f.close();
  }
});

test('messages/parts order by sequence, creation and identity; reasoning/tool states/attachments remain distinct', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0, 9000);
    f.message('a', 'assistant', 1, 1000);
    f.part('z', 'u', 0, { type: 'text', text: 'user' });
    f.part('b', 'a', 0, { type: 'text', text: 'b' }, 2000);
    f.part('a', 'a', 0, { type: 'text', text: 'a' }, 2000);
    f.part('early', 'a', 0, { type: 'reasoning', text: 'reasoning' }, 1000);
    for (const [index, status] of ['pending', 'running', 'completed', 'error'].entries())
      f.part(`tool-${status}`, 'a', index + 1, {
        type: 'tool',
        tool: 'read',
        callID: `call-${status}`,
        state: {
          status,
          input: { path: 'file' },
          output: status === 'completed' ? 'done' : undefined,
          error: status === 'error' ? 'failure' : undefined,
        },
      });
    f.part('file', 'a', 5, {
      type: 'file',
      mime: 'text/plain',
      filename: 'file.txt',
      url: 'file:///untrusted/path',
    });
    const detail = createZCodeStore(f.dbPath).read('s');
    assert.deepEqual(
      detail.messages.slice(0, 4).map((message) => message.id),
      ['z', 'early', 'a', 'b'],
    );
    assert.equal(detail.messages[1].presentation?.kind, 'reasoning');
    const tools = detail.messages.filter((message) => message.presentation?.kind === 'tool');
    assert.deepEqual(
      tools.map(
        (message) =>
          message.presentation?.kind === 'tool' && [
            message.presentation.callId,
            message.presentation.status,
          ],
      ),
      [
        ['call-pending', 'unknown'],
        ['call-running', 'running'],
        ['call-completed', 'completed'],
        ['call-error', 'failed'],
      ],
    );
    const attachment = detail.messages.at(-1)?.presentation;
    assert.equal(attachment?.kind, 'attachment');
    assert.equal(attachment && 'url' in attachment ? attachment.url : undefined, undefined);
  } finally {
    await f.close();
  }
});

test('todo latestPlan is complete before history windowing; cursors are session/revision bound', async () => {
  const f = await sqliteFixture();
  try {
    for (let index = 0; index < 8; index++) {
      f.message(`u${index}`, 'user', index * 2);
      f.message(`a${index}`, 'assistant', index * 2 + 1);
      f.part(`p${index}`, `a${index}`, 0, { type: 'text', text: `answer ${index}` });
    }
    f.writer.exec(
      "INSERT INTO todo VALUES('s','last step','completed','high',2,1,2); INSERT INTO todo VALUES('s','first step','pending','low',0,1,2); INSERT INTO todo VALUES('s','middle step','in_progress','medium',1,1,2)",
    );
    const source = createZCodeStore(f.dbPath);
    const detail = source.read('s', { recentTurns: 2 });
    assert.deepEqual(
      detail.turns?.map((turn) => turn.id),
      ['u6', 'u7'],
    );
    assert.deepEqual(
      detail.latestPlan?.steps.map((step) => step.text),
      ['first step', 'middle step', 'last step'],
    );
    assert.ok(detail.history?.before);
    const older = source.readHistory('s', { turns: 2, before: detail.history.before });
    assert.deepEqual(
      older.turns?.map((turn) => turn.id),
      ['u4', 'u5'],
    );
    assert.deepEqual(older.latestPlan, detail.latestPlan);
    assert.equal(older.source.nativeId, 's');
    f.session('other');
    assert.throws(
      () => source.readHistory('other', { turns: 2, before: detail.history!.before! }),
      code('history_changed'),
    );
    f.writer.exec('UPDATE part SET data=\'{"type":"text","text":"changed"}\' WHERE id=\'p0\'');
    assert.throws(
      () => source.readHistory('s', { turns: 2, before: detail.history!.before! }),
      code('history_changed'),
    );
  } finally {
    await f.close();
  }
});

test('large tool body is omitted in SQLite and fetched on demand with strict session/turn/revision guards', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0);
    f.message('a', 'assistant', 1);
    const output = 'large body '.repeat(100000);
    f.part('large', 'a', 0, {
      type: 'tool',
      tool: 'read',
      callID: 'call',
      state: { status: 'completed', input: { path: 'large.txt' }, output },
    });
    const source = createZCodeStore(f.dbPath);
    const detail = source.read('s');
    const tool = detail.messages[0].presentation;
    assert.equal(tool?.kind, 'tool');
    if (tool?.kind !== 'tool' || !tool.bodyRef) throw new Error('Missing tool ref');
    assert.equal(tool.output, undefined);
    assert.equal(source.readToolBody('s', tool.bodyRef).body.output, output);
    assert.throws(
      () => source.readToolBody('s', { ...tool.bodyRef!, turnId: 'wrong' }),
      code('tool_body_unavailable'),
    );
    f.writer.exec("UPDATE part SET time_updated=100001 WHERE id='large'");
    assert.throws(() => source.readToolBody('s', tool.bodyRef!), code('tool_body_changed'));
    f.part('small', 'a', 1, {
      type: 'tool',
      tool: 'read',
      callID: 'small-call',
      state: { status: 'completed', input: {}, output: 'small' },
    });
    const onDemand = source.read('s', { toolBodies: 'on-demand' });
    assert.ok(
      onDemand.messages.every(
        (message) => message.presentation?.kind === 'tool' && message.presentation.bodyRef,
      ),
    );
  } finally {
    await f.close();
  }
});

test('known session entries are display only; malformed unknown entries cannot execute hooks', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0);
    f.part('p', 'u', 0, { type: 'text', text: 'user' });
    f.writer.exec(
      "INSERT INTO session_entry VALUES('known','s','runtime/model_selection',1001,1001,'{\"summary\":\"model selection\"}'); INSERT INTO session_entry VALUES('unknown','s','execute_hook',1002,1002,'not JSON')",
    );
    const detail = createZCodeStore(f.dbPath).read('s');
    assert.deepEqual(
      detail.messages.map((message) => message.text),
      ['user', 'model selection'],
    );
    assert.equal(detail.messages[1].role, 'system');
    for (const [index, type] of [
      'target_completion_verification',
      'runtime/bash_shell_selection',
      'runtime/execution_state',
      'runtime/user_input_auto_resolution',
      'runtime/workspace_checkpoint',
      'runtime/workspace_file_rewind',
    ].entries()) {
      f.writer
        .prepare(
          'INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data) VALUES(?,?,?,?,?,?)',
        )
        .run(
          `display-${index}`,
          's',
          type,
          1003 + index,
          1003 + index,
          JSON.stringify({ text: type }),
        );
    }
    const known = createZCodeStore(f.dbPath)
      .read('s')
      .messages.filter((message) => message.role === 'system');
    assert.equal(known.length, 7);
    assert.ok(known.every((message) => message.presentation?.kind === 'notice'));
    assert.ok(
      known.some((message) => message.nativeType === 'session_entry.runtime/workspace_checkpoint'),
    );
    assert.deepEqual(
      known.map((message) => message.text),
      [
        'model selection',
        'target_completion_verification',
        'runtime/bash_shell_selection',
        'runtime/execution_state',
        'runtime/user_input_auto_resolution',
        'runtime/workspace_checkpoint',
        'runtime/workspace_file_rewind',
      ],
    );
  } finally {
    await f.close();
  }
});

test('persisted product-turn anchors keep guided inputs in the authoritative turn and preserve native model metadata', async () => {
  const f = await sqliteFixture();
  try {
    f.message('legacy-user', 'user', 0);
    f.message('legacy-assistant', 'assistant', 1, 1001, 's', {
      parentID: 'legacy-user',
      modelId: 'public-legacy-model',
    });
    f.part('legacy-text', 'legacy-assistant', 0, { type: 'text', text: 'legacy reply' });
    f.message('anchored-user', 'user', 2, 1002, 's', {
      anchor: {
        turnId: 'native-runtime-turn',
        productTurnId: 'native-product-turn',
        sourceCommandId: 'exact-command',
      },
    });
    f.part('anchored-input', 'anchored-user', 0, { type: 'text', text: 'start' });
    f.message('guided-user', 'user', 3, 1003, 's', {
      anchor: {
        turnId: 'native-guided-runtime-turn',
        productTurnId: 'native-product-turn',
        sourceCommandId: 'guided-command',
      },
    });
    f.part('guided-input', 'guided-user', 0, { type: 'text', text: 'guide' });
    f.message('anchored-assistant', 'assistant', 4, 1004, 's', {
      parentID: 'guided-user',
      anchor: { turnId: 'native-guided-runtime-turn', productTurnId: 'native-product-turn' },
      modelId: 'public-current-model',
    });
    f.part('anchored-reply', 'anchored-assistant', 0, { type: 'text', text: 'complete reply' });
    const detail = createZCodeStore(f.dbPath).readDetail('s', { recentTurns: 1 });
    assert.deepEqual(
      detail.page.turns?.map((turn) => turn.id),
      ['native-product-turn'],
    );
    assert.deepEqual(
      detail.page.messages.map((message) => message.turnId),
      ['native-product-turn', 'native-product-turn', 'native-product-turn'],
    );
    assert.deepEqual(
      detail.page.messages.map((message) => message.sourceMessageId),
      ['anchored-user', 'guided-user', 'anchored-assistant'],
    );
    assert.equal(detail.lastReplyModel, 'public-current-model');
    assert.ok(detail.page.history?.before);
    const older = createZCodeStore(f.dbPath).readHistory('s', {
      turns: 1,
      before: detail.page.history.before,
    });
    assert.deepEqual(
      older.turns?.map((turn) => turn.id),
      ['legacy-user'],
    );
    assert.equal(older.messages[0].turnId, 'legacy-user');
  } finally {
    await f.close();
  }
});

test('model-step completion cannot masquerade as an anchored product-turn terminal', async () => {
  const f = await sqliteFixture();
  try {
    let sequence = 0;
    for (const [index, response] of [
      { finish: 'tool-calls' },
      { finish: 'length' },
      { finish: 'stop' },
      { error: { name: 'temporary-model-error' } },
    ].entries()) {
      const turnId = `native-${index}`;
      f.message(`user-${index}`, 'user', sequence++, 1000 + index * 2, 's', {
        anchor: { productTurnId: turnId },
      });
      f.message(`assistant-${index}`, 'assistant', sequence++, 1001 + index * 2, 's', {
        ...response,
        anchor: { productTurnId: turnId },
      });
      f.part(`reply-${index}`, `assistant-${index}`, 0, { type: 'text', text: 'model step' });
    }
    f.message('legacy-user', 'user', sequence++);
    f.message('legacy-stop', 'assistant', sequence++, 2000, 's', { finish: 'stop' });
    f.part('legacy-reply', 'legacy-stop', 0, { type: 'text', text: 'historical final' });
    f.message('pending-user', 'user', sequence++);
    f.message('pending-stop', 'assistant', sequence++, 3000, 's', { finish: 'stop' });
    f.part('pending-tool', 'pending-stop', 0, {
      type: 'tool',
      tool: 'read',
      callID: 'pending-native-tool',
      state: { status: 'pending', input: {}, raw: '' },
    });
    f.message('completed-user', 'user', sequence++);
    f.message('completed-message', 'assistant', sequence++, 4000);
    f.part('completed-response', 'completed-message', 0, {
      type: 'text',
      text: 'only model completion clock',
    });
    const detail = createZCodeStore(f.dbPath).read('s', { recentTurns: 10 });
    assert.deepEqual(
      detail.turns?.map((turn) => turn.status),
      ['unknown', 'unknown', 'unknown', 'unknown', 'completed', 'unknown', 'unknown'],
    );
    assert.ok(detail.turns?.slice(0, 4).every((turn) => turn.completedAt === undefined));
    assert.ok(detail.turns?.find((turn) => turn.id === 'legacy-user')?.completedAt);
  } finally {
    await f.close();
  }
});

test('read snapshots are stable across a real concurrent writer commit and never mutate DB/WAL/schema', async () => {
  const f = await sqliteFixture();
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const flags = new Int32Array(shared);
  const worker = new Worker(
    `const {workerData,parentPort}=require('node:worker_threads'); const {DatabaseSync}=require('node:sqlite'); const flags=new Int32Array(workerData.shared); const db=new DatabaseSync(workerData.path); parentPort.postMessage('ready'); Atomics.wait(flags,0,0,5000); db.exec("BEGIN; INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES('concurrent','s',3,3,'{\\\"role\\\":\\\"user\\\"}'); INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES('concurrent-p','concurrent','s',3,3,'{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"committed\\\"}'); COMMIT"); Atomics.store(flags,1,1); Atomics.notify(flags,1); db.close();`,
    { eval: true, workerData: { path: f.dbPath, shared } },
  );
  try {
    await once(worker, 'message');
    readSnapshot(f.dbPath, (db) => {
      assert.equal(db.prepare('SELECT count(*) AS n FROM message').get()?.n, 0);
      Atomics.store(flags, 0, 1);
      Atomics.notify(flags, 0);
      assert.notEqual(Atomics.wait(flags, 1, 0, 5000), 'timed-out');
      assert.equal(db.prepare('SELECT count(*) AS n FROM message').get()?.n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM part').get()?.n, 0);
    });
    await once(worker, 'exit');
    const beforeDb = await readFile(f.dbPath);
    const beforeWal = await readFile(f.dbPath + '-wal');
    const beforeStat = await stat(f.dbPath);
    const schemaBefore = f.writer.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    const detail = createZCodeStore(f.dbPath).read('s');
    assert.equal(detail.messages[0].text, 'committed');
    assert.deepEqual(await readFile(f.dbPath), beforeDb);
    assert.deepEqual(await readFile(f.dbPath + '-wal'), beforeWal);
    assert.equal((await stat(f.dbPath)).mtimeMs, beforeStat.mtimeMs);
    assert.deepEqual(
      f.writer.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),
      schemaBefore,
    );
    assert.throws(
      () =>
        readSnapshot(f.dbPath, (db) =>
          db.exec("INSERT INTO todo VALUES('s','no','pending','low',0,0,0)"),
        ),
      code('database_unavailable'),
    );
  } finally {
    await worker.terminate();
    await f.close();
  }
});

test('watching WAL hints observes committed facts, ignores other session/no-op noise, and stops cleanly', async () => {
  const f = await sqliteFixture();
  let stop: (() => void) | undefined;
  try {
    f.session('other');
    const changes: string[] = [];
    stop = await observeZCodeStore(f.dbPath, (change) => changes.push(change.nativeId));
    const original = createZCodeStore(f.dbPath).fingerprints().get('s');
    f.message('other-u', 'user', 0, 2, 'other');
    assert.equal(createZCodeStore(f.dbPath).fingerprints().get('s'), original);
    f.message('u', 'user', 0);
    f.part('p', 'u', 0, { type: 'text', text: 'new' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(changes.includes('s'));
    const count = changes.length;
    f.writer.exec('BEGIN; COMMIT');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(changes.length, count);
    stop();
    stop = undefined;
    f.writer.exec("UPDATE session SET time_updated=9999 WHERE id='s'");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(changes.length, count);
  } finally {
    stop?.();
    await f.close();
  }
});

test('unsafe links, corrupt databases and missing core schema fail explicitly; absent DB stays readable as empty catalog', async () => {
  const f = await sqliteFixture();
  try {
    const linked = join(f.root, 'linked.sqlite');
    await symlink(f.dbPath, linked);
    assert.throws(() => createZCodeStore(linked).list(), code('database_unsafe'));
    const corrupt = join(f.root, 'corrupt.sqlite');
    await writeFile(corrupt, 'not sqlite');
    assert.throws(() => createZCodeStore(corrupt).list(), code('schema_unsupported'));
    f.writer.exec('DROP TABLE todo');
    assert.throws(() => createZCodeStore(f.dbPath).list(), code('schema_unsupported'));
    const absent = createZCodeStore(join(f.root, 'absent.sqlite'));
    assert.deepEqual(absent.list(), []);
    assert.throws(() => absent.lookup('s'), code('session_not_found'));
  } finally {
    await f.close();
  }
});

test('malformed JSON, cross-session orphans and bounded row budgets never yield partial history', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0);
    f.part('p', 'u', 0, { type: 'text', text: 'ok', sessionID: 'other' });
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), code('history_corrupt'));
    f.writer.exec("UPDATE part SET data='not JSON' WHERE id='p'");
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), code('history_corrupt'));
    // A valid foreign key can still violate session ownership. Keep SQLite integrity enabled.
    f.session('other');
    f.message('missing', 'assistant', 0, 1000, 'other');
    f.writer.exec(
      'DELETE FROM part; INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(\'orphan\',\'missing\',\'s\',1,1,\'{"type":"text","text":"bad"}\')',
    );
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), code('history_corrupt'));
    f.writer.exec(
      "DELETE FROM part; WITH RECURSIVE x(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM x WHERE i<10001) INSERT INTO message(id,session_id,time_created,time_updated,data) SELECT 'm'||i,'s',i,i,'{\"role\":\"user\"}' FROM x",
    );
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), code('read_budget_exceeded'));
  } finally {
    await f.close();
  }
});

test('oversized native JSON is rejected before SQLite JSON materialization', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0);
    f.writer
      .prepare(
        'INSERT INTO part(id,message_id,session_id,sequence,time_created,time_updated,data) VALUES(?,?,?,?,?,?,CAST(zeroblob(?) AS TEXT))',
      )
      .run('oversized', 'u', 's', 0, 1, 1, 64 * 1024 * 1024 + 1);
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), { code: 'read_budget_exceeded' });
  } finally {
    await f.close();
  }
});

test('foreign tool aliases cannot replace native call identity or duration facts', async () => {
  const f = await sqliteFixture();
  try {
    f.message('u', 'user', 0);
    f.part('tool', 'u', 0, {
      type: 'tool',
      tool: 'read',
      callID: 'native-call',
      callId: 'foreign-call',
      state: { status: 'completed', startedAt: 0, completedAt: 999, time: { start: 10, end: 20 } },
    });
    const tool = createZCodeStore(f.dbPath).read('s').messages[0].presentation;
    assert.equal(tool?.kind, 'tool');
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.callId, 'native-call');
    assert.equal(tool.durationMs, 10);
    f.writer
      .prepare("UPDATE part SET data = json_remove(data, '$.callID') WHERE id = 'tool'")
      .run();
    assert.throws(() => createZCodeStore(f.dbPath).read('s'), { code: 'history_corrupt' });
  } finally {
    await f.close();
  }
});

test('SQLite keeps completed AskUserQuestion answers inline even when tool bodies are deferred', async (t) => {
  const f = await sqliteFixture();
  t.after(() => f.close());
  f.message('u', 'user', 0);
  f.message('a', 'assistant', 1);
  const input = {
    questions: [
      { question: 'Where?', options: [{ label: 'Home', value: 'home_id' }] },
      { question: 'Notes?' },
    ],
  };
  const notes = 'x'.repeat(33000);
  const output = JSON.stringify({ answers: { 'Where?': ['home_id'], 'Notes?': notes } });
  for (const [index, [status, value]] of [
    ['completed', output],
    ['completed', 'User declined'],
    ['completed', 'unrecognized'],
    ['completed', 'User has answered your questions: "Where?"="home_id", "Notes?"="incomplete'],
    ['running', output],
    ['error', output],
  ].entries()) {
    f.part('p' + index, 'a', index, {
      type: 'tool',
      tool: 'AskUserQuestion',
      callID: 'call' + index,
      state: {
        status,
        input,
        output: value,
        time: { start: 1000, end: 2800 },
        error: status === 'error' ? 'failed' : undefined,
      },
    });
  }
  const source = createZCodeStore(f.dbPath);
  const page = source.read('s', { toolBodies: 'on-demand' });
  const [answered, skipped, ...tools] = page.messages.map((m) => m.presentation);
  assert.equal(page.messages[0].completedAt, new Date(2800).toISOString());
  assert.deepEqual(answered, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Where?', answers: ['Home'] },
      { question: 'Notes?', answers: [notes] },
    ],
  });
  assert.deepEqual(source.read('s').messages[0].presentation, answered);
  assert.deepEqual(skipped, {
    kind: 'questions',
    status: 'skipped',
    items: input.questions.map(({ question }) => ({ question, answers: [], skipped: true })),
  });
  assert.ok(tools.every((tool) => tool?.kind === 'tool' && tool.bodyRef));
});

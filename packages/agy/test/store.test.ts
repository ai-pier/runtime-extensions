import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyToolBodyMode,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
  closeSummaryDatabases,
  extractUserInput,
  listActiveChildSummaries,
  listChildSummaryState,
  listStoredSessions,
  lookupStoredSession,
  mergeSnapshots,
  normalizeTimestamp,
  observeSnapshot,
  paginateSnapshot,
  parseWorkspaceCwd,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  slicePrefixSnapshot,
} from '../src/store.ts';

import './message-cases.ts';
import './progress-cases.ts';

function createSummaryDb(profile: string) {
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
  `);
  return db;
}

test('SQLite summary reader decodes workspace URIs, annotations, timestamps, and filters subagents and other surfaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-store-db-'));
  const profile = join(root, 'antigravity-cli');
  await mkdir(profile, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const db = createSummaryDb(profile);
  const insert = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    '11111111-1111-1111-1111-111111111111',
    '',
    'First prompt preview',
    4,
    '2026-12-14 03:51:42.082518586+00:00',
    '["file:///tmp/project-alpha"]',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    0,
    0,
    'antigravity-cli',
  );
  insert.run(
    '22222222-2222-2222-2222-222222222222',
    'DB Title',
    'Preview',
    2,
    '2026-12-14 04:10:08+00:00',
    '["file:///tmp/project-beta"]',
    'CASCADE_RUN_STATUS_RUNNING',
    '',
    1,
    0,
    'antigravity-cli',
  );
  // Child subagent, killed rows, and other-surface (Antigravity App) rows must be excluded.
  insert.run(
    '33333333-3333-3333-3333-333333333333',
    'Subagent',
    'Subagent',
    2,
    '2026-12-14 05:00:00+00:00',
    '["file:///tmp/project-alpha"]',
    'CASCADE_RUN_STATUS_IDLE',
    '11111111-1111-1111-1111-111111111111',
    0,
    0,
    'antigravity-cli',
  );
  insert.run(
    '44444444-4444-4444-4444-444444444444',
    'Killed',
    'Killed',
    2,
    '2026-12-14 05:00:00+00:00',
    '["file:///tmp/project-alpha"]',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    0,
    1,
    'antigravity-cli',
  );
  insert.run(
    '55555555-5555-5555-5555-555555555555',
    'Antigravity App Chat',
    'App Chat',
    2,
    '2026-12-14 06:00:00+00:00',
    '["file:///tmp/project-alpha"]',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    0,
    0,
    'antigravity',
  );
  db.close();

  await mkdir(join(profile, 'annotations'), { recursive: true });
  await writeFile(
    join(profile, 'annotations', '22222222-2222-2222-2222-222222222222.pbtxt'),
    'title:"Renamed In Annotation"\n',
  );

  const list = await listStoredSessions(profile);
  assert.ok(list);
  assert.equal(list.length, 2);
  assert.equal(list[0].nativeId, '22222222-2222-2222-2222-222222222222');
  assert.equal(list[0].title, 'Renamed In Annotation');
  assert.equal(list[0].cwd, '/tmp/project-beta');
  assert.equal(list[0].notFullyIdle, true);

  assert.equal(list[1].nativeId, '11111111-1111-1111-1111-111111111111');
  assert.equal(list[1].title, 'First prompt preview');
  assert.equal(list[1].cwd, '/tmp/project-alpha');
  assert.equal(list[1].updatedAt, '2026-12-14T03:51:42.082Z');

  const single = await lookupStoredSession(profile, '11111111-1111-1111-1111-111111111111');
  assert.deepEqual(single, list[1]);
  assert.equal(
    await lookupStoredSession(profile, '33333333-3333-3333-3333-333333333333'),
    undefined,
  );
  assert.equal(
    await lookupStoredSession(profile, '55555555-5555-5555-5555-555555555555'),
    undefined,
  );
  assert.equal(
    normalizeTimestamp('2026-12-14 03:51:42.082518586+00:00'),
    '2026-12-14T03:51:42.082Z',
  );
  assert.equal(parseWorkspaceCwd('["file:///tmp/hello%20world"]'), '/tmp/hello world');
});

test('summary SQLite handle cache is bounded and closes evicted profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-summary-lru-'));
  try {
    const profiles: string[] = [];
    for (let index = 0; index < 18; index += 1) {
      const profile = join(root, `profile-${index}`);
      profiles.push(profile);
      await mkdir(profile, { recursive: true });
      const db = createSummaryDb(profile);
      db.close();
    }

    const originalClose = DatabaseSync.prototype.close;
    let closeCalls = 0;
    DatabaseSync.prototype.close = function (this: DatabaseSync) {
      closeCalls += 1;
      return originalClose.call(this);
    };
    try {
      for (const profile of profiles) {
        assert.deepEqual(await listActiveChildSummaries(profile), []);
      }
      assert.ok(closeCalls >= 2, `expected LRU evictions to close handles, got ${closeCalls}`);
    } finally {
      DatabaseSync.prototype.close = originalClose;
    }

    // An evicted path is still readable; the cache reopens it from disk.
    assert.deepEqual(await listActiveChildSummaries(profiles[0]!), []);
    closeSummaryDatabases();
  } finally {
    closeSummaryDatabases();
    await rm(root, { recursive: true, force: true });
  }
});

test('transcript_full.jsonl parses multi-turn history, tools, pagination, on-demand bodies, and confined images', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-store-tf-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  const uploadDir = join(profile, 'brain', sid, '.user_uploaded');
  await mkdir(logsDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });

  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const uploadedPath = join(uploadDir, 'shot.png');
  await writeFile(uploadedPath, pngBytes);
  const outsidePath = join(profile, 'secret.png');
  await writeFile(outsidePath, pngBytes);

  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-14T05:00:00Z',
      content:
        '<USER_REQUEST>\nCheck files and echo\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-14.\n</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-14T05:00:01Z',
      model: 'gemini-4-neon-high',
      thinking: 'Need to inspect and run command.',
      tool_calls: [
        { name: 'read_file', args: { Path: '/tmp/a.ts' } },
        { name: 'run_command', args: { CommandLine: 'echo hi', toolSummary: 'Echo hi' } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-14T05:00:02Z',
      content: 'Created At: 2026-12-14\nCompleted At: 2026-12-14\nexport const a = 1;',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 0,
      created_at: '2026-12-14T05:00:03Z',
      content:
        'Created At: 2026-12-14\nCompleted At: 2026-12-14\nCommand exited with code 0.\n\nCommand output:\nhi\n',
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-14T05:00:04Z',
      model: 'gemini-4-neon-high',
      content: 'Done first turn.',
    }),
    JSON.stringify({
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-14T05:01:00Z',
      content: `<USER_REQUEST>\nCheck this screenshot\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- ${uploadedPath}\n- ${outsidePath}\n</ADDITIONAL_METADATA>`,
    }),
    JSON.stringify({
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-14T05:01:02Z',
      model: 'gemini-4-hydrogen-low',
      content: 'Looks red.',
    }),
    '{"step_index":7,"truncated', // Tolerate incomplete trailing line being flushed.
  ];
  await writeFile(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

  const [snapshot, concurrent] = await Promise.all([
    readTranscriptSnapshot(profile, sid),
    readTranscriptSnapshot(profile, sid),
  ]);
  assert.ok(snapshot);
  assert.equal(snapshot, concurrent);
  assert.equal(snapshot.lastReplyModel, 'gemini-4-hydrogen-low');
  assert.equal(snapshot.ranges.length, 2);
  assert.equal(snapshot.ranges[0].id, 'turn-0');
  assert.equal(snapshot.ranges[1].id, 'turn-5');

  // Verify parsed tools and reasoning in turn 0
  const turn0Msgs = snapshot.messages.slice(snapshot.ranges[0].start, snapshot.ranges[0].end);
  assert.equal(turn0Msgs[0].role, 'user');
  assert.equal(turn0Msgs[0].text, 'Check files and echo');
  assert.equal(turn0Msgs[1].presentation?.kind, 'reasoning');
  assert.equal(turn0Msgs[2].presentation?.kind, 'tool');
  if (turn0Msgs[2].presentation?.kind === 'tool') {
    assert.equal(turn0Msgs[2].presentation.actionKind, 'read');
    assert.equal(turn0Msgs[2].presentation.readPath, '/tmp/a.ts');
  }
  assert.equal(turn0Msgs[3].presentation?.kind, 'tool');
  if (turn0Msgs[3].presentation?.kind === 'tool') {
    assert.equal(turn0Msgs[3].presentation.actionKind, 'command');
    assert.equal(turn0Msgs[3].presentation.command?.text, 'echo hi');
    assert.equal(turn0Msgs[3].presentation.exitCode, 0);
  }
  assert.equal(turn0Msgs[4].sourceMessageId, 'step-4');

  // On-demand tool body deferral and revision check
  const compact = applyToolBodyMode(turn0Msgs, snapshot.toolBodies, 'on-demand');
  const toolPres = compact[3].presentation;
  assert.equal(toolPres?.kind, 'tool');
  assert.ok(toolPres && toolPres.kind === 'tool' && toolPres.bodyRef);
  const bodyRef = toolPres.bodyRef;
  assert.equal(toolPres.output, undefined);
  const loadedBody = resolveStoredToolBody({ nativeId: sid, cwd: '/tmp' }, snapshot, bodyRef);
  assert.equal(loadedBody.body.command?.text, 'echo hi');
  assert.match(String(loadedBody.body.output), /hi/);
  assert.throws(
    () =>
      resolveStoredToolBody({ nativeId: sid, cwd: '/tmp' }, snapshot, {
        ...bodyRef,
        revision: 'stale',
      }),
    { code: 'tool_body_changed', status: 409 },
  );

  // Bounded pagination & cursor validation
  const recent = paginateSnapshot(sid, snapshot, 1);
  assert.equal(recent.turns?.length, 1);
  assert.equal(recent.turns?.[0].id, 'turn-5');
  assert.ok(recent.history?.before);
  const older = buildHistoryPage({ nativeId: sid, cwd: '/tmp' }, snapshot, {
    turns: 1,
    before: recent.history.before,
  });
  assert.equal(older.turns?.length, 1);
  assert.equal(older.turns?.[0].id, 'turn-0');
  assert.equal(older.history?.before, undefined);

  assert.throws(() => paginateSnapshot(sid, snapshot, 1, 'other-session.turn-5.abc'), {
    code: 'invalid_request',
    status: 400,
  });
  assert.throws(() => paginateSnapshot(sid, snapshot, 1, `${sid}.turn-5.wrong`), {
    code: 'history_changed',
    status: 409,
  });

  // Incremental observation checkpointing
  const obs1 = observeSnapshot(snapshot, { changedTurns: [], rewritten: false });
  assert.equal(obs1.observation.turns.length, 2);
  assert.equal(obs1.observation.readTurns.length, 2);
  const obs2 = observeSnapshot(snapshot, {
    checkpoint: obs1.observation.turns,
    changedTurns: [],
    rewritten: false,
  });
  // Only the trailing turn is re-read when earlier turns match checkpoint.
  assert.deepEqual(obs2.observation.readTurns, ['turn-5']);

  // Confined image reads: uploaded image succeeds, outside-brain path is rejected!
  const imageAttachments = snapshot.messages.filter(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.equal(imageAttachments.length, 2);
  const allowedKey =
    imageAttachments[0].presentation?.kind === 'attachment'
      ? imageAttachments[0].presentation.imageKey!
      : '';
  const blockedKey =
    imageAttachments[1].presentation?.kind === 'attachment'
      ? imageAttachments[1].presentation.imageKey!
      : '';
  const bytes = await readStoredImage(profile, sid, snapshot, allowedKey);
  assert.deepEqual(Buffer.from(bytes), pngBytes);
  await assert.rejects(() => readStoredImage(profile, sid, snapshot, blockedKey), {
    code: 'image_unavailable',
    status: 404,
  });

  // Verify extractUserInput strips wrapper cleanly
  const extracted = extractUserInput('<USER_REQUEST>\nhello\n</USER_REQUEST>');
  assert.equal(extracted.text, 'hello');
  assert.deepEqual(extracted.uploadedImages, []);
});

test('slicePrefixSnapshot and mergeSnapshots preserve inherited turns, tool bodies, images, and pagination across forked transcripts', async () => {
  const pngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const replayed = buildSnapshotFromAcpUpdates('fork-1', [
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Original turn' },
    },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: pngB64 },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-orig',
      name: 'run_command',
      kind: 'execute',
      title: 'echo orig',
      status: 'completed',
      rawInput: { CommandLine: 'echo orig' },
      rawOutput: 'orig\n',
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'step-1',
      content: { type: 'text', text: 'Original reply' },
    },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Post-fork turn' },
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'step-3',
      content: { type: 'text', text: 'Post-fork reply' },
    },
  ]);

  const localTail = buildSnapshotFromRows(
    'fork-1',
    [
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:00:00Z',
        content: '<USER_REQUEST>\nPost-fork turn\n</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:02Z',
        model: 'gemini-4-hydrogen-low',
        content: 'Post-fork reply',
      },
    ],
    'tail-rev',
    256,
  );
  assert.equal(localTail.firstStepIndex, 2);

  const prefix = slicePrefixSnapshot(replayed, replayed.ranges.length - localTail.ranges.length);
  assert.equal(prefix.ranges.length, 1);
  assert.equal(prefix.ranges[0].id, 'inherited-0');

  const merged = mergeSnapshots(prefix, localTail);
  assert.equal(merged.firstStepIndex, 0);
  assert.equal(merged.lastReplyModel, 'gemini-4-hydrogen-low');
  assert.equal(merged.ranges.length, 2);
  assert.equal(merged.ranges[0].id, 'inherited-0');
  assert.equal(merged.ranges[1].id, 'turn-2');
  assert.ok(merged.messages.some((m) => m.role === 'user' && m.text === 'Original turn'));
  assert.ok(merged.messages.some((m) => m.role === 'assistant' && m.text === 'Original reply'));
  assert.ok(merged.messages.some((m) => m.role === 'assistant' && m.text === 'Post-fork reply'));

  // Inherited tool body and base64 image survive slicing and merging.
  const compact = applyToolBodyMode(merged.messages, merged.toolBodies, 'on-demand');
  const inheritedTool = compact.find((m) => m.presentation?.kind === 'tool');
  assert.ok(inheritedTool?.presentation?.kind === 'tool' && inheritedTool.presentation.bodyRef);
  const body = resolveStoredToolBody(
    { nativeId: 'fork-1', cwd: '/tmp' },
    merged,
    inheritedTool.presentation.bodyRef,
  );
  assert.equal(body.body.output, 'orig\n');

  const imgMsg = merged.messages.find(
    (m) => m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(imgMsg?.presentation?.kind === 'attachment' && imgMsg.presentation.imageKey);
  const imgBytes = await readStoredImage('/tmp', 'fork-1', merged, imgMsg.presentation.imageKey);
  assert.deepEqual(Buffer.from(imgBytes), Buffer.from(pngB64, 'base64'));

  // Pagination chains cleanly from post-fork turn back to inherited turn.
  const latest = paginateSnapshot('fork-1', merged, 1);
  assert.equal(latest.turns?.[0].id, 'turn-2');
  assert.ok(latest.history?.before);
  const older = paginateSnapshot('fork-1', merged, 1, latest.history.before);
  assert.equal(older.turns?.[0].id, 'inherited-0');
  assert.equal(older.history?.before, undefined);
});

test('child summary index caches unchanged WAL/DELETE snapshots and invalidates immediately on commit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agy-child-index-'));
  const profile = join(root, 'antigravity');
  await mkdir(profile, { recursive: true });
  t.after(() => {
    closeSummaryDatabases();
    return rm(root, { recursive: true, force: true });
  });

  const parent = '11111111-1111-1111-1111-111111111111';
  const child = '22222222-2222-2222-2222-222222222222';
  const db = createSummaryDb(profile);
  db.exec('PRAGMA journal_mode=WAL;');
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, parent_conversation_id, not_fully_idle, killed, app_data_dir)
     VALUES (?, 'Sub', 'Sub', 1, '2026-12-20 00:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING', ?, 1, 0, 'antigravity')`,
  ).run(child, parent);

  const first = await listChildSummaryState(profile, parent);
  assert.equal(first.dbAvailable, true);
  assert.deepEqual(
    first.active.map((item) => item.id),
    [child],
  );
  // Mutating returned collections must never pollute the cached index.
  first.active.length = 0;
  first.inactiveIds.add('polluted');

  const second = await listChildSummaryState(profile, parent);
  assert.deepEqual(
    second.active.map((item) => item.id),
    [child],
  );
  assert.equal(second.inactiveIds.has('polluted'), false);

  // Concurrent WAL commit immediately invalidates via PRAGMA data_version.
  db.prepare(
    `UPDATE conversation_summaries
     SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0
     WHERE conversation_id = ?`,
  ).run(child);
  db.close();

  const third = await listChildSummaryState(profile, parent);
  assert.equal(third.active.length, 0);
  assert.equal(third.inactiveIds.has(child), true);
  assert.deepEqual(await listActiveChildSummaries(profile, parent), []);
});

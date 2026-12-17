import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { selectExchanges } from '@ai-pier/core/timeline';
import {
  alignActiveTurnRanges,
  applyToolBodyMode,
  assignTurnInputSourceMessageId,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
  extractUserInput,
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
import { parseModelsFromAcp, parseModelsFromCli, resolveAcpSelection } from '../src/protocol.ts';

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

  const snapshot = await readTranscriptSnapshot(profile, sid);
  assert.ok(snapshot);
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

test('ACP replay updates and model parsers normalize protocol structures', () => {
  const snap = buildSnapshotFromAcpUpdates('sess-1', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Write ' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'file' } },
    {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'step-1',
      content: { type: 'text', text: 'Planning edit...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      name: 'write_file',
      kind: 'edit',
      title: 'File a.txt',
      status: 'in_progress',
      rawInput: { Path: '/tmp/a.txt', Content: 'hello' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'diff', path: '/tmp/a.txt', oldText: '', newText: 'hello' }],
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'step-3',
      content: { type: 'text', text: 'Wrote a.txt' },
    },
  ]);

  assert.equal(snap.ranges.length, 1);
  assert.equal(snap.messages[0].text, 'Write file');
  assert.equal(snap.messages[1].presentation?.kind, 'reasoning');
  assert.equal(snap.messages[2].presentation?.kind, 'tool');
  if (snap.messages[2].presentation?.kind === 'tool') {
    assert.equal(snap.messages[2].presentation.status, 'completed');
    assert.equal(snap.messages[2].presentation.changes?.[0].after, 'hello');
  }
  assert.equal(snap.messages[3].text, 'Wrote a.txt');
  assert.equal(snap.messages[3].sourceMessageId, 'step-3');

  const cliModels = parseModelsFromCli(
    [
      'Fetching available models...',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    ].join('\n'),
    'gemini-4-neon-xhigh',
  );
  assert.equal(cliModels.models.length, 2);
  assert.equal(cliModels.models[0].id, 'gemini-4-neon');
  assert.deepEqual(
    cliModels.models[0].efforts.map((e) => e.id),
    ['low', 'high', 'xhigh'],
  );
  assert.deepEqual(cliModels.current, { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(cliModels.models[1].efforts.length, 0);

  const acpModels = parseModelsFromAcp({
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      ],
    },
    modes: { currentModeId: 'accept-edits', availableModes: [] },
    configOptions: [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      {
        id: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  });
  assert.deepEqual(acpModels.current, {
    model: 'gemini-4-neon',
    effort: 'high',
    permissionMode: 'accept-edits',
  });
  assert.deepEqual(resolveAcpSelection(acpModels, { model: 'gemini-4-neon-low' }), {
    model: 'gemini-4-neon',
    effort: 'low',
  });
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

test('buildSnapshotFromRows aligns sourceMessageId across user text and uploaded images, supports reqId rewrite, and preserves multi-final_answer phases', () => {
  const snapshot = buildSnapshotFromRows(
    'sess-align',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:00:00Z',
        content:
          '<USER_REQUEST>\nCompare both screenshots\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- /tmp/a.png\n- /tmp/b.png\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:01Z',
        content: 'Inspecting first...',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.png' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T01:00:02Z',
        content: 'ok',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:03Z',
        content: 'First finding complete.',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:04Z',
        content: 'Double-checking second image...',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/b.png' } }],
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T01:00:05Z',
        content: 'ok',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:06Z',
        content: 'Final summary complete.',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:01:00Z',
        content:
          '<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- /tmp/c.png\n- /tmp/d.png\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:01:02Z',
        content: 'Got both images.',
      },
    ],
    'rev-align',
    512,
  );

  // Turn 0 user text + 2 uploaded images all share sourceMessageId 'step-0' and form ONE exchange.
  const turn0Users = snapshot.messages.filter((m) => m.turnId === 'turn-0' && m.role === 'user');
  assert.equal(turn0Users.length, 3);
  assert.deepEqual(
    turn0Users.map((m) => m.sourceMessageId),
    ['step-0', 'step-0', 'step-0'],
  );

  // Turn 7 image-only with 2 images share 'step-7' and also stay in ONE exchange.
  const turn7Users = snapshot.messages.filter((m) => m.turnId === 'turn-7' && m.role === 'user');
  assert.equal(turn7Users.length, 2);
  assert.deepEqual(
    turn7Users.map((m) => m.sourceMessageId),
    ['step-7', 'step-7'],
  );

  const exchanges = selectExchanges(snapshot.messages);
  // Turn 0 has 2 final_answer replies so v0.11 timeline splits it into 2 exchanges
  // (prompt stays unified on exchanges[0] with all 3 user items; exchanges[1] carries the second final answer);
  // Turn 7 forms exchanges[2] with both uploaded images unified in its prompt.
  assert.equal(exchanges.length, 3);
  assert.equal(exchanges[0].prompt.length, 3);
  assert.equal(exchanges[0].answer[0]?.text, 'First finding complete.');
  assert.equal(exchanges[1].prompt.length, 0);
  assert.equal(exchanges[1].answer[0]?.text, 'Final summary complete.');
  assert.equal(exchanges[2].prompt.length, 2);
  assert.equal(exchanges[2].answer[0]?.text, 'Got both images.');

  // Assistant phases in turn 0 distinguish pre-tool commentary from multi-segment final answers.
  const turn0Assistants = snapshot.messages.filter(
    (m) => m.turnId === 'turn-0' && m.role === 'assistant' && !m.presentation,
  );
  assert.deepEqual(
    turn0Assistants.map((m) => [m.text, m.phase]),
    [
      ['Inspecting first...', 'commentary'],
      ['First finding complete.', 'final_answer'],
      ['Double-checking second image...', 'commentary'],
      ['Final summary complete.', 'final_answer'],
    ],
  );

  // assignTurnInputSourceMessageId rewrites all contiguous initial input blocks without touching a steered user entry.
  const rewritten = [...snapshot.messages];
  const steered = {
    id: 'turn-0/steered',
    turnId: 'turn-0',
    sourceMessageId: 'step-99',
    nativeType: 'userMessage',
    role: 'user' as const,
    text: 'Steer right after images',
  };
  rewritten.splice(3, 0, steered);
  assignTurnInputSourceMessageId(rewritten, { start: 0, end: 5 }, 'req-123');
  assert.deepEqual(
    rewritten.slice(0, 4).map((m) => m.sourceMessageId),
    ['req-123', 'req-123', 'req-123', 'step-99'],
  );
  assert.equal(selectExchanges(rewritten.slice(0, 4)).length, 2);
  assert.equal(selectExchanges(rewritten.slice(0, 3)).length, 1);
});

test('buildSnapshotFromAcpUpdates distinguishes pre-tool commentary from final_answer and aligns user text+image sourceMessageId', () => {
  const pngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const snap = buildSnapshotFromAcpUpdates('sess-acp-phase', [
    // Turn 0: user text + image, two commentary steps before tools (with thought between), final answer, plus late tool_call_update.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Inspect repo' } },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: pngB64 },
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Checking package.json first.' },
    },
    {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 't1',
      content: { type: 'text', text: 'Reading file...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      name: 'read_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: { Path: '/tmp/package.json' },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      rawOutput: '{}',
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'Now running tests.' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c2',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'npm test' },
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm3',
      content: { type: 'text', text: 'Everything passed.' },
    },
    // Late status update for earlier tool call c2 must not downgrade m3.
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c2',
      status: 'completed',
      rawOutput: 'ok',
    },
    // Turn 1: pure text answer (no tool calls) -> final_answer.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Thanks!' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm4',
      content: { type: 'text', text: 'You are welcome!' },
    },
    // Turn 2: commentary followed by tool call with no closing text -> remains commentary.
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run deploy' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm5',
      content: { type: 'text', text: 'Starting deploy...' },
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c3',
      name: 'run_command',
      kind: 'execute',
      status: 'cancelled',
      rawInput: { CommandLine: 'deploy' },
    },
  ]);

  assert.equal(snap.ranges.length, 3);
  const turn0Users = snap.messages.filter((m) => m.turnId === 'turn-0' && m.role === 'user');
  assert.deepEqual(
    turn0Users.map((m) => m.sourceMessageId),
    ['turn-0-user', 'turn-0-user'],
  );

  const exchanges = selectExchanges(snap.messages);
  assert.equal(exchanges.length, 3);
  assert.equal(exchanges[0].prompt.length, 2);
  assert.equal(exchanges[0].answer.length, 1);
  assert.equal(exchanges[0].answer[0].text, 'Everything passed.');

  const assistantPhases = snap.messages
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => [m.turnId, m.text, m.phase]);
  assert.deepEqual(assistantPhases, [
    ['turn-0', 'Checking package.json first.', 'commentary'],
    ['turn-0', 'Now running tests.', 'commentary'],
    ['turn-0', 'Everything passed.', 'final_answer'],
    ['turn-1', 'You are welcome!', 'final_answer'],
    ['turn-2', 'Starting deploy...', 'commentary'],
  ]);
});

test('buildSnapshotFromRows normalizes update_steps to plan, omits toolBodies, and preserves failed/empty calls as tool', () => {
  const snapshot = buildSnapshotFromRows(
    'sess-plan-rows',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T02:00:00Z',
        content: '<USER_REQUEST>\nShip steps support\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:00:01Z',
        content: 'Starting plan.',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Read files', status: 'done' },
                { text: 'Edit adapter', status: 'inProgress' },
                { content: 'Run checks', status: 'todo' },
                { step: 'Skip optional', status: 'skipped' },
                { title: 'Broken probe', status: 'failed' },
                { title: 'Aborted check', status: 'canceled' },
                { title: '   ', status: 'pending' },
              ],
            },
          },
          {
            name: 'default_api.update_steps',
            args: {
              steps: [{ title: 'Invalid call', status: 'pending' }],
            },
          },
          {
            name: 'update_steps',
            args: { steps: [] },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T02:00:02Z',
        content: 'OK',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-16T02:00:03Z',
        content: 'Encountered error: schema mismatch',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T02:00:04Z',
        content: 'OK',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:00:05Z',
        content: 'Finished.',
      },
    ],
    'rev-plan',
    512,
  );

  const planMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-0');
  assert.ok(planMsg);
  assert.equal(planMsg.role, 'assistant');
  assert.equal(planMsg.nativeType, 'plan');
  assert.equal(planMsg.text, '');
  assert.equal(planMsg.at, '2026-12-16T02:00:01.000Z');
  assert.equal(planMsg.completedAt, '2026-12-16T02:00:02.000Z');
  assert.deepEqual(planMsg.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Read files', status: 'completed' },
      { text: 'Edit adapter', status: 'in_progress' },
      { text: 'Run checks', status: 'pending' },
      { text: 'Skip optional', status: 'skipped' },
      { text: 'Broken probe', status: 'failed' },
      { text: 'Aborted check', status: 'cancelled' },
    ],
  });
  assert.equal(snapshot.toolBodies.has('turn-0/step-1-tool-0'), false);

  // Failed update_steps must remain a failed tool with toolBody for debugging.
  const failedMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-1');
  assert.ok(failedMsg);
  assert.equal(failedMsg.role, 'tool');
  assert.equal(failedMsg.presentation?.kind, 'tool');
  if (failedMsg.presentation?.kind === 'tool') {
    assert.equal(failedMsg.presentation.status, 'failed');
  }
  assert.equal(snapshot.toolBodies.has('turn-0/step-1-tool-1'), true);

  // Empty steps list must not emit an empty plan.
  const emptyMsg = snapshot.messages.find((m) => m.id === 'turn-0/step-1-tool-2');
  assert.equal(emptyMsg?.presentation?.kind, 'tool');

  // on-demand tool body mode keeps plan intact.
  const compact = applyToolBodyMode(snapshot.messages, snapshot.toolBodies, 'on-demand');
  assert.deepEqual(
    compact.find((m) => m.id === 'turn-0/step-1-tool-0')?.presentation,
    planMsg.presentation,
  );
});

test('buildSnapshotFromAcpUpdates normalizes update_steps in place, cleans toolBodies, handles failure revert, and fixes ACP plan text', () => {
  const snap = buildSnapshotFromAcpUpdates('sess-acp-plan', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Plan work' } },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Updating checklist.' },
    },
    // First frame arrives without rawInput -> temporarily occupies toolBodies.
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-1',
      title: 'update_steps',
      status: 'pending',
    },
    // Second frame supplies rawInput -> upgrades in place to plan and deletes placeholder toolBody.
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-1',
      status: 'completed',
      rawInput: {
        steps: [
          { title: 'Inspect', status: 'done' },
          { title: 'Verify', status: 'in_progress' },
        ],
      },
      rawOutput: 'OK',
    },
    // Optimistic plan that later fails on tool_call_update -> reverts in place to failed tool.
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-fail',
      name: 'default_api.update_steps',
      status: 'in_progress',
      rawInput: {
        steps: [{ title: 'Should revert', status: 'pending' }],
      },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-fail',
      status: 'failed',
      rawOutput: 'Validation failed',
    },
    // Native ACP plan event must have empty text and normalized statuses.
    {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Step A', status: 'done' },
        { content: 'Step B', status: 'inProgress' },
        { content: 'Step C', status: 'canceled' },
      ],
    },
    {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'All done.' },
    },
  ]);

  const upgraded = snap.messages.find((m) => m.id === 'turn-0/steps-1');
  assert.ok(upgraded);
  assert.equal(upgraded.role, 'assistant');
  assert.equal(upgraded.nativeType, 'plan');
  assert.equal(upgraded.text, '');
  assert.deepEqual(upgraded.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Inspect', status: 'completed' },
      { text: 'Verify', status: 'in_progress' },
    ],
  });
  assert.equal(snap.toolBodies.has('turn-0/steps-1'), false);

  const reverted = snap.messages.find((m) => m.id === 'turn-0/steps-fail');
  assert.ok(reverted);
  assert.equal(reverted.role, 'tool');
  assert.equal(reverted.presentation?.kind, 'tool');
  if (reverted.presentation?.kind === 'tool') {
    assert.equal(reverted.presentation.status, 'failed');
    assert.equal(reverted.presentation.output, 'Validation failed');
  }
  assert.equal(snap.toolBodies.has('turn-0/steps-fail'), true);

  const acpPlan = snap.messages.find((m) => m.id === 'turn-0/plan-6');
  assert.ok(acpPlan);
  assert.equal(acpPlan.role, 'assistant');
  assert.equal(acpPlan.nativeType, 'plan');
  assert.equal(acpPlan.text, '');
  assert.deepEqual(acpPlan.presentation, {
    kind: 'plan',
    steps: [
      { text: 'Step A', status: 'completed' },
      { text: 'Step B', status: 'in_progress' },
      { text: 'Step C', status: 'cancelled' },
    ],
  });

  // Pre-plan commentary stays commentary; post-plan reply stays final_answer.
  const assistantPhases = snap.messages
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => [m.text, m.phase]);
  assert.deepEqual(assistantPhases, [
    ['Updating checklist.', 'commentary'],
    ['All done.', 'final_answer'],
  ]);

  // Cancelled/interrupted update_steps tool call stays a tool (distinct from a cancelled step inside a valid plan).
  const cancelledAcp = buildSnapshotFromAcpUpdates('sess-acp-cancel', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Cancel call' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-cancel',
      name: 'update_steps',
      status: 'in_progress',
      rawInput: { steps: [{ title: 'Never applied', status: 'pending' }] },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-cancel',
      status: 'cancelled',
    },
  ]);
  const cancelledAcpMsg = cancelledAcp.messages.find((m) => m.id === 'turn-0/steps-cancel');
  assert.equal(cancelledAcpMsg?.presentation?.kind, 'tool');
  if (cancelledAcpMsg?.presentation?.kind === 'tool') {
    assert.equal(cancelledAcpMsg.presentation.status, 'interrupted');
  }
  assert.equal(cancelledAcp.toolBodies.has('turn-0/steps-cancel'), true);

  const cancelledRows = buildSnapshotFromRows(
    'sess-rows-cancel',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T02:10:00Z',
        content: '<USER_REQUEST>\nCancel call\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T02:10:01Z',
        tool_calls: [
          { name: 'update_steps', args: { steps: [{ title: 'Aborted call', status: 'pending' }] } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'CANCELLED',
        created_at: '2026-12-16T02:10:02Z',
        content: 'Cancelled',
      },
    ],
    'rev-cancel',
    128,
  );
  const cancelledRowMsg = cancelledRows.messages.find((m) => m.id === 'turn-0/step-1-tool-0');
  assert.equal(cancelledRowMsg?.presentation?.kind, 'tool');
  if (cancelledRowMsg?.presentation?.kind === 'tool') {
    assert.equal(cancelledRowMsg.presentation.status, 'interrupted');
  }
});

test('buildSnapshotFromRows settles background GENERIC RUNNING rows, merges mixed tool statuses deterministically, and aligns running activity immutably', () => {
  const settled = buildSnapshotFromRows(
    'sess-bg',
    [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:38:22Z',
        content: '<USER_REQUEST>\nRun background work\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:38:23Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T14:38:24Z',
        content: 'Tool is running as a background task',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'COMPLETED',
        created_at: '2026-12-17T14:39:00Z',
        content: 'Done.',
      },
      // Turn 2 ends on a running background tool, then a new USER_INPUT supersedes it.
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:40:00Z',
        content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T14:40:01Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T14:40:02Z',
        content: 'Building in background',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-17T14:41:00Z',
        content: '<USER_REQUEST>\nThird turn\n</USER_REQUEST>',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'SUCCESS',
        created_at: '2026-12-17T14:41:05Z',
        content: 'All set.',
      },
    ],
    'rev-bg',
    512,
  );
  assert.deepEqual(
    settled.ranges.map((r) => [r.id, r.status]),
    [
      ['turn-0', 'completed'],
      ['turn-4', 'completed'],
      ['turn-7', 'completed'],
    ],
  );

  // alignActiveTurnRanges returns a new running range with distinct revision without mutating cached snapshot.
  const aligned = alignActiveTurnRanges(settled, { state: 'running' });
  assert.equal(aligned.ranges.at(-1)?.status, 'running');
  assert.notEqual(aligned.ranges.at(-1)?.revision, settled.ranges.at(-1)?.revision);
  assert.equal(settled.ranges.at(-1)?.status, 'completed');
  assert.equal(alignActiveTurnRanges(settled, { state: 'idle' }), settled);

  // Mixed RUNNING + CANCELLED in the same PLANNER_RESPONSE batch must resolve identically to interrupted
  // regardless of tool order, and stay interrupted even after a subsequent USER_INPUT.
  for (const pair of [
    ['RUNNING', 'CANCELLED'],
    ['CANCELLED', 'RUNNING'],
  ] as const) {
    const mixed = buildSnapshotFromRows(
      'sess-mixed-' + pair.join('-'),
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-17T15:00:00Z',
          content: '<USER_REQUEST>\nMixed batch\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T15:00:01Z',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'cmd-a' } },
            { name: 'run_command', args: { CommandLine: 'cmd-b' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: pair[0],
          created_at: '2026-12-17T15:00:02Z',
          content: 'out-a',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: pair[1],
          created_at: '2026-12-17T15:00:03Z',
          content: 'out-b',
        },
        {
          step_index: 4,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-17T15:01:00Z',
          content: '<USER_REQUEST>\nNext turn\n</USER_REQUEST>',
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T15:01:05Z',
          content: 'Recovered.',
        },
      ],
      'rev-mixed',
      256,
    );
    assert.deepEqual(
      mixed.ranges.map((r) => [r.id, r.status]),
      [
        ['turn-0', 'interrupted'],
        ['turn-4', 'completed'],
      ],
      `order ${pair.join(' -> ')} must yield identical interrupted status`,
    );
  }
});

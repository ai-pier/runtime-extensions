import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFile, chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { listClaudeSessions } from '../src/history.ts';
import { createClaudeCompatibleAdapter } from '../src/index.ts';
import {
  clearClaudeWaitCache,
  getClaudeWaitCacheStats,
  readCatalogWaitItems,
  readWaitItems,
  type ClaudeWaitFile,
} from '../src/wait-reader.ts';

const at = '2026-12-18T10:00:00.000Z';
const later = '2026-12-18T10:01:00.000Z';

async function waitFileFor(path: string): Promise<ClaudeWaitFile> {
  const info = await stat(path, { bigint: true });
  return {
    path,
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    revision: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
  };
}

async function setupAdapterSession(t: test.TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const profile = join(root, 'profile');
  const work = join(root, 'work');
  const nativeId = randomUUID();
  const project = join(profile, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(() => {
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfigDir;
  });

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: 'claude',
    env: process.env,
    permissionMode: 'manual',
    extraArgs: [],
    inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
  });
  t.after(() => adapter.close?.());
  return { work, nativeId, file: join(project, `${nativeId}.jsonl`), adapter };
}

test('Claude adapter projects idle parent plus background waits in list, lookup and detail', async (t) => {
  const { work, nativeId, file, adapter } = await setupAdapterSession(t, 'pier-claude-wait-');
  const rows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Review the patch in the background' },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_adapter_agent',
            name: 'Agent',
            input: { description: 'Review the patch', run_in_background: true },
          },
        ],
      },
    },
  ];
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const listed = await adapter.list();
  const row = listed.find((session) => session.nativeId === nativeId);
  assert.ok(row);
  assert.equal(row?.activity?.state, 'idle');
  assert.deepEqual(row?.activity?.waiting, [
    { kind: 'subagent', count: 1, id: 'toolu_adapter_agent', label: 'Review the patch', since: at },
  ]);

  const lookup = await adapter.lookup(nativeId);
  assert.equal(lookup.activity?.state, 'idle');
  assert.equal(lookup.activity?.waiting?.[0]?.id, 'toolu_adapter_agent');

  const detail = await adapter.read(nativeId);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.session.activity?.waiting?.[0]?.label, 'Review the patch');
});

test('concurrent sibling-branch Agent tool_results and sidechain rows never create ghost waits across list, lookup, read, and readObserved', async (t) => {
  const { work, nativeId, file, adapter } = await setupAdapterSession(
    t,
    'pier-claude-sibling-wait-',
  );

  // Mirror real Claude-compatible branching: 3 concurrent Agent calls (u43 -> u44 -> u45),
  // whose tool_results complete out-of-order pointing at their respective tool_use parents
  // (u46 -> u43, u50 -> u45, u54 -> u44). getSessionMessages() follows only one leaf chain
  // and drops sibling branches, whereas the raw JSONL wait reader sees all main rows.
  const u0 = randomUUID();
  const u43 = randomUUID();
  const u44 = randomUUID();
  const u45 = randomUUID();
  const u46 = randomUUID();
  const u50 = randomUUID();
  const u54 = randomUUID();
  const uFinal = randomUUID();
  const uSidechain = randomUUID();

  const baseMeta = { cwd: work, sessionId: nativeId, isSidechain: false };
  const rows = [
    {
      ...baseMeta,
      type: 'user',
      uuid: u0,
      parentUuid: null,
      timestamp: at,
      message: { role: 'user', content: 'Run three parallel agents' },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u43,
      parentUuid: u0,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a1', name: 'Agent', input: { description: 'A1' } },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u44,
      parentUuid: u43,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a2', name: 'Agent', input: { description: 'A2' } },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: u45,
      parentUuid: u44,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          { type: 'tool_use', id: 'toolu_a3', name: 'Agent', input: { description: 'A3' } },
        ],
      },
    },
    // Sidechain open Agent call must be ignored and never leak into parent waits.
    {
      cwd: work,
      sessionId: nativeId,
      isSidechain: true,
      type: 'assistant',
      uuid: uSidechain,
      parentUuid: u43,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_sidechain',
            name: 'Agent',
            input: { description: 'Nested sidechain agent', run_in_background: true },
          },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u46,
      parentUuid: u43,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-1' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a1', content: 'A1 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u50,
      parentUuid: u45,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-3' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a3', content: 'A3 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: u54,
      parentUuid: u44,
      timestamp: later,
      toolUseResult: { status: 'completed', agentId: 'agent-2' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_a2', content: 'A2 done' }],
      },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: uFinal,
      parentUuid: u54,
      timestamp: later,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'All three agents finished.' }],
      },
    },
  ];

  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const listed = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const lookup = await adapter.lookup(nativeId);
  const detail = await adapter.read(nativeId);
  const observed = await adapter.readObserved!(nativeId, { changedTurns: [], rewritten: false });

  assert.deepEqual(listed?.activity, { state: 'idle' });
  assert.deepEqual(lookup.activity, { state: 'idle' });
  assert.deepEqual(detail.session.activity, { state: 'idle' });
  assert.deepEqual(observed.detail.session.activity, { state: 'idle' });
});

test('waits and queue-operation task-notifications located >128KiB before EOF stay 100% consistent across list, lookup, read, and readObserved', async (t) => {
  const { work, nativeId, file, adapter } = await setupAdapterSession(t, 'pier-claude-head-wait-');

  const u1 = randomUUID();
  const a1 = randomUUID();
  const r1 = randomUUID();
  let parent = r1;
  const baseMeta = { cwd: work, sessionId: nativeId, isSidechain: false };
  const initialRows: Array<Record<string, unknown>> = [
    {
      ...baseMeta,
      type: 'user',
      uuid: u1,
      parentUuid: null,
      timestamp: at,
      message: { role: 'user', content: 'Launch long background subagent' },
    },
    {
      ...baseMeta,
      type: 'assistant',
      uuid: a1,
      parentUuid: u1,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_early_async',
            name: 'Agent',
            input: { description: 'Early background audit', run_in_background: true },
          },
        ],
      },
    },
    {
      ...baseMeta,
      type: 'user',
      uuid: r1,
      parentUuid: a1,
      timestamp: at,
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'agent-early-99' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_early_async', content: 'launched' }],
      },
    },
  ];

  // Push >160 KiB of conversation after the launch so it is strictly beyond the old 128 KiB tail window.
  for (let i = 0; i < 8; i++) {
    const uid = randomUUID();
    initialRows.push({
      ...baseMeta,
      type: 'assistant',
      uuid: uid,
      parentUuid: parent,
      timestamp: at,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `padding-${i}-` + 'x'.repeat(22_000) }],
      },
    });
    parent = uid;
  }

  await writeFile(file, initialRows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const openList = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const openLookup = await adapter.lookup(nativeId);
  const openRead = await adapter.read(nativeId);
  const openObserved = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  const expectedOpen = {
    state: 'idle' as const,
    waiting: [
      {
        kind: 'subagent' as const,
        count: 1,
        id: 'agent-early-99',
        label: 'Early background audit',
        since: at,
      },
    ],
  };
  assert.deepEqual(openList?.activity, expectedOpen);
  assert.deepEqual(openLookup.activity, expectedOpen);
  assert.deepEqual(openRead.session.activity, expectedOpen);
  assert.deepEqual(openObserved.detail.session.activity, expectedOpen);

  const tailRows: Array<Record<string, unknown>> = [
    {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: later,
      content: `<task-notification>
        <task-id>agent-early-99</task-id>
        <tool-use-id>toolu_early_async</tool-use-id>
        <status>completed</status>
      </task-notification>`,
    },
  ];
  for (let i = 0; i < 8; i++) {
    const uid = randomUUID();
    tailRows.push({
      ...baseMeta,
      type: 'assistant',
      uuid: uid,
      parentUuid: parent,
      timestamp: later,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `after-${i}-` + 'y'.repeat(22_000) }],
      },
    });
    parent = uid;
  }
  await appendFile(file, tailRows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const closedList = (await adapter.list()).find((session) => session.nativeId === nativeId);
  const closedLookup = await adapter.lookup(nativeId);
  const closedRead = await adapter.read(nativeId);
  const closedObserved = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  assert.deepEqual(closedList?.activity, { state: 'idle' });
  assert.deepEqual(closedLookup.activity, { state: 'idle' });
  assert.deepEqual(closedRead.session.activity, { state: 'idle' });
  assert.deepEqual(closedObserved.detail.session.activity, { state: 'idle' });
});

test('wait-reader never skips \\uXXXX-escaped JSONL rows across cold and incremental reads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-unicode-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  clearClaudeWaitCache();

  const file = join(dir, 'escaped.jsonl');
  // Escaped `"type":"\u0074ool_use"` and `"subtype":"\u0074ask_started"` must not bypass ASCII pre-filter.
  const escapedStart =
    `{"type":"assistant","timestamp":"${at}","message":{"role":"assistant","content":[` +
    `{"type":"\\u0074ool_use","id":"toolu_esc","name":"Agent","input":{"description":"Escaped agent"}}]}}` +
    `\n{"type":"system","subtype":"\\u0074ask_started","timestamp":"${at}","task_id":"task-esc","task_type":"local_bash","description":"Escaped shell"}\n`;
  await writeFile(file, escapedStart);

  const open = await readWaitItems(await waitFileFor(file));
  assert.deepEqual(
    open.map((item) => item.id),
    ['toolu_esc', 'task-esc'],
  );

  // Escaped `"type":"\u0074ool_result"` and `"subtype":"\u0074ask_notification"` close both incrementally.
  const escapedClose =
    `{"type":"user","timestamp":"${later}","message":{"role":"user","content":[` +
    `{"type":"\\u0074ool_result","tool_use_id":"toolu_esc","content":"done"}]}}` +
    `\n{"type":"system","subtype":"\\u0074ask_notification","timestamp":"${later}","task_id":"task-esc","status":"completed"}\n`;
  await appendFile(file, escapedClose);

  assert.deepEqual(await readWaitItems(await waitFileFor(file)), []);
  assert.equal(getClaudeWaitCacheStats().incrementalReads, 1);
});

test('wait-reader runs a cold full scan on same-inode same-length in-place middle overwrite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-inplace-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  clearClaudeWaitCache();

  const file = join(dir, 'inplace.jsonl');
  const head = JSON.stringify({ type: 'user', pad: 'H'.repeat(80) });
  const tail = JSON.stringify({ type: 'user', pad: 'T'.repeat(80) });
  const middleOpen = JSON.stringify({
    type: 'system',
    subtype: 'task_started',
    timestamp: at,
    task_id: 'task-aaaa',
    task_type: 'local_bash',
    description: 'Alpha job',
  });
  const middleChanged = JSON.stringify({
    type: 'system',
    subtype: 'task_started',
    timestamp: at,
    task_id: 'task-bbbb',
    task_type: 'local_bash',
    description: 'Bravo job',
  });
  assert.equal(Buffer.byteLength(middleOpen), Buffer.byteLength(middleChanged));

  await writeFile(file, `${head}\n${middleOpen}\n${tail}\n`);
  await utimes(file, 1_797_000_000, 1_797_000_000);
  const firstMeta = await waitFileFor(file);
  assert.deepEqual(
    (await readWaitItems(firstMeta)).map((w) => w.id),
    ['task-aaaa'],
  );

  // Overwrite in-place with identical inode, byte size, head 64B, and tail 64B, changing only mtime + middle.
  await writeFile(file, `${head}\n${middleChanged}\n${tail}\n`);
  await utimes(file, 1_797_000_100, 1_797_000_100);
  const secondMeta = await waitFileFor(file);
  assert.equal(secondMeta.ino, firstMeta.ino);
  assert.equal(secondMeta.size, firstMeta.size);
  assert.notEqual(secondMeta.revision, firstMeta.revision);

  const afterOverwrite = await readWaitItems(secondMeta);
  assert.deepEqual(
    afterOverwrite.map((w) => w.id),
    ['task-bbbb'],
  );
  const s = getClaudeWaitCacheStats();
  assert.equal(s.fullReads, 2);
  assert.equal(s.incrementalReads, 0);

  // Same-inode middle equal-length overwrite FOLLOWED BY an appended line (identical head & tail 64B
  // of prior prefix while size grows) must fail SHA-256 prefix check and fall back to cold full scan.
  const appended = JSON.stringify({ type: 'user', pad: 'A'.repeat(20) });
  await writeFile(file, `${head}\n${middleOpen}\n${tail}\n${appended}\n`);
  const thirdMeta = await waitFileFor(file);
  assert.equal(thirdMeta.ino, secondMeta.ino);
  assert.ok(thirdMeta.size > secondMeta.size);
  assert.deepEqual(
    (await readWaitItems(thirdMeta)).map((w) => w.id),
    ['task-aaaa'],
  );
  const s3 = getClaudeWaitCacheStats();
  assert.equal(s3.fullReads, 3);
  assert.equal(s3.incrementalReads, 0);
});

test('wait-reader isolates malformed lines with diagnostics by default and rejects {bad} in strict mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-corrupt-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  clearClaudeWaitCache();

  const file = join(dir, 'corrupt.jsonl');
  const startRow = JSON.stringify({
    type: 'system',
    subtype: 'task_started',
    timestamp: at,
    task_id: 'task-live-1',
    task_type: 'local_bash',
    description: 'Live job',
  });
  await writeFile(file, `${startRow}\n`);
  const cleanMeta = await waitFileFor(file);
  assert.deepEqual(
    (await readWaitItems(cleanMeta, Date.now(), { strict: true })).map((w) => w.id),
    ['task-live-1'],
  );

  // Strict mode rejects both `{bad` and `{bad}` (even without wait keywords) without polluting cached scanner.
  const closeRow = JSON.stringify({
    type: 'system',
    subtype: 'task_notification',
    timestamp: later,
    task_id: 'task-live-1',
    status: 'completed',
  });
  await appendFile(file, `${closeRow}\n{bad}\n{"type":"user","text":"after damage"}\n`);
  const corruptMeta = await waitFileFor(file);
  await assert.rejects(readWaitItems(corruptMeta, Date.now(), { strict: true }), (err: unknown) => {
    assert.ok(err instanceof PierError);
    assert.equal(err.code, 'source_unavailable');
    assert.equal(err.status, 502);
    return true;
  });
  assert.deepEqual(
    (await readWaitItems(cleanMeta, Date.now(), { strict: true })).map((w) => w.id),
    ['task-live-1'],
  );

  // Default tolerant wait projection never throws on malformed lines and publishes diagnostics.
  const events: Array<{ stage?: string; code?: string }> = [];
  const onEvent = (message: unknown) => events.push(message as { stage?: string; code?: string });
  subscribe('ai-pier.claude.history', onEvent);
  t.after(() => unsubscribe('ai-pier.claude.history', onEvent));

  const badLineFile = join(dir, 'tolerant.jsonl');
  await writeFile(badLineFile, `{bad\n${startRow}\n`);
  assert.deepEqual(
    (await readWaitItems(await waitFileFor(badLineFile))).map((w) => w.id),
    ['task-live-1'],
  );
  assert.ok(events.some((e) => e.stage === 'wait-scan' && e.code === 'malformed_line'));

  // Unterminated trailing partial line is tolerated and recovers cleanly when completed.
  const partialFile = join(dir, 'partial.jsonl');
  await writeFile(partialFile, `${startRow}\n{"type":"system","subtype":"task_notif`);
  assert.deepEqual(
    (await readWaitItems(await waitFileFor(partialFile))).map((w) => w.id),
    ['task-live-1'],
  );
  await appendFile(
    partialFile,
    `ication","timestamp":"${later}","task_id":"task-live-1","status":"completed"}\n`,
  );
  assert.deepEqual(await readWaitItems(await waitFileFor(partialFile)), []);
});

test('wait-reader scans multi-chunk >6 MiB single lines in O(L) without breaking incremental appends', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-bigline-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  clearClaudeWaitCache();

  const file = join(dir, 'bigline.jsonl');
  const hugeLine = JSON.stringify({
    type: 'user',
    timestamp: at,
    message: { role: 'user', content: 'x'.repeat(6 * 1024 * 1024 + 512) },
  });
  const startRow = JSON.stringify({
    type: 'system',
    subtype: 'task_started',
    timestamp: at,
    task_id: 'task-after-huge',
    task_type: 'local_bash',
    description: 'Post huge line job',
  });
  await writeFile(file, `${hugeLine}\n${startRow}\n`);

  const open = await readWaitItems(await waitFileFor(file));
  assert.deepEqual(
    open.map((w) => w.id),
    ['task-after-huge'],
  );

  const closeRow = JSON.stringify({
    type: 'system',
    subtype: 'task_notification',
    timestamp: later,
    task_id: 'task-after-huge',
    status: 'completed',
  });
  await appendFile(file, `${closeRow}\n`);
  assert.deepEqual(await readWaitItems(await waitFileFor(file)), []);
  assert.equal(getClaudeWaitCacheStats().incrementalReads, 1);
});

test('compatible adapter readWaitItems shares worker cache, isolates vanished files, and supports custom XML prompt tags while rejecting empty stubs', async (t) => {
  const { work, nativeId, file, adapter } = await setupAdapterSession(
    t,
    'pier-claude-parity-compat-',
  );
  const project = join(file, '..');
  const tagId = randomUUID();
  const stubId = randomUUID();
  const spaceTitleId = randomUUID();
  const tagFile = join(project, `${tagId}.jsonl`);
  const stubFile = join(project, `${stubId}.jsonl`);
  const spaceTitleFile = join(project, `${spaceTitleId}.jsonl`);

  const baseRows = [
    {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: { role: 'user', content: 'Primary wait session' },
    },
    {
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: nativeId,
      message: {
        role: 'assistant',
        model: 'fixture-model',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_batch_wait',
            name: 'Agent',
            input: { description: 'Batch wait check', run_in_background: true },
          },
        ],
      },
    },
  ];
  await writeFile(file, baseRows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  // Session starting with a custom XML prompt tag (skipped by SDK getSessionInfo regex)
  await writeFile(
    tagFile,
    [
      {
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: at,
        cwd: work,
        sessionId: tagId,
        message: { role: 'user', content: '<custom-context>Execute scoped task</custom-context>' },
      },
      {
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: later,
        cwd: work,
        sessionId: tagId,
        message: {
          role: 'assistant',
          model: 'fixture-model',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Done.' }],
        },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );

  // Empty stub with only file-history-snapshot + local-command-caveat must remain 404
  await writeFile(
    stubFile,
    [
      { type: 'file-history-snapshot', messageId: randomUUID(), snapshot: {} },
      {
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: at,
        cwd: work,
        sessionId: stubId,
        message: {
          role: 'user',
          content: '<local-command-caveat>Caveat only</local-command-caveat>',
        },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );

  // Title whose 120th code point is a space must be trimmed cleanly
  const promptWithSpaceAt120 = 'a'.repeat(119) + ' trailing words after boundary';
  await writeFile(
    spaceTitleFile,
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: at,
      cwd: work,
      sessionId: spaceTitleId,
      message: { role: 'user', content: promptWithSpaceAt120 },
    }) + '\n',
  );

  const waitFile = await waitFileFor(file);
  const vanishedFile: ClaudeWaitFile = {
    path: join(project, `${randomUUID()}.jsonl`),
    dev: 0n,
    ino: 0n,
    size: 1n,
    revision: '0:0:1:0:0',
  };
  const batch = await adapter.readWaitItems([waitFile, vanishedFile]);
  assert.equal(batch.get(file)?.[0]?.id, 'toolu_batch_wait');
  assert.equal(batch.has(vanishedFile.path), false);

  const tagLookup = await adapter.lookup(tagId);
  assert.equal(tagLookup.title, '<custom-context>Execute scoped task</custom-context>');
  const tagDetail = await adapter.read(tagId);
  assert.equal(tagDetail.session.title, tagLookup.title);

  await assert.rejects(() => adapter.lookup(stubId), { code: 'session_not_found' });
  await assert.rejects(() => adapter.read(stubId), { code: 'session_not_found' });

  const spaceLookup = await adapter.lookup(spaceTitleId);
  assert.equal(spaceLookup.title, 'a'.repeat(119));
  assert.equal(spaceLookup.title.endsWith(' '), false);
});

test('catalog read past its wait budget lists every session, keeps last known waits, and finishes scans once', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-wait-budget-'));
  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  const deferred: number[] = [];
  const failures: { code: string; sessionId?: string }[] = [];
  const onDiagnostic = (event: unknown) => {
    const { code, sessions, sessionId } = event as {
      code?: string;
      sessions?: number;
      sessionId?: string;
    };
    if (code === 'deferred' && sessions) deferred.push(sessions);
    if (code === 'EACCES') failures.push({ code, sessionId });
  };
  subscribe('ai-pier.claude.history', onDiagnostic);
  t.after(async () => {
    unsubscribe('ai-pier.claude.history', onDiagnostic);
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfigDir;
    await rm(profile, { recursive: true, force: true });
  });
  clearClaudeWaitCache();

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const row = (sessionId: string, type: 'user' | 'assistant', content: unknown) =>
    JSON.stringify({
      sessionId,
      cwd: profile,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: null,
      type,
      uuid: randomUUID(),
      message: { role: type, content },
    }) + '\n';
  const agentCall = (sessionId: string, toolId: string) =>
    row(sessionId, 'assistant', [
      {
        type: 'tool_use',
        id: toolId,
        name: 'Agent',
        input: { description: 'Background worker', run_in_background: true },
      },
    ]);
  const ids = Array.from({ length: 40 }, () => randomUUID());
  for (const id of ids)
    await writeFile(
      join(project, `${id}.jsonl`),
      row(id, 'user', 'hello') + agentCall(id, 'toolu_' + id),
    );
  const waitIds = async (waitBudgetMs?: number) => {
    const { sessions } = await listClaudeSessions(profile, { waitBudgetMs });
    return new Map(
      sessions.map(({ nativeId, waitItems }) => [nativeId, waitItems?.map(({ id }) => id) ?? []]),
    );
  };
  const settled = async (fullReads: number, incrementalReads: number) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const stats = getClaudeWaitCacheStats();
      if (stats.fullReads >= fullReads && stats.incrementalReads >= incrementalReads) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // One more read must find nothing left to scan.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { fullReads: full, incrementalReads: incremental } = getClaudeWaitCacheStats();
    assert.deepEqual({ full, incremental }, { full: fullReads, incremental: incrementalReads });
  };

  // An exhausted budget still returns the whole catalog, and repeated reads do not queue more scans.
  const [cold] = await Promise.all([waitIds(0), waitIds(0), waitIds(0)]);
  assert.equal(cold.size, ids.length);
  assert.ok(deferred.length > 0);
  await settled(ids.length, 0);
  const warm = await waitIds(0);
  for (const id of ids) assert.deepEqual(warm.get(id), ['toolu_' + id]);

  // An append past the budget reports the last known waits until its scan lands.
  const [live] = ids;
  await appendFile(join(project, `${live}.jsonl`), agentCall(live, 'toolu_appended'));
  assert.deepEqual((await waitIds(0)).get(live), ['toolu_' + live]);
  await settled(ids.length, 1);
  assert.deepEqual((await waitIds(0)).get(live), ['toolu_' + live, 'toolu_appended']);

  // A scan nobody waits for still reports its failure.
  if (process.getuid?.() !== 0) {
    await chmod(join(project, `${live}.jsonl`), 0);
    clearClaudeWaitCache();
    const failed = readCatalogWaitItems(await waitFileFor(join(project, `${live}.jsonl`)), 0);
    assert.deepEqual(await failed, { items: [], deferred: true });
    for (let attempt = 0; attempt < 200 && !failures.length; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(failures, [{ code: 'EACCES', sessionId: live }]);
    await chmod(join(project, `${live}.jsonl`), 0o600);
  }

  // The default budget waits for ordinary scans.
  clearClaudeWaitCache();
  const complete = await waitIds();
  for (const id of ids) assert.ok(complete.get(id)?.includes('toolu_' + id));
});

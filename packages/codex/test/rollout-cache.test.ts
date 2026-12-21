import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LegacyHistory } from '../src/legacy.ts';
import { readPermissionModeFromFile } from '../src/legacy-permission.ts';
import { readPaginatedPlanHistory } from '../src/legacy-plan.ts';
import { readLegacyHistory } from '../src/legacy-reader.ts';
import { scanRolloutLinesReverse } from '../src/rollout-scan.ts';
import type { FullThread } from '../src/protocol.ts';

const t0 = '2026-01-02T03:04:05.000Z';
const t1 = '2026-01-02T03:04:06.000Z';
const t2 = '2026-01-02T03:04:07.000Z';
const row = (type: string, payload: unknown, timestamp = t0) =>
  JSON.stringify({ timestamp, type, payload });

function makeThread(
  id: string,
  path: string,
  historyMode: 'legacy' | 'paginated',
  turns: FullThread['turns'],
): FullThread {
  return {
    id,
    cwd: '/tmp',
    updatedAt: 0,
    preview: '',
    path,
    historyMode,
    status: { type: 'notLoaded' },
    turns,
  };
}

test('LegacyHistory incremental legacy cache matches full rescan across appends, partial lines, cross-boundary assistant pairing, and rewrites', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-legacy-cache-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-sample.jsonl');

  // Start with a turn that emits an assistant event right before the flush boundary,
  // plus ignored large records (mcp_tool_call_end / compacted / reasoning).
  const initialLines = [
    row('session_meta', { id: 'sample' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row('event_msg', { type: 'user_message', message: 'Hello' }),
    row('event_msg', { type: 'mcp_tool_call_end', result: 'x'.repeat(100_000) }),
    row('compacted', { message: 'y'.repeat(50_000) }),
    row('response_item', { type: 'reasoning', summary: ['thinking'] }),
    row('response_item', {
      type: 'function_call',
      call_id: 'call-1',
      name: 'shell',
      arguments: '{"cmd":"echo hi"}',
    }),
    row('event_msg', { type: 'agent_message', message: 'Working on it' }, t1),
  ];
  await writeFile(file, initialLines.join('\n') + '\n');

  const history = new LegacyHistory(home);
  const thread = makeThread('sample', file, 'legacy', [
    {
      id: 'turn-1',
      status: 'inProgress',
      items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] },
        { id: 'a1', type: 'agentMessage', text: 'Working on it' },
      ],
    },
  ]);

  const first = await history.project(thread);
  const firstCallItem = first.turns[0].items.find((i) => i.id === 'call-1');
  assert.ok(firstCallItem);
  assert.equal(firstCallItem.contentItems, undefined);
  assert.equal(first.turns[0].items.find((i) => i.id === 'a1')?.sourceMessageId, undefined);

  // Append a partial (unterminated) assistant response_item; must not advance or corrupt state.
  const assistantResp = row(
    'response_item',
    {
      type: 'message',
      id: 'msg-assistant-1',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'Working on it' }],
    },
    t1,
  );
  await appendFile(file, assistantResp.slice(0, 35));
  const duringPartial = await history.project(thread);
  assert.equal(duringPartial.turns[0].items.find((i) => i.id === 'a1')?.sourceMessageId, undefined);

  // Finish the assistant response_item AND append tool output + >2MiB ignored record + turn-2.
  const hugeIgnored = row('event_msg', { type: 'mcp_tool_call_end', blob: 'Z'.repeat(2_300_000) });
  const delta =
    assistantResp.slice(35) +
    '\n' +
    [
      row('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'done' }, t2),
      hugeIgnored,
      row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }, t2),
      row('event_msg', { type: 'task_started', turn_id: 'turn-2' }, t2),
      row('event_msg', { type: 'user_message', message: 'Next' }, t2),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-2',
        name: 'shell',
        arguments: '{"cmd":"pwd"}',
      }),
      row('response_item', { type: 'function_call_output', call_id: 'call-2', output: '/tmp' }, t2),
    ].join('\n') +
    '\n';
  await appendFile(file, delta);

  const thread2 = makeThread('sample', file, 'legacy', [
    thread.turns[0],
    {
      id: 'turn-2',
      status: 'completed',
      items: [{ id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'Next' }] }],
    },
  ]);
  const incremental = await history.project(thread2);
  const cold = await new LegacyHistory(home).project(thread2);
  assert.deepEqual(incremental, cold);
  // Copy-on-write: earlier returned item must not have been mutated in place.
  assert.equal(firstCallItem.contentItems, undefined);
  assert.equal(incremental.turns[0].items.find((i) => i.id === 'call-1')?.contentItems, 'done');
  assert.equal(
    incremental.turns[0].items.find((i) => i.id === 'a1')?.sourceMessageId,
    'msg-assistant-1',
  );
  assert.equal(incremental.turns[0].items.find((i) => i.id === 'a1')?.phase, 'commentary');

  // Same-inode rewrite changing only session_meta id (same length) must fail identity check.
  const fullContent =
    [
      ...initialLines,
      assistantResp,
      row('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'done' }, t2),
    ].join('\n') + '\n';
  await writeFile(file, fullContent);
  const afterTruncate = await history.project(thread);
  assert.deepEqual(afterTruncate, await new LegacyHistory(home).project(thread));

  await writeFile(file, fullContent.replace('"id":"sample"', '"id":"others"'));
  await assert.rejects(history.project(thread), { code: 'codex_identity' });

  // Longer in-place rewrite with modified header (same inode, larger size) must invalidate cache.
  const rewritten =
    [
      row('session_meta', { id: 'sample' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: 'Rewritten' }),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-rewritten',
        name: 'shell',
        arguments: '{"cmd":"ls"}',
      }),
      row(
        'response_item',
        { type: 'function_call_output', call_id: 'call-rewritten', output: 'A'.repeat(200_000) },
        t2,
      ),
    ].join('\n') + '\n';
  await writeFile(file, rewritten);
  const afterRewrite = await history.project(thread);
  assert.equal(
    afterRewrite.turns[0].items.some((i) => i.id === 'call-1'),
    false,
  );
  assert.equal(
    afterRewrite.turns[0].items.some((i) => i.id === 'call-rewritten'),
    true,
  );
});

test('LegacyHistory paginated plan cache handles fast no-plan path, mid-turn first plan upgrade, incremental plan updates, and rewrites', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-plan-cache-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-plans.jsonl');

  // 1. Cold file with an open turn, two chat items, and NO plan records.
  const initial =
    [
      row('session_meta', { id: 'plans' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      row('event_msg', { type: 'user_message', message: 'Build it' }),
      row('event_msg', { type: 'agent_message', message: 'Planning now' }),
      row('event_msg', { type: 'mcp_tool_call_end', payload: 'p'.repeat(64_000) }),
    ].join('\n') + '\n';
  await writeFile(file, initial);

  const history = new LegacyHistory(home);
  const thread = makeThread('plans', file, 'paginated', [
    {
      id: 'turn-1',
      status: 'inProgress',
      items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Build it' }] },
        { id: 'a1', type: 'agentMessage', text: 'Planning now' },
        { id: 'a2', type: 'agentMessage', text: 'After plan' },
      ],
    },
  ]);

  const noPlanCold = await history.project(thread);
  assert.deepEqual(
    noPlanCold.turns[0].items.map((i) => i.id),
    ['u1', 'a1', 'a2'],
  );

  // 2. Append another non-plan record -> stays on fast no-plan incremental path.
  await appendFile(file, row('event_msg', { type: 'token_count', total: 100 }) + '\n');
  const stillNoPlan = await history.project(thread);
  assert.deepEqual(
    stillNoPlan.turns[0].items.map((i) => i.id),
    ['u1', 'a1', 'a2'],
  );

  // 3. Append the FIRST update_plan mid-turn (after chatOffset=2!).
  // Must upgrade accurately so the plan appears AFTER a1 and BEFORE a2 (not at offset 0!).
  const planCallLine = row(
    'response_item',
    {
      type: 'function_call',
      call_id: 'plan-1',
      name: 'update_plan',
      arguments: JSON.stringify({ plan: [{ step: 'Step A', status: 'in_progress' }] }),
    },
    t1,
  );
  await appendFile(file, planCallLine.slice(0, 30));
  // Unterminated line must not appear yet.
  const partialPlan = await history.project(thread);
  assert.deepEqual(
    partialPlan.turns[0].items.map((i) => i.id),
    ['u1', 'a1', 'a2'],
  );

  await appendFile(file, planCallLine.slice(30) + '\n');
  const firstPlan = await history.project(thread);
  const coldFirstPlan = await new LegacyHistory(home).project(thread);
  assert.deepEqual(firstPlan, coldFirstPlan);
  assert.deepEqual(
    firstPlan.turns[0].items.map((i) => i.id),
    ['u1', 'a1', 'plan-1', 'a2'],
  );
  const firstPlanItem = firstPlan.turns[0].items.find((i) => i.id === 'plan-1');
  assert.ok(firstPlanItem);
  assert.equal(firstPlanItem.status, undefined);

  // 4. Append deduplicated plan_update + function_call_output + standalone plan_update incrementally.
  await appendFile(
    file,
    [
      row(
        'event_msg',
        { type: 'plan_update', plan: [{ step: 'Step A', status: 'in_progress' }] },
        t1,
      ),
      row(
        'response_item',
        { type: 'function_call_output', call_id: 'plan-1', output: 'Plan updated' },
        t2,
      ),
      row('event_msg', { type: 'agent_message', message: 'After plan' }, t2),
      row(
        'event_msg',
        { type: 'plan_update', plan: [{ step: 'Step A', status: 'completed' }] },
        t2,
      ),
    ].join('\n') + '\n',
  );
  const afterPlanUpdates = await history.project(thread);
  const coldAfterPlanUpdates = await new LegacyHistory(home).project(thread);
  assert.deepEqual(afterPlanUpdates, coldAfterPlanUpdates);
  // Copy-on-write check: earlier item ref must not be mutated.
  assert.equal(firstPlanItem.status, undefined);
  assert.equal(afterPlanUpdates.turns[0].items.find((i) => i.id === 'plan-1')?.status, 'completed');
  assert.deepEqual(
    afterPlanUpdates.turns[0].items.map((i) => i.id),
    ['u1', 'a1', 'plan-1', 'a2', 'plan-update-0'],
  );

  // 5. Same-inode rewrite with foreign session_meta id must reject with codex_identity.
  await writeFile(file, initial.replace('"id":"plans"', '"id":"other"'));
  await assert.rejects(history.project(thread), { code: 'codex_identity' });

  // 6. Activity-only file without session_meta returns empty plans across appends.
  const noMetaFile = join(home, 'sessions', 'rollout-nometa.jsonl');
  await writeFile(noMetaFile, row('event_msg', { type: 'task_started', turn_id: 't1' }) + '\n');
  const noMetaThread = makeThread('nometa', noMetaFile, 'paginated', thread.turns);
  assert.equal((await history.project(noMetaThread)).turns[0].items.length, 3);
  await appendFile(
    noMetaFile,
    row('event_msg', { type: 'plan_update', plan: [{ step: 'Ignored', status: 'pending' }] }) +
      '\n',
  );
  assert.equal((await history.project(noMetaThread)).turns[0].items.length, 3);
});

test('readPermissionMode reverse scan and LegacyHistory incremental cache handle distant turn_context, appends, and rewrites', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pier-codex-perm-cache-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'rollout-perm.jsonl');

  // Put turn_context > 350 KiB before EOF (beyond the 256 KiB initial reverse chunk).
  const initial =
    [
      row('session_meta', { id: 'perm' }),
      row('turn_context', {
        turn_id: 'turn-1',
        approval_policy: 'on-request',
        sandbox_policy: { type: 'read-only' },
      }),
      row('event_msg', { type: 'mcp_tool_call_end', blob: 'B'.repeat(380_000) }),
    ].join('\n') + '\n';
  await writeFile(file, initial);

  const history = new LegacyHistory(home);
  const thread = makeThread('perm', file, 'paginated', []);
  assert.equal(await readPermissionModeFromFile(file, Buffer.byteLength(initial)), 'read-only');
  assert.equal(await history.readPermissionMode(thread), 'read-only');

  // Append non-turn_context + partial unterminated turn_context -> retains 'read-only'.
  const nextTurnCtx = row('turn_context', {
    turn_id: 'turn-2',
    approval_policy: 'never',
    sandbox_policy: { type: 'danger-full-access' },
  });
  await appendFile(
    file,
    row('event_msg', { type: 'token_count', total: 42 }) + '\n' + nextTurnCtx.slice(0, 25),
  );
  assert.equal(await history.readPermissionMode(thread), 'read-only');

  // Complete the appended turn_context -> incremental update picks up 'full-access'.
  await appendFile(file, nextTurnCtx.slice(25) + '\n');
  assert.equal(await history.readPermissionMode(thread), 'full-access');

  // In-place rewrite reverting to ask-user -> invalidates cache and detects new mode.
  await writeFile(
    file,
    [
      row('session_meta', { id: 'perm' }),
      row('turn_context', {
        turn_id: 'turn-1',
        approval_policy: 'on-request',
        sandbox_policy: { type: 'workspace-write' },
      }),
    ].join('\n') + '\n',
  );
  assert.equal(await history.readPermissionMode(thread), 'ask-user');
});

test('scanRolloutLinesReverse handles multi-chunk lines, CRLF, empty lines, and huge unterminated EOF', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-codex-rev-scan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'rev.jsonl');
  const hugeLine = 'H'.repeat(2_400_000);
  const content =
    ['first', '', hugeLine, 'middle\r', '', 'last'].join('\n') + '\n' + 'T'.repeat(300_000);
  await writeFile(file, content);

  const handle = await open(file, 'r');
  const collected: string[] = [];
  let lastNewlineOffset = 0;
  try {
    const res = await scanRolloutLinesReverse(handle, Buffer.byteLength(content), (line) => {
      collected.push(line.toString('utf8'));
    });
    lastNewlineOffset = res.lastNewlineOffset;
  } finally {
    await handle.close();
  }
  assert.deepEqual(collected, ['last', '', 'middle', hugeLine, '', 'first']);
  assert.equal(lastNewlineOffset, Buffer.byteLength(content) - 300_000);

  // Cross-check standalone exports on an empty file.
  const emptyFile = join(dir, 'empty.jsonl');
  await writeFile(emptyFile, '');
  assert.equal((await readLegacyHistory(emptyFile, 'x', 0)).size, 0);
  assert.equal((await readPaginatedPlanHistory(emptyFile, 'x', 0)).size, 0);
});

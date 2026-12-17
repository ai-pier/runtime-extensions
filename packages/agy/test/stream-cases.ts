import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type LiveMessage, type NativeChange, type NativeStreamUpdate } from '@ai-pier/core';
import { canonicalMessage, projectLiveMessages } from '@ai-pier/core/live';
import { selectExchanges } from '@ai-pier/core/timeline';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels } from './cli-fixture.ts';

test('agy CLI aligns active/flushed text+image sourceMessageId and never hardcodes liveText phase to final_answer before tool calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-timeline-align-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  const pngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  let resolvePrompt!: (value: unknown) => void;

  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const observed: NativeChange[] = [];
  const stop = await adapter.observe!((hint) => observed.push(hint));
  t.after(stop);

  const reqId = randomUUID();
  await adapter.create!(
    work,
    'Analyze these two images',
    [
      { mediaType: 'image/png', data: pngB64 },
      { mediaType: 'image/png', data: pngB64 },
    ],
    undefined,
    { requestId: reqId },
  );

  // 1. While active before disk flush, text + both images share reqId and render as one exchange.
  const activeDetail = await adapter.read(sid);
  const activeUsers = activeDetail.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    activeUsers.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', reqId],
      ['userImage', reqId],
      ['userImage', reqId],
    ],
  );
  assert.equal(selectExchanges(activeDetail.messages).length, 1);
  assert.equal(selectExchanges(activeDetail.messages)[0].prompt.length, 3);
  const firstImgKey =
    activeUsers[1].presentation?.kind === 'attachment' ? activeUsers[1].presentation.imageKey : '';
  assert.ok(firstImgKey);
  assert.deepEqual(
    Buffer.from(await adapter.readImage!(sid, firstImgKey)),
    Buffer.from(pngB64, 'base64'),
  );

  // 2. Live ACP stream without onStream: commentary before tool_call flushes as commentary (not final_answer),
  // and post-tool text without messageId uses a separate itemId without hardcoding final_answer.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Let me inspect both images.' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-img',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/tmp/a.png' },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Both images are identical.' },
      },
    },
  });
  await delay(90);

  const liveTexts = observed.flatMap((c) => (c.liveText ? [c.liveText] : []));
  assert.equal(liveTexts.length, 2);
  assert.equal(liveTexts[0].text, 'Let me inspect both images.');
  assert.equal(liveTexts[0].phase, 'commentary');
  assert.equal(liveTexts[1].text, 'Both images are identical.');
  assert.equal(liveTexts[1].phase, undefined);
  assert.notEqual(liveTexts[0].itemId, liveTexts[1].itemId);

  // 3. After disk flush, submittedRequests updates text + all uploaded images to reqId so they stay one exchange.
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  const uploadDir = join(profile, 'brain', sid, '.user_uploaded');
  await mkdir(logsDir, { recursive: true });
  await mkdir(uploadDir, { recursive: true });
  const imgA = join(uploadDir, 'a.png');
  const imgB = join(uploadDir, 'b.png');
  await writeFile(imgA, Buffer.from(pngB64, 'base64'));
  await writeFile(imgB, Buffer.from(pngB64, 'base64'));
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-16T01:00:00Z',
        content: `<USER_REQUEST>\nAnalyze these two images\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- ${imgA}\n- ${imgB}\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-16T01:00:02Z',
        content: 'Both images are identical.',
      }),
    ].join('\n') + '\n',
  );
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);

  const flushedDetail = await adapter.read(sid);
  const flushedUsers = flushedDetail.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    flushedUsers.map((m) => [m.nativeType, m.sourceMessageId]),
    [
      ['userMessage', reqId],
      ['userImage', reqId],
      ['userImage', reqId],
    ],
  );
  assert.equal(selectExchanges(flushedDetail.messages).length, 1);
  assert.equal(selectExchanges(flushedDetail.messages)[0].prompt.length, 3);
  assert.equal(flushedDetail.messages.at(-1)?.phase, 'final_answer');
});

test('agy CLI aligns streamed assistant sourceMessageId with flushed transcript_full.jsonl across multi-round wakeups and retires live messages without duplicates', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-stream-reconcile-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = randomUUID();
  let resolvePrompt!: (value: unknown) => void;
  const { rpc, emit } = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolvePrompt = r;
      });
    }
    if (method === 'session/close') return {};
    throw new Error('Unexpected RPC method: ' + method);
  });

  let emitFileChange!: (change: NativeChange) => void;
  const adapter = createAgyAdapter({
    profile,
    rpc,
    watchFiles: true,
    observeFiles: async (_profile, publishChange) => {
      emitFileChange = publishChange;
      return () => {};
    },
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  const timeline: string[] = [];
  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((hint) => {
    observed.push(hint);
    timeline.push(`observe:${hint.scope}`);
  });
  t.after(stopObserve);

  const reqId = randomUUID();
  const liveRows = new Map<string, LiveMessage>();
  const streamEvents: NativeStreamUpdate[] = [];
  const streamErrors: unknown[] = [];
  function applyStreamUpdate(update: NativeStreamUpdate) {
    streamEvents.push(update);
    try {
      if (update.type === 'start') {
        assert.equal(
          liveRows.has(update.messageId),
          false,
          `stream messageId must be unique: ${update.messageId}`,
        );
        liveRows.set(update.messageId, {
          id: `live:${reqId}:${update.messageId}`,
          turnId: reqId,
          anchor: 'submission',
          text: update.text ?? '',
          at: new Date().toISOString(),
        });
      } else if (update.type === 'delta') {
        const row = liveRows.get(update.messageId);
        assert.ok(row && !row.sourceMessageId, `delta must target open stream ${update.messageId}`);
        row.text += update.text;
      } else if (update.type === 'complete') {
        const row = liveRows.get(update.messageId);
        assert.ok(
          row && !row.sourceMessageId,
          `complete must target open stream ${update.messageId}`,
        );
        row.sourceMessageId = update.sourceMessageId;
        timeline.push(`complete:${update.messageId}`);
      }
    } catch (error) {
      streamErrors.push(error);
    }
  }

  await adapter.create!(work, '排查飞书插件绑定失败', [], undefined, {
    requestId: reqId,
    onStream: (_id, update) => applyStreamUpdate(update),
  });

  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');

  const writeRows = async (rows: unknown[]) => {
    await writeFile(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  const userRow = {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-17T22:40:00Z',
    content: '<USER_REQUEST>\n排查飞书插件绑定失败\n</USER_REQUEST>',
  };

  // Round 1: commentary text + tool call -> commentary stream closes on tool_call.
  const commentaryText = '先运行全量单测和类型检查。';
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: commentaryText },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-test',
        name: 'run_command',
        kind: 'command',
        status: 'completed',
      },
    },
  });

  // Round 2 (exact screenshot scenario): assistant outputs progress text and pauses waiting for a
  // background review task with NO tool_call and NO end_turn yet; Agy CLI flushes PLANNER_RESPONSE to disk.
  const reviewProgressText =
    '全量单测 (14/14)、类型检查、格式检查及发布包声明严检均已通过（0 报错），正在进行第 2 轮审查复查。';
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: reviewProgressText.slice(0, 18) },
      },
    },
  });
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: reviewProgressText.slice(18) },
      },
    },
  });

  const round2Rows = [
    userRow,
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:05Z',
      content: commentaryText,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-17T22:40:15Z',
      content: 'ok',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:40:22Z',
      content: reviewProgressText,
    },
  ];
  await writeRows(round2Rows);
  timeline.length = 0;
  // Initial transcript_full.jsonl creation emits scope: 'session' from watch.ts ('add' event).
  emitFileChange({ nativeId: sid, scope: 'session' });

  // Wait for observeFiles handler to close the flushed open stream BEFORE publishing the change.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (timeline.includes('observe:session')) break;
    await delay(10);
  }
  assert.equal(liveRows.size, 2);
  for (const row of liveRows.values()) {
    assert.ok(row.sourceMessageId, 'flushed stream should be completed before read');
  }
  const completeIdx = timeline.findIndex((entry) => entry.startsWith('complete:'));
  const observeIdx = timeline.indexOf('observe:session');
  assert.ok(
    completeIdx >= 0 && observeIdx > completeIdx,
    `complete must fire before publish(change), got ${JSON.stringify(timeline)}`,
  );

  const midDetail = await adapter.read(sid);
  for (const row of liveRows.values()) {
    assert.equal(
      canonicalMessage(midDetail.messages, row),
      true,
      `expected canonical reconciliation for ${row.id}`,
    );
  }
  const projectedMid = projectLiveMessages(midDetail.messages, [...liveRows.values()]);
  assert.equal(
    projectedMid.filter((m) => m.provisional).length,
    0,
    'no provisional duplicate should remain once flushed to transcript_full.jsonl',
  );
  assert.deepEqual(
    projectedMid.filter((m) => m.role === 'assistant').map((m) => m.text),
    [commentaryText, reviewProgressText],
  );
  for (const [id, row] of [...liveRows]) {
    if (canonicalMessage(midDetail.messages, row)) liveRows.delete(id);
  }
  assert.equal(liveRows.size, 0);

  // Round 3 & 4: tool-less wakeup followed by an identical short reply ("好的。") twice in the same turn.
  // Monotonic matching must keep Round 4 provisional until its own disk row flushes (no cross-match to Round 3).
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '好的。' },
      },
    },
  });
  const round3Rows = [
    ...round2Rows,
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:00Z',
      content: '<SYSTEM_MESSAGE>wakeup 1</SYSTEM_MESSAGE>',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:41:05Z',
      content: '好的。',
    },
  ];
  await writeRows(round3Rows);
  timeline.length = 0;
  emitFileChange({ nativeId: sid, scope: 'messages' });
  const round3Deadline = Date.now() + 5_000;
  while (Date.now() < round3Deadline) {
    if (timeline.includes('observe:messages')) break;
    await delay(10);
  }
  const r3CompleteIdx = timeline.findIndex((entry) => entry.startsWith('complete:'));
  const r3ObserveIdx = timeline.indexOf('observe:messages');
  assert.ok(
    r3CompleteIdx >= 0 && r3ObserveIdx > r3CompleteIdx,
    `Round 3 flushed stream must close before publish(messages), got ${JSON.stringify(timeline)}`,
  );
  const round3Detail = await adapter.read(sid);
  for (const [id, row] of [...liveRows]) {
    assert.equal(canonicalMessage(round3Detail.messages, row), true);
    liveRows.delete(id);
  }

  // Round 4 streams the exact same text "好的。", NOT flushed to disk yet -> must stay open & provisional!
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '好的。' },
      },
    },
  });
  assert.equal(liveRows.size, 1);
  const round4Row = [...liveRows.values()][0];
  const beforeRound4Flush = await adapter.read(sid);
  assert.equal(
    round4Row.sourceMessageId,
    undefined,
    'unflushed identical text in Round 4 must NOT falsely match Round 3 disk message',
  );
  assert.equal(canonicalMessage(beforeRound4Flush.messages, round4Row), false);
  const projectedBeforeFlush = projectLiveMessages(beforeRound4Flush.messages, [round4Row]);
  assert.equal(projectedBeforeFlush.filter((m) => m.provisional).length, 1);

  // Now Round 4 flushes and turn finishes -> reconciles cleanly with zero duplicates!
  await writeRows([
    ...round3Rows,
    {
      step_index: 6,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T22:42:00Z',
      content: '<SYSTEM_MESSAGE>wakeup 2</SYSTEM_MESSAGE>',
    },
    {
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T22:42:05Z',
      content: '好的。',
    },
  ]);
  resolvePrompt({ stopReason: 'end_turn' });
  await delay(50);

  const finalDetail = await adapter.read(sid);
  assert.ok(round4Row.sourceMessageId);
  assert.equal(canonicalMessage(finalDetail.messages, round4Row), true);
  const projectedFinal = projectLiveMessages(finalDetail.messages, [round4Row]);
  assert.equal(projectedFinal.filter((m) => m.provisional).length, 0);
  assert.deepEqual(streamErrors, []);
  assert.deepEqual(
    projectedFinal.filter((m) => m.role === 'assistant').map((m) => m.text),
    [commentaryText, reviewProgressText, '好的。', '好的。'],
  );
});

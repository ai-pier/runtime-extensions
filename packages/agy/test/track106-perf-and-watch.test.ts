import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, open, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NativeChange } from '@ai-pier/core';
import { paginateSnapshot } from '@ai-pier/adapter-acp/core';
import { capturePendingTurnAnchor, createAppOverlay } from '../src/app-overlay.ts';
import { buildHistoryPage } from '../src/store.ts';
import {
  AGY_TRANSCRIPT_CACHE_MAX_BYTES,
  getAgyTranscriptCacheStats,
  readTranscriptSnapshot,
} from '../src/transcript-reader.ts';
import {
  attachTailBeforeCursor,
  AGY_TAIL_CACHE_MAX_BYTES,
  buildTailBeforeCursor,
  getAgyTailCacheStats,
  readTranscriptTailWindow,
  resolveTailBeforeCursor,
} from '../src/transcript-tail-reader.ts';
import { observeAgyFiles, type AgyWatchFactory } from '../src/watch.ts';

class SyntheticWatcher extends EventEmitter {
  async close(): Promise<void> {
    return undefined;
  }
}

function userRow(stepIndex: number, text: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-30T01:00:00Z',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function plannerRow(stepIndex: number, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-30T01:00:01Z',
    model: 'test-model',
    content: text,
    ...extra,
  });
}

function genericRow(stepIndex: number, content: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'TOOL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-30T01:00:02Z',
    content,
  });
}

test('large >36 MiB transcript stays on incremental tail-read path, preserves final_answer, and detects prefix overwrite + partial trailing line', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-large-tail-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const nativeId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');

  // Build a >36 MiB transcript (well above the old 25.6 MiB rawBytes*2.5 cutoff).
  const payload = 'x'.repeat(32 * 1024);
  const lines: string[] = [userRow(0, 'initial-prompt-marker')];
  let step = 1;
  while (lines.length < 2350) {
    lines.push(
      plannerRow(step++, 'calling tool', {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
      }),
    );
    lines.push(genericRow(step++, payload));
  }
  lines.push(plannerRow(step++, 'initial-final-answer'));
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  const first = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(first);
  assert.ok(first.bytes > 36 * 1024 * 1024, `expected >36 MiB, got ${first.bytes}`);
  const statsAfterFirst = getAgyTranscriptCacheStats();
  assert.equal(statsAfterFirst.hasBuildState(file), true, 'large transcript must keep BuildState');
  assert.equal(statsAfterFirst.hasSnapshot(file), true, 'large transcript must keep Snapshot');
  assert.ok(statsAfterFirst.buildStatesBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES);
  assert.ok(statsAfterFirst.snapshotsBytes <= AGY_TRANSCRIPT_CACHE_MAX_BYTES);
  const firstUserMsg = first.messages[0];

  // Append an incomplete trailing line (no LF): must stay safe and withhold partial row.
  const newTurnUser = userRow(step++, 'follow-up-question');
  const finalLine = plannerRow(step++, 'follow-up-final-answer');
  const splitAt = Math.floor(finalLine.length / 2);
  await appendFile(file, `${newTurnUser}\n${finalLine.slice(0, splitAt)}`, 'utf8');

  const partialSnap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(partialSnap);
  assert.equal(partialSnap.messages[0], firstUserMsg, 'incremental tail read reuses frozen prefix');
  assert.equal(
    partialSnap.messages.some((m) => m.text === 'follow-up-final-answer'),
    false,
    'unterminated JSON tail line is withheld until complete',
  );

  // Finish the trailing line with LF: must parse cleanly as final_answer with zero duplicates.
  await appendFile(file, `${finalLine.slice(splitAt)}\n`, 'utf8');
  const completedSnap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(completedSnap);
  assert.equal(completedSnap.messages[0], firstUserMsg);
  const lastMsg = completedSnap.messages.at(-1);
  assert.equal(lastMsg?.text, 'follow-up-final-answer');
  assert.equal(lastMsg?.phase, 'final_answer');
  assert.equal(completedSnap.ranges.at(-1)?.status, 'completed');

  // In-place equal-length prefix overwrite + append must be caught by CRC32 and force full rebuild.
  const handle = await open(file, 'r+');
  try {
    const replacement = Buffer.from('INITIAL-PROMPT-MARKER', 'utf8');
    const headBuf = Buffer.alloc(512);
    await handle.read(headBuf, 0, headBuf.length, 0);
    const offset = headBuf.indexOf(Buffer.from('initial-prompt-marker', 'utf8'));
    assert.ok(offset >= 0);
    await handle.write(replacement, 0, replacement.length, offset);
  } finally {
    await handle.close();
  }
  await appendFile(file, plannerRow(step++, 'after-prefix-overwrite') + '\n', 'utf8');

  const rebuilt = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(rebuilt);
  assert.equal(rebuilt.messages[0]?.text, 'INITIAL-PROMPT-MARKER');
  assert.equal(rebuilt.messages.at(-1)?.text, 'after-prefix-overwrite');
});

test('observeAgyFiles filters batch watcher jitter on unchanged static sessions while delivering real adds, appends, and unlinks', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-watch-jitter-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const staticIds = Array.from({ length: 20 }, (_, i) => `static-session-${i}`);
  await mkdir(join(profile, 'annotations'), { recursive: true });
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await mkdir(join(profile, 'presence'), { recursive: true });
  for (const id of staticIds) {
    const logDir = join(profile, 'brain', id, '.system_generated', 'logs');
    await mkdir(logDir, { recursive: true });
    await writeFile(join(logDir, 'transcript_full.jsonl'), userRow(0, `hi ${id}`) + '\n', 'utf8');
    await writeFile(join(profile, 'annotations', `${id}.pbtxt`), `title: "${id}"\n`, 'utf8');
    await writeFile(join(profile, 'conversations', `${id}.db`), 'db-bytes', 'utf8');
  }

  let watcher!: SyntheticWatcher;
  const factory = (() => {
    watcher = new SyntheticWatcher();
    return watcher;
  }) as unknown as AgyWatchFactory;

  const changes: NativeChange[] = [];
  const observePromise = observeAgyFiles(profile, (change) => changes.push(change), {
    watchFactory: factory,
  });
  watcher.emit('ready');
  const stop = await observePromise;
  t.after(() => stop());

  // 1. Simulate a 20-session watcher jitter burst (unchanged files + ctime-only chmod touch).
  await chmod(
    join(profile, 'brain', staticIds[0], '.system_generated', 'logs', 'transcript_full.jsonl'),
    0o644,
  );
  for (const id of staticIds) {
    watcher.emit('all', 'add', join(profile, 'annotations', `${id}.pbtxt`));
    watcher.emit('all', 'change', join(profile, 'conversations', `${id}.db`));
    watcher.emit(
      'all',
      'change',
      join(profile, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'),
    );
  }
  assert.deepEqual(changes, [], 'unchanged static sessions must emit zero jitter events');

  // 2. Real append to an existing session must emit immediately.
  const appendedFile = join(
    profile,
    'brain',
    staticIds[3],
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  await appendFile(appendedFile, plannerRow(1, 'real update') + '\n', 'utf8');
  watcher.emit('all', 'change', appendedFile);

  // 3. Brand new session created after startup must emit immediately.
  const newId = 'brand-new-session';
  const newLogDir = join(profile, 'brain', newId, '.system_generated', 'logs');
  await mkdir(newLogDir, { recursive: true });
  const newFile = join(newLogDir, 'transcript_full.jsonl');
  await writeFile(newFile, userRow(0, 'new session') + '\n', 'utf8');
  watcher.emit('all', 'add', newFile);

  // 4. Deletion of an existing session file must emit immediately.
  const deletedFile = join(profile, 'annotations', `${staticIds[5]}.pbtxt`);
  await unlink(deletedFile);
  watcher.emit('all', 'unlink', deletedFile);

  assert.deepEqual(changes, [
    { nativeId: staticIds[3], scope: 'messages' },
    { nativeId: newId, scope: 'session' },
    { nativeId: staticIds[5], scope: 'session' },
  ]);
});

test('cold reverse tail-window reads last 1-2 turns from EOF, keeps compact <2 MiB state on warm appends, and translates before cursor to full history', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-cold-tail-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const nativeId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');

  const payload = 'y'.repeat(16 * 1024);
  const lines: string[] = [];
  let step = 0;
  for (let turn = 0; turn < 140; turn++) {
    lines.push(userRow(step++, `turn-${turn}-question`));
    lines.push(
      plannerRow(step++, `turn-${turn}-tool`, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi' } }],
      }),
    );
    lines.push(genericRow(step++, payload));
    lines.push(plannerRow(step++, `turn-${turn}-answer`));
  }
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  // Cold reverse read of last 2 turns must skip the early >2 MiB prefix completely.
  const coldTail = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 2 });
  assert.ok(coldTail);
  assert.equal(coldTail.hasEarlier, true);
  assert.ok(coldTail.windowStartOffset > 0);
  assert.equal(coldTail.snapshot.ranges.length, 2);
  assert.equal(coldTail.snapshot.messages.at(-1)?.text, 'turn-139-answer');
  assert.equal(coldTail.snapshot.messages.at(-1)?.phase, 'final_answer');

  const tailStats = getAgyTailCacheStats();
  assert.equal(tailStats.hasState(file), true);
  assert.ok(
    tailStats.bytes < 2 * 1024 * 1024,
    `compact tail state should stay <2 MiB, got ${tailStats.bytes}`,
  );
  assert.ok(tailStats.bytes <= AGY_TAIL_CACHE_MAX_BYTES);

  // Warm append reads only newly appended bytes and reuses frozen tail message identity.
  const prevFirstMsg = coldTail.snapshot.messages[0];
  await appendFile(
    file,
    [userRow(step++, 'turn-120-question'), plannerRow(step++, 'turn-120-answer')].join('\n') + '\n',
    'utf8',
  );
  const warmTail = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 2 });
  assert.ok(warmTail);
  assert.equal(warmTail.snapshot.messages[0], prevFirstMsg);
  assert.equal(warmTail.snapshot.messages.at(-1)?.text, 'turn-120-answer');
  assert.equal(warmTail.snapshot.messages.at(-1)?.phase, 'final_answer');

  // Upward pagination cursor from tail window translates cleanly onto the full snapshot.
  const fullSnap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(fullSnap);
  const tailCursor = buildTailBeforeCursor(
    nativeId,
    coldTail.snapshot.ranges[0].id,
    coldTail.windowStartOffset,
  );
  const resolvedCursor = resolveTailBeforeCursor(nativeId, tailCursor, fullSnap);
  const matchingFullRange = fullSnap.ranges.find((r) => r.id === coldTail.snapshot.ranges[0].id);
  assert.ok(matchingFullRange);
  assert.equal(
    resolvedCursor,
    `${nativeId}.${encodeURIComponent(matchingFullRange.id)}.${matchingFullRange.previousRevision}`,
  );
});

test('Wave3 P1-2: warm tail append and shrunk recentTurns emit resolvable tail cursor without 409 history_changed', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-wave3-p1-2-cursor-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const nativeId = '11111111-1111-1111-1111-111111111111';
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');

  const payload = 'x'.repeat(16 * 1024);
  const lines: string[] = [];
  let step = 0;
  for (let turn = 0; turn < 140; turn++) {
    lines.push(userRow(step++, `turn-${turn}-q`));
    lines.push(
      plannerRow(step++, `turn-${turn}-t`, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
      }),
    );
    lines.push(genericRow(step++, payload));
    lines.push(plannerRow(step++, `turn-${turn}-a`));
  }
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  // 1. Cold tail read of recent 4 turns.
  const cold = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(cold && cold.hasEarlier);
  assert.equal(cold.snapshot.ranges.length, 4);

  // 2. Append 1 new turn -> warm incremental cache now holds 5 turns.
  await appendFile(
    file,
    [userRow(step++, 'turn-140-q'), plannerRow(step++, 'turn-140-a')].join('\n') + '\n',
    'utf8',
  );
  const warm = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(warm && warm.hasEarlier);
  assert.equal(warm.snapshot.ranges.length, 5);

  // 3. paginateSnapshot(recentTurns=4) generates a local `before` cursor (start=1 > 0);
  // attachTailBeforeCursor MUST overwrite it with a tail cursor that resolves against fullSnapshot.
  const rawPage = paginateSnapshot(nativeId, warm.snapshot, 4);
  assert.ok(
    rawPage.history?.before,
    'paginateSnapshot must produce local before cursor when start > 0',
  );
  const attached = attachTailBeforeCursor(nativeId, rawPage, warm);
  assert.ok(attached.history?.before?.includes('.tail:'));

  const fullSnap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(fullSnap);
  const resolved = resolveTailBeforeCursor(nativeId, attached.history!.before, fullSnap);
  const earlierPage = buildHistoryPage({ nativeId, cwd: profile }, fullSnap, {
    turns: 4,
    before: resolved!,
  });
  assert.equal(earlierPage.turns?.length, 4);
  assert.equal(earlierPage.messages.at(-1)?.text, 'turn-136-a');

  // 4. Shrinking recentTurns (e.g., 2) on the same warm window also produces a valid tail cursor.
  const shrunkPage = attachTailBeforeCursor(
    nativeId,
    paginateSnapshot(nativeId, warm.snapshot, 2),
    warm,
  );
  const resolvedShrunk = resolveTailBeforeCursor(nativeId, shrunkPage.history!.before, fullSnap);
  const earlierShrunk = buildHistoryPage({ nativeId, cwd: profile }, fullSnap, {
    turns: 2,
    before: resolvedShrunk!,
  });
  assert.equal(earlierShrunk.turns?.length, 2);
  assert.equal(earlierShrunk.messages.at(-1)?.text, 'turn-138-a');
});

test('Wave3 P1-3: tail-window send baseline uses stable native anchor and never hijacks historical duplicate text', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-wave3-p1-3-anchor-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const nativeId = '22222222-2222-2222-2222-222222222222';
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');

  const payload = 'q'.repeat(16 * 1024);
  const lines: string[] = [];
  let step = 0;
  for (let turn = 0; turn < 140; turn++) {
    const prompt = turn === 5 || turn === 137 || turn === 139 ? '继续' : `turn-${turn}-q`;
    lines.push(userRow(step++, prompt));
    lines.push(
      plannerRow(step++, `turn-${turn}-t`, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
      }),
    );
    lines.push(genericRow(step++, payload));
    lines.push(plannerRow(step++, `turn-${turn}-a`));
  }
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  const sendTail = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 2 });
  assert.ok(sendTail && sendTail.hasEarlier);
  assert.equal(sendTail.snapshot.ranges.length, 2);

  const overlay = createAppOverlay(profile);
  const reqId = 'req-new-continue-001';
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: sendTail.snapshot.ranges.length,
    baseMessageCount: sendTail.snapshot.messages.length,
    baseAnchor: capturePendingTurnAnchor(sendTail.snapshot),
    turnId: 'pending-test-1',
    requestId: reqId,
    text: '继续',
    uploadedImages: [],
    startedAt: '2026-12-30T06:00:00.000Z',
  });

  // Before new prompt lands on disk, neither 4-turn tail nor full 140-turn snapshot may hijack historical "继续".
  const fourTurnTail = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(fourTurnTail);
  const overlaidTail = overlay.applyOverlay(nativeId, fourTurnTail.snapshot, { isRunning: true });
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), true);
  assert.equal(
    overlaidTail.messages.filter((m) => m.sourceMessageId === reqId).every((m) => m.provisional),
    true,
  );

  const fullSnap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(fullSnap);
  const overlaidFull = overlay.applyOverlay(nativeId, fullSnap, { isRunning: true });
  assert.equal(overlay.hasActivePendingTurn(nativeId, true), true);
  assert.equal(
    overlaidFull.messages.filter((m) => m.sourceMessageId === reqId).every((m) => m.provisional),
    true,
  );

  // Append the real new "继续" -> settles cleanly onto ONLY the new message.
  const newUserStep = step++;
  await appendFile(
    file,
    [userRow(newUserStep, '继续'), plannerRow(step++, 'new-answer')].join('\n') + '\n',
    'utf8',
  );
  const afterTail = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(afterTail);
  const settled = overlay.applyOverlay(nativeId, afterTail.snapshot, { isRunning: false });
  assert.equal(overlay.hasActivePendingTurn(nativeId, false), false);
  const stamped = settled.messages.filter((m) => m.sourceMessageId === reqId);
  assert.equal(stamped.length, 1);
  assert.equal(stamped[0]?.id, `turn-${newUserStep}/step-${newUserStep}`);
});

test('Wave3 P1-4: cold tail window throws source_unavailable on corrupt middle JSONL record while tolerating trailing partial flush', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-wave3-p1-4-corrupt-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const nativeId = '33333333-3333-3333-3333-333333333333';
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');

  const payload = 'k'.repeat(16 * 1024);
  const lines: string[] = [];
  let step = 0;
  for (let turn = 0; turn < 140; turn++) {
    lines.push(userRow(step++, `turn-${turn}-q`));
    lines.push(
      plannerRow(step++, `turn-${turn}-t`, {
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
      }),
    );
    lines.push(genericRow(step++, payload));
    lines.push(plannerRow(step++, `turn-${turn}-a`));
  }

  // Case A: trailing unterminated partial fragment at EOF is tolerated cleanly.
  await writeFile(file, lines.join('\n') + '\n{"type":"USER_INPUT","partial', 'utf8');
  const partialOk = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 2 });
  assert.ok(partialOk);
  assert.equal(partialOk.snapshot.ranges.length, 2);

  // Case B: corrupt record in the middle of the tail window followed by a valid record MUST reject with source_unavailable.
  const corruptLines = [...lines];
  corruptLines.splice(corruptLines.length - 1, 0, '{corrupt jsonl record');
  await writeFile(file, corruptLines.join('\n') + '\n', 'utf8');
  await assert.rejects(
    () => readTranscriptTailWindow(profile, nativeId, { recentTurns: 2 }),
    (err: unknown) =>
      err instanceof Error &&
      'code' in err &&
      (err as { code?: unknown }).code === 'source_unavailable',
  );
});

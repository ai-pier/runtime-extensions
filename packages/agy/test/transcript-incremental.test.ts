import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat as realStat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readTranscriptSnapshot,
  type TranscriptReadTail,
  type TranscriptStat,
} from '../src/transcript-reader.ts';

const nativeId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

async function setupProfile(): Promise<{ profile: string; file: string }> {
  const profile = await mkdtemp(join(tmpdir(), 'agy-incr-'));
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  return { profile, file: join(dir, 'transcript_full.jsonl') };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

function userRow(stepIndex: number, text: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-19T01:00:00Z',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
}

function plannerRow(stepIndex: number, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-19T01:00:01Z',
    model: 'test-model',
    content: text,
    ...extra,
  });
}

test('incremental appends match a fresh full rebuild and preserve message identity', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  await writeFile(
    file,
    [userRow(0, 'first question'), plannerRow(1, 'first answer')].join('\n') + '\n',
  );
  const first = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(first);
  assert.equal(first.messages.length, 2);
  const firstMessage = first.messages[0];

  await appendFile(
    file,
    [userRow(2, 'second question'), plannerRow(3, 'second answer')].join('\n') + '\n',
  );
  const second = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(second);
  assert.equal(second.messages.length, 4);
  assert.equal(second.messages[0], firstMessage, 'stable message keeps object identity');

  // The revision hash chain must be identical to a cold full build of the final bytes.
  const fresh = await setupProfile();
  t.after(() => rm(fresh.profile, { recursive: true, force: true }));
  await writeFile(fresh.file, await (await import('node:fs/promises')).readFile(file));
  const cold = await readTranscriptSnapshot(fresh.profile, nativeId);
  assert.ok(cold);
  assert.deepEqual(
    second.messages.map((m) => JSON.stringify(m)),
    cold.messages.map((m) => JSON.stringify(m)),
  );
  assert.deepEqual(
    second.ranges.map((r) => JSON.stringify(r)),
    cold.ranges.map((r) => JSON.stringify(r)),
  );
});

test('a half-written final line is withheld until its newline completes it', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const complete = plannerRow(5, 'flush-marker');
  await writeFile(file, complete.slice(0, Math.floor(complete.length / 2)));
  const partial = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(partial);
  assert.equal(
    partial.messages.some((m) => m.text === 'flush-marker'),
    false,
  );

  await appendFile(file, complete.slice(Math.floor(complete.length / 2)) + '\n');
  const done = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(done);
  assert.equal(
    done.messages.some((m) => m.text === 'flush-marker'),
    true,
  );
});

test('a multibyte character split across appended chunks survives', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const line = plannerRow(7, '中文边界值 🔧 结束');
  const bytes = Buffer.from(line + '\n', 'utf8');
  // Split inside the 3-byte sequence of 中 (E4 B8 AD): after its first byte.
  const splitAt =
    Buffer.from('中', 'utf8').length -
    1 +
    Buffer.byteLength(line.slice(0, line.indexOf('中')), 'utf8');
  await writeFile(file, bytes.subarray(0, splitAt));
  await appendFile(file, bytes.subarray(splitAt));

  const snapshot = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snapshot);
  assert.equal(
    snapshot.messages.some((m) => m.text === '中文边界值 🔧 结束'),
    true,
  );
});

test('replacing the file (new inode) resets retained state', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  await writeFile(file, userRow(0, 'old session') + '\n');
  const oldSnapshot = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(oldSnapshot);
  assert.equal(
    oldSnapshot.messages.some((m) => m.text.includes('old session')),
    true,
  );

  const replacement = await mkdtemp(join(tmpdir(), 'agy-replace-'));
  t.after(() => rm(replacement, { recursive: true, force: true }));
  const tmpFile = join(replacement, 'transcript.jsonl');
  await writeFile(tmpFile, userRow(100, 'brand new session') + '\n');
  await rename(tmpFile, file);

  const next = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(next);
  assert.equal(
    next.messages.some((m) => m.text.includes('brand new session')),
    true,
  );
  assert.equal(
    next.messages.some((m) => m.text.includes('old session')),
    false,
  );
});

test('an unparseable line followed by another line is reported as source unavailable', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  await writeFile(file, 'this is not json\n');
  await readTranscriptSnapshot(profile, nativeId);
  await appendFile(file, plannerRow(9, 'after corruption') + '\n');
  await assert.rejects(
    () => readTranscriptSnapshot(profile, nativeId),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      return (error as { code?: string }).code === 'source_unavailable';
    },
  );
});

test('concurrent append revisions advance one shared state without duplicate rows', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const initialText =
    [userRow(0, 'first question'), plannerRow(1, 'first answer')].join('\n') + '\n';
  const initialBytes = Buffer.from(initialText, 'utf8');
  await writeFile(file, initialBytes);

  const firstTailStarted = deferred<void>();
  const releaseFirstTail = deferred<void>();
  const secondOuterStat = deferred<void>();
  let statCalls = 0;
  let secondTailStarted = false;

  const statImpl: TranscriptStat = async (path, options) => {
    const info = await realStat(path, options);
    statCalls += 1;
    // First outer stat, first queued revision stat, then the second outer stat.
    if (statCalls === 3) secondOuterStat.resolve();
    return info;
  };

  const readTailImpl: TranscriptReadTail = async (path, start, end) => {
    if (start === 0 && end === initialBytes.length - 1) {
      firstTailStarted.resolve();
      await releaseFirstTail.promise;
      return initialBytes.subarray(start, end + 1);
    }
    secondTailStarted = true;
    const current = await readFile(path);
    return current.subarray(start, end + 1);
  };

  const firstSnapshot = readTranscriptSnapshot(profile, nativeId, {
    stat: statImpl,
    readTail: readTailImpl,
  });
  await firstTailStarted.promise;

  await appendFile(
    file,
    [userRow(2, 'second question'), plannerRow(3, 'second answer')].join('\n') + '\n',
  );
  const secondSnapshot = readTranscriptSnapshot(profile, nativeId, {
    stat: statImpl,
    readTail: readTailImpl,
  });
  await secondOuterStat.promise;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(secondTailStarted, false, 'the newer revision waits for the file queue');

  releaseFirstTail.resolve();
  const [first, second] = await Promise.all([firstSnapshot, secondSnapshot]);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.messages.length, 2);
  assert.equal(second.messages.length, 4);
  const serialized = second.messages.map((message) => JSON.stringify(message));
  assert.equal(new Set(serialized).size, serialized.length, 'no message is ingested twice');
});

test('chunked >2 MiB reads preserve a multibyte UTF-8 character straddling the 2 MiB boundary', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const targetBoundary = 2 * 1024 * 1024;
  const header = userRow(0, 'boundary start') + '\n';
  const marker = '跨块中文边界🎉完成';
  const padLine = plannerRow(1, 'a'.repeat(32 * 1024)) + '\n';
  const chunks: string[] = [header];
  let byteLen = Buffer.byteLength(header, 'utf8');
  let step = 2;
  while (byteLen + Buffer.byteLength(padLine, 'utf8') < targetBoundary - 64) {
    chunks.push(plannerRow(step++, 'a'.repeat(32 * 1024)) + '\n');
    byteLen += Buffer.byteLength(chunks[chunks.length - 1], 'utf8');
  }
  // Place `中` (3 UTF-8 bytes) so it straddles the exact 2 MiB chunk boundary.
  const prefixTemplate = JSON.stringify({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-19T01:00:01Z',
    model: 'test-model',
    content: '',
  });
  const emptyPrefixBytes = Buffer.byteLength(prefixTemplate.slice(0, -2), 'utf8');
  const fillerLen = Math.max(0, targetBoundary - byteLen - emptyPrefixBytes - 1);
  const boundaryText = 'p'.repeat(fillerLen) + marker;
  chunks.push(plannerRow(step, boundaryText) + '\n');
  await writeFile(file, chunks.join(''));

  const snapshot = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snapshot);
  assert.ok(snapshot.bytes > targetBoundary);
  assert.equal(
    snapshot.messages.some((m) => m.text === boundaryText),
    true,
    'multibyte UTF-8 sequence split across 2 MiB read chunks must decode intact',
  );
});

test('buildStates retains more than 4 sessions across switches and preserves message identity on append', async (t) => {
  const roots: string[] = [];
  t.after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

  const sessions: Array<{ profile: string; file: string; firstMessage: unknown }> = [];
  for (let i = 0; i < 6; i++) {
    const setup = await setupProfile();
    roots.push(setup.profile);
    await writeFile(
      setup.file,
      [userRow(0, `session-${i}-q1`), plannerRow(1, `session-${i}-a1`)].join('\n') + '\n',
    );
    const snap = await readTranscriptSnapshot(setup.profile, nativeId);
    assert.ok(snap);
    sessions.push({ ...setup, firstMessage: snap.messages[0] });
  }

  // Switching back to the 1st session after opening 5 others must keep its BuildState warm.
  const firstSession = sessions[0];
  await appendFile(
    firstSession.file,
    [userRow(2, 'session-0-q2'), plannerRow(3, 'session-0-a2')].join('\n') + '\n',
  );
  const updated = await readTranscriptSnapshot(firstSession.profile, nativeId);
  assert.ok(updated);
  assert.equal(updated.messages.length, 4);
  assert.equal(
    updated.messages[0],
    firstSession.firstMessage,
    'first session remains cached past 4 sibling sessions',
  );
});

test('same-inode same-length overwrite and middle-overwrite-then-append invalidate buildStates', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const head = userRow(0, 'H'.repeat(80));
  const tail = plannerRow(2, 'T'.repeat(80));
  const midA = plannerRow(1, 'alpha-payload-1111');
  const midB = plannerRow(1, 'bravo-payload-2222');
  assert.equal(Buffer.byteLength(midA), Buffer.byteLength(midB));

  await writeFile(file, `${head}\n${midA}\n${tail}\n`);
  await utimes(file, 1_797_100_000, 1_797_100_000);
  const st1 = await realStat(file, { bigint: true });
  const snap1 = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snap1);
  assert.equal(
    snap1.messages.some((m) => m.text === 'alpha-payload-1111'),
    true,
  );

  // 1. Same inode, exact same byte size, same head/tail 64B, different mtime + middle content.
  await writeFile(file, `${head}\n${midB}\n${tail}\n`);
  await utimes(file, 1_797_100_100, 1_797_100_100);
  const st2 = await realStat(file, { bigint: true });
  assert.equal(st2.ino, st1.ino);
  assert.equal(st2.size, st1.size);
  const snap2 = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snap2);
  assert.equal(
    snap2.messages.some((m) => m.text === 'bravo-payload-2222'),
    true,
  );
  assert.equal(
    snap2.messages.some((m) => m.text === 'alpha-payload-1111'),
    false,
  );

  // 2. Same inode middle equal-length overwrite PLUS appended line (size grows).
  await writeFile(file, `${head}\n${midA}\n${tail}\n${plannerRow(3, 'tail-added')}\n`);
  const st3 = await realStat(file, { bigint: true });
  assert.equal(st3.ino, st2.ino);
  assert.ok(st3.size > st2.size);
  const snap3 = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snap3);
  assert.equal(
    snap3.messages.some((m) => m.text === 'alpha-payload-1111'),
    true,
  );
  assert.equal(
    snap3.messages.some((m) => m.text === 'bravo-payload-2222'),
    false,
  );
  assert.equal(
    snap3.messages.some((m) => m.text === 'tail-added'),
    true,
  );
});

test('answered ask_question follows its introduction across transcript appends and reuse', async (t) => {
  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));
  const questions = [
    { question: 'Which?', options: ['A', 'A, B', 'B', 'C'], is_multi_select: true },
    { question: 'Why?', options: ['Default'] },
    { question: 'When?' },
    { question: 'Where?', options: ['Home'] },
  ];
  const result = (content: string) => JSON.stringify({ type: 'GENERIC', status: 'DONE', content });
  const planner = plannerRow(1, 'Please choose', {
    tool_calls: [
      { name: 'read_file' },
      { name: 'ask_question', args: { questions } },
      { name: 'write_file' },
    ],
  });
  await writeFile(file, [userRow(0, 'Start'), planner, result('read')].join('\n') + '\n');
  const pending = await readTranscriptSnapshot(profile, nativeId);
  assert.equal(pending?.messages[2].presentation?.kind, 'tool');
  const output =
    'Created At: 1\nCompleted At: 2\nDuration: 1\nA1: A, B, C\nA2: First\nSecond (write-in)\nA4: Office';
  await appendFile(file, [result(output), result('written')].join('\n') + '\n');
  const answered = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(answered);
  assert.deepEqual(
    answered.messages.map((m) => m.presentation?.kind ?? m.text),
    ['Start', 'tool', 'Please choose', 'questions', 'tool'],
  );
  assert.deepEqual(answered.messages[3].presentation, {
    kind: 'questions',
    status: 'answered',
    items: [
      { question: 'Which?', answers: ['A, B', 'C'] },
      { question: 'Why?', answers: ['First\nSecond'], writeIn: true },
      { question: 'When?', answers: [], skipped: true },
      { question: 'Where?', answers: ['Office'], writeIn: true },
    ],
  });
  await appendFile(file, plannerRow(5, 'Thanks') + '\n');
  const reused = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(reused);
  assert.equal(reused.messages[3], answered.messages[3]);
  assert.equal(reused.messages.at(-1)?.text, 'Thanks');
  assert.deepEqual([...reused.toolBodies.keys()], ['turn-0/step-1-tool-0', 'turn-0/step-1-tool-2']);
});

test('duplicate step_index boundaries produce strictly unique turn IDs identically across cold, incremental, index, and tail paths', async (t) => {
  const { readTranscriptTailWindow, clearAgyTailCache, tryReadSingleTurnSnapshotForToolBody } =
    await import('../src/transcript-tail-reader.ts');
  const { clearAgyTurnIndexCache } = await import('../src/transcript-turn-index.ts');
  clearAgyTailCache();
  clearAgyTurnIndexCache();

  const { profile, file } = await setupProfile();
  t.after(() => rm(profile, { recursive: true, force: true }));

  const wakeup = (stepIndex: number) =>
    JSON.stringify({
      step_index: stepIndex,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-25T09:56:27Z',
      content: `<SYSTEM_MESSAGE>wakeup ${stepIndex}</SYSTEM_MESSAGE>`,
    });
  const toolPlanner = (stepIndex: number, text: string) =>
    JSON.stringify({
      step_index: stepIndex,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-25T09:56:28Z',
      model: 'example-model-high',
      content: text,
      tool_calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
    });
  const genericOut = (stepIndex: number, text: string) =>
    JSON.stringify({
      step_index: stepIndex,
      type: 'GENERIC',
      status: 'DONE',
      content: text,
    });

  // Reproduce real interleaved duplicate step_index=168 + regressed step_index (184 -> 180 -> 190).
  const rawLines = [
    userRow(0, 'Start'),
    plannerRow(1, 'Done 0'),
    wakeup(168),
    toolPlanner(169, 'Run first 168'),
    genericOut(170, 'out-1'),
    plannerRow(171, 'Done first 168'),
    wakeup(168),
    toolPlanner(169, 'Run second 168'),
    genericOut(170, 'out-2'),
    plannerRow(171, 'Done second 168'),
    wakeup(184),
    plannerRow(185, 'Done 184'),
    wakeup(180),
    plannerRow(181, 'Done 180'),
    wakeup(190),
    plannerRow(191, 'Done 190'),
  ];
  await writeFile(file, rawLines.join('\n') + '\n');

  const { buildSnapshotFromRows } = await import('../src/transcript.ts');
  const inc = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(inc);
  const cold = buildSnapshotFromRows(
    nativeId,
    rawLines.map((line) => JSON.parse(line)),
    inc.revision,
    inc.bytes,
  );

  const expectedIds = ['turn-0', 'turn-168', 'turn-168#2', 'turn-184', 'turn-180', 'turn-190'];
  assert.deepEqual(
    inc.ranges.map((r) => r.id),
    expectedIds,
  );
  assert.deepEqual(
    cold.ranges.map((r) => r.id),
    expectedIds,
  );
  assert.deepEqual(
    inc.ranges.map((r) => r.revision),
    cold.ranges.map((r) => r.revision),
    'incremental and cold snapshots must produce byte-identical turn hashes',
  );
  assert.equal(new Set(inc.ranges.map((r) => r.id)).size, inc.ranges.length);

  // Tail window over last 5 turns MUST fall through non-monotonic probe to full turn index
  // and reproduce the exact same disambiguated `turn-168#2` ID and revision!
  const tail = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 5,
    minFileBytes: 0,
  });
  assert.ok(tail);
  assert.deepEqual(
    tail.snapshot.ranges.map((r) => r.id),
    expectedIds.slice(-5),
  );
  assert.deepEqual(
    tail.snapshot.ranges.map((r) => r.revision),
    inc.ranges.slice(-5).map((r) => r.revision),
  );

  // Single-turn fast tool-body lookup for the disambiguated turn `turn-168#2`:
  // 1) Warm tail-cache hit returns the cached tail window containing `turn-168#2`.
  const warmTurn = await tryReadSingleTurnSnapshotForToolBody(profile, nativeId, 'turn-168#2');
  assert.ok(warmTurn);
  assert.ok(warmTurn.ranges.some((r) => r.id === 'turn-168#2'));
  assert.ok(warmTurn.toolBodies.has('turn-168#2/step-169-tool-0'));

  // 2) Cold index single-turn slice seeds prior turn-ID counts and reproduces `turn-168#2`.
  clearAgyTailCache();
  const coldTurn = await tryReadSingleTurnSnapshotForToolBody(profile, nativeId, 'turn-168#2');
  assert.ok(coldTurn);
  assert.equal(coldTurn.ranges[0]?.id, 'turn-168#2');
  assert.ok(coldTurn.toolBodies.has('turn-168#2/step-169-tool-0'));
});

test('unindexed >2 MiB cold tail read disambiguates duplicate step_index across >512 KiB boundary and resolves pagination cursors cleanly', async (t) => {
  const {
    readTranscriptTailWindow,
    clearAgyTailCache,
    tryReadSingleTurnSnapshotForToolBody,
    buildTailBeforeCursor,
    resolveTailBeforeCursor,
  } = await import('../src/transcript-tail-reader.ts');
  const { clearAgyTurnIndexCache } = await import('../src/transcript-turn-index.ts');
  const { profile, file } = await setupProfile();
  t.after(() => {
    clearAgyTailCache();
    clearAgyTurnIndexCache();
    return rm(profile, { recursive: true, force: true });
  });
  clearAgyTailCache();
  clearAgyTurnIndexCache();

  const wakeup = (stepIndex: number, tag: string) =>
    JSON.stringify({
      step_index: stepIndex,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-31T10:00:00Z',
      content: `<SYSTEM_MESSAGE>wakeup-${tag}</SYSTEM_MESSAGE>`,
    });
  const toolPlanner = (stepIndex: number, label: string) =>
    JSON.stringify({
      step_index: stepIndex,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-31T10:00:01Z',
      model: 'test-model',
      content: label,
      tool_calls: [{ name: 'run_command', args: { CommandLine: `echo ${label}` } }],
    });
  const genericOut = (stepIndex: number, text: string) =>
    JSON.stringify({
      step_index: stepIndex,
      source: 'TOOL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-31T10:00:02Z',
      content: text,
    });

  // First occurrence of step_index=168 follows turn-0's final answer near byte 0, then is
  // separated by >2.2 MiB of padding (>4x FAST_REVERSE_PROBE_BYTES) before the final 4
  // strictly-monotonic turns (step_index 168, 180, 190, 200) that fit inside the last 512 KiB.
  const lines: string[] = [
    userRow(0, 'Start'),
    plannerRow(1, 'Done 0'),
    wakeup(168, 'first-168'),
    toolPlanner(169, 'first-168-tool'),
    genericOut(170, 'first-168-output'),
    plannerRow(171, 'Done first 168'),
  ];
  const padPayload = 'x'.repeat(256 * 1024);
  for (let i = 0; i < 9; i += 1) {
    const base = 10 + i * 2;
    lines.push(userRow(base, `pad-turn-${i}`));
    lines.push(plannerRow(base + 1, padPayload));
  }
  lines.push(
    wakeup(168, 'second-168'),
    toolPlanner(169, 'second-168-tool'),
    genericOut(170, 'second-168-output'),
    plannerRow(171, 'Done second 168'),
    wakeup(180, 'turn-180'),
    plannerRow(181, 'Done 180'),
    wakeup(190, 'turn-190'),
    plannerRow(191, 'Done 190'),
    wakeup(200, 'turn-200'),
    plannerRow(201, 'Done 200'),
  );
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  // 1. Cold unindexed tail read (recentTurns=4) MUST build the full-prefix turn index and
  //    assign `turn-168#2` instead of colliding with byte-0 `turn-168`.
  const tail4 = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(tail4 && tail4.hasEarlier);
  assert.deepEqual(
    tail4.snapshot.ranges.map((r) => r.id),
    ['turn-168#2', 'turn-180', 'turn-190', 'turn-200'],
  );

  // 2. Full snapshot matches tail last 4 turns byte-for-byte in IDs and revisions.
  const full = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(full && full.bytes > 2 * 1024 * 1024);
  assert.deepEqual(
    tail4.snapshot.ranges.map((r) => r.id),
    full.ranges.slice(-4).map((r) => r.id),
  );
  assert.deepEqual(
    tail4.snapshot.ranges.map((r) => r.revision),
    full.ranges.slice(-4).map((r) => r.revision),
  );

  // 3. Upward pagination cursor from tail resolves to the SECOND `turn-168#2` occurrence
  //    (and its non-empty previousRevision), NOT the byte-0 `turn-168`.
  const tailBefore = buildTailBeforeCursor(nativeId, 'turn-168#2', tail4.windowStartOffset);
  const resolved = resolveTailBeforeCursor(nativeId, tailBefore, full);
  const second168 = full.ranges.find((r) => r.id === 'turn-168#2');
  const first168 = full.ranges.find((r) => r.id === 'turn-168');
  assert.ok(second168 && first168 && second168.previousRevision !== first168.previousRevision);
  assert.equal(
    resolved,
    `${nativeId}.${encodeURIComponent('turn-168#2')}.${second168.previousRevision}`,
  );

  // 4. Incremental append of a third step_index=168 assigns `turn-168#3` consistently
  //    in both warm tail cache and cold incremental turn-index extension.
  await appendFile(
    file,
    [wakeup(168, 'third-168'), plannerRow(171, 'Done third 168')].join('\n') + '\n',
    'utf8',
  );
  const afterAppendWarm = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(afterAppendWarm);
  assert.deepEqual(
    afterAppendWarm.snapshot.ranges.slice(-4).map((r) => r.id),
    ['turn-180', 'turn-190', 'turn-200', 'turn-168#3'],
  );
  clearAgyTailCache();
  const afterAppendCold = await readTranscriptTailWindow(profile, nativeId, { recentTurns: 4 });
  assert.ok(afterAppendCold);
  assert.deepEqual(
    afterAppendCold.snapshot.ranges.map((r) => r.id),
    ['turn-180', 'turn-190', 'turn-200', 'turn-168#3'],
  );

  // 5. Cold single-turn tool-body lookup distinguishes first `turn-168` from `turn-168#2`.
  clearAgyTailCache();
  const bodyFirst = await tryReadSingleTurnSnapshotForToolBody(profile, nativeId, 'turn-168');
  const bodySecond = await tryReadSingleTurnSnapshotForToolBody(profile, nativeId, 'turn-168#2');
  assert.ok(bodyFirst && bodySecond);
  assert.equal(bodyFirst.ranges[0]?.id, 'turn-168');
  assert.equal(bodySecond.ranges[0]?.id, 'turn-168#2');
  assert.equal(
    bodyFirst.toolBodies.get('turn-168/step-169-tool-0')?.body.output,
    'first-168-output',
  );
  assert.equal(
    bodySecond.toolBodies.get('turn-168#2/step-169-tool-0')?.body.output,
    'second-168-output',
  );
});

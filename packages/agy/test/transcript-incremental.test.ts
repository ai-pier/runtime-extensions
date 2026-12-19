import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat as realStat,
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

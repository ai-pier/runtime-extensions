import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { createAgyAppAdapter } from '../src/app.ts';
import { decodeNativeErrorStep, readNativeErrorSteps } from '../src/native-errors.ts';
import { readTranscriptSnapshot } from '../src/transcript-reader.ts';
import { seedAppDb } from './app-fixture.ts';

// Synthetic fixture mirroring the persisted ERROR_MESSAGE step layout. The
// native JSONL omits these steps; only the conversation DB carries them.
interface ErrorFixture {
  seconds?: number;
  message?: string;
  code?: number;
  reason?: string;
  model?: string;
  reset?: string;
  benign?: boolean;
  stepType?: number;
}

function errorPayload(fixture: ErrorFixture): Uint8Array {
  const writer = new BinaryWriter();
  writer.tag(1, WireType.Varint).int32(fixture.stepType ?? 17);
  writer.tag(4, WireType.Varint).int32(3);
  writer.tag(5, WireType.LengthDelimited).fork();
  writer.tag(1, WireType.LengthDelimited).fork();
  writer.tag(1, WireType.Varint).int64(fixture.seconds ?? 1_797_000_000);
  writer.tag(2, WireType.Varint).int32(500_000_000);
  writer.join();
  writer.tag(3, WireType.Varint).int32(5);
  writer.join();
  writer.tag(24, WireType.LengthDelimited).fork();
  writer.tag(3, WireType.LengthDelimited).fork();
  if (fixture.message !== undefined)
    writer.tag(1, WireType.LengthDelimited).string(fixture.message);
  writer.tag(2, WireType.LengthDelimited).string('SHORT_INTERNAL_ERROR');
  writer.tag(3, WireType.LengthDelimited).string('HTTP failure\nTraceID: 0xdeadbeef\nHeaders: {}');
  if (fixture.benign) writer.tag(4, WireType.Varint).bool(true);
  if (fixture.code !== undefined) writer.tag(7, WireType.Varint).int32(fixture.code);
  if (fixture.reason) {
    writer.tag(10, WireType.LengthDelimited).string(
      JSON.stringify({
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: fixture.reason,
        domain: 'example.googleapis.com',
        metadata: {
          ...(fixture.model && { model: fixture.model }),
          ...(fixture.reset && { quotaResetTimeStamp: fixture.reset }),
        },
      }),
    );
    writer
      .tag(10, WireType.LengthDelimited)
      .string('{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"60s"}');
  }
  writer.join();
  writer.tag(5, WireType.Varint).bool(true);
  writer.join();
  return writer.finish();
}

const quota: ErrorFixture = {
  message: 'Individual quota reached. Please upgrade your subscription. Resets in 1h0m0s.',
  code: 429,
  reason: 'QUOTA_EXHAUSTED',
  model: 'example-model-high',
  reset: '2026-12-21T03:30:29Z',
};

function seedConversationDb(
  profile: string,
  nativeId: string,
  steps: Array<{ idx: number; stepType?: number; payload: Uint8Array }>,
): void {
  const db = new DatabaseSync(join(profile, 'conversations', `${nativeId}.db`));
  db.exec(`CREATE TABLE IF NOT EXISTS steps (
    idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 0, step_payload BLOB)`);
  const insert = db.prepare(
    'INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)',
  );
  for (const step of steps) insert.run(step.idx, step.stepType ?? 17, step.payload);
  db.close();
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

function plannerRow(stepIndex: number, text: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-19T01:00:01Z',
    model: 'example-model-high',
    content: text,
  });
}

async function setupProfile(rows: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), 'agy-native-errors-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const logs = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(join(profile, 'conversations'), { recursive: true });
  await writeFile(join(logs, 'transcript_full.jsonl'), rows.join('\n') + '\n');
  return { root, profile, nativeId };
}

test('decodes the user-facing quota error and never exposes trace details', () => {
  const step = decodeNativeErrorStep(7, errorPayload(quota));
  assert.deepEqual(step, {
    stepIndex: 7,
    at: new Date(1_797_000_000_500).toISOString(),
    message: quota.message,
    code: 429,
    reason: 'QUOTA_EXHAUSTED',
    model: 'example-model-high',
    resetAt: '2026-12-21T03:30:29.000Z',
  });
  assert.equal(decodeNativeErrorStep(8, errorPayload({ code: 500 })), undefined, 'internal');
  assert.equal(
    decodeNativeErrorStep(
      9,
      errorPayload({ message: 'Model produced invalid output.', benign: true }),
    ),
    undefined,
    'benign',
  );
  assert.equal(decodeNativeErrorStep(10, errorPayload({ ...quota, stepType: 15 })), undefined);
});

test('a prompt answered only by a hidden native quota error projects a failed turn', async (t) => {
  const { root, profile, nativeId } = await setupProfile([
    userRow(0, 'first question'),
    plannerRow(1, 'first answer'),
    userRow(2, 'unanswered prompt'),
    userRow(4, 'resent prompt'),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  // Before the native error commits, the delivered prompt has no reply yet.
  const before = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(before);
  assert.equal(before.ranges.at(-1)?.status, 'completed');

  // Transcript bytes stay identical: the error lives only in the conversation DB.
  seedConversationDb(profile, nativeId, [
    { idx: 3, payload: errorPayload(quota) },
    { idx: 5, payload: errorPayload(quota) },
  ]);
  const after = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(after);
  assert.notEqual(after.revision, before.revision, 'native error invalidates the snapshot');
  assert.deepEqual(
    after.ranges.map((range) => [range.id, range.status]),
    [
      ['turn-0', 'completed'],
      ['turn-2', 'failed'],
      ['turn-4', 'failed'],
    ],
  );
  const notices = after.messages.filter((m) => m.nativeType === 'errorMessage');
  assert.deepEqual(
    notices.map((m) => [m.turnId, m.role, m.text]),
    [
      ['turn-2', 'system', quota.message],
      ['turn-4', 'system', quota.message],
    ],
  );
  assert.deepEqual(notices[0].presentation, {
    kind: 'notice',
    title: '模型额度已用尽（example-model-high），可切换其他模型或通道后重发',
    status: 'failed',
    detail: {
      code: 429,
      reason: 'QUOTA_EXHAUSTED',
      model: 'example-model-high',
      resetAt: '2026-12-21T03:30:29.000Z',
    },
  });
  assert.equal(JSON.stringify(after.messages).includes('TraceID'), false);

  // Unchanged native facts keep message identity for the daemon digest memo.
  const again = await readTranscriptSnapshot(profile, nativeId);
  assert.equal(again, after);
});

test('recovered and pre-history native errors keep their turn semantics', async (t) => {
  const { root, profile, nativeId } = await setupProfile([
    userRow(10, 'needs verification'),
    plannerRow(13, 'continued after verification'),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));
  seedConversationDb(profile, nativeId, [
    { idx: 4, payload: errorPayload(quota) },
    { idx: 11, payload: errorPayload({ code: 500 }) },
    {
      idx: 12,
      payload: errorPayload({
        message: 'Verification Required',
        code: 403,
        reason: 'VALIDATION_REQUIRED',
      }),
    },
    { idx: 14, stepType: 15, payload: errorPayload({ ...quota, stepType: 15 }) },
  ]);

  const snapshot = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.ranges.map((range) => [range.id, range.status]),
    [['turn-10', 'completed']],
  );
  assert.deepEqual(
    snapshot.messages.map((m) => [m.nativeType, m.text]),
    [
      ['userMessage', 'needs verification'],
      ['errorMessage', 'Verification Required'],
      ['agentMessage', 'continued after verification'],
    ],
  );
  const notice = snapshot.messages[1].presentation;
  assert.equal(
    notice?.kind === 'notice' && notice.title,
    '账号需要验证，请在 Antigravity 中完成验证后重发',
  );
});

test('an unreadable conversation DB is diagnosed without hiding transcript history', async (t) => {
  const { root, profile, nativeId } = await setupProfile([userRow(0, 'question')]);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(profile, 'conversations', `${nativeId}.db`), 'not a sqlite database');
  const events: unknown[] = [];
  const listener = (message: unknown) => events.push(message);
  subscribe('ai-pier.agy.native-errors', listener);
  t.after(() => unsubscribe('ai-pier.agy.native-errors', listener));

  const errors = await readNativeErrorSteps(profile, nativeId);
  assert.deepEqual(errors.steps, []);
  assert.match(errors.revision, /^unavailable:/);
  assert.equal(events.length, 1);
  assert.equal((events[0] as { stage?: string }).stage, 'read');

  const snapshot = await readTranscriptSnapshot(profile, nativeId);
  assert.equal(snapshot?.messages.length, 1);
  assert.deepEqual(await readNativeErrorSteps(profile, 'bad/id'), { revision: 'none', steps: [] });
});

test('Agy App read shows the quota failure on an idle session instead of silence', async (t) => {
  const { root, profile, nativeId } = await setupProfile([
    userRow(0, 'question'),
    plannerRow(1, 'answer'),
    userRow(2, 'prompt during exhausted quota'),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  await mkdir(work, { recursive: true });
  seedAppDb(profile, [
    { id: nativeId, cwd: work, title: 'Quota Chat', updatedAt: '2026-12-19 01:00:02+00:00' },
  ]);
  seedConversationDb(profile, nativeId, [{ idx: 3, payload: errorPayload(quota) }]);

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => adapter.close?.());

  const detail = await adapter.read(nativeId);
  assert.equal(detail.session.activity?.state, 'idle');
  assert.equal(detail.turns?.at(-1)?.status, 'failed');
  const notice = detail.messages.at(-1);
  assert.equal(notice?.nativeType, 'errorMessage');
  assert.equal(notice?.presentation?.kind === 'notice' && notice.presentation.status, 'failed');
});

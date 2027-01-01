import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { appendFile, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { extractLastTurnFailure } from '@ai-pier/core';
import { createAgyAppAdapter } from '../src/app.ts';
import { createAgyAdapter } from '../src/index.ts';
import {
  clearNativeErrorCache,
  decodeNativeErrorStep,
  getNativeErrorCacheSize,
  NATIVE_ERROR_CACHE_MAX,
  NATIVE_ERROR_CACHE_TTL_MS,
  nativeErrorMessage,
  readNativeErrorSteps,
} from '../src/native-errors.ts';
import {
  AgyRpcFailureError,
  buildAgyRpcFailureError,
  parseAgyAcpRpcFailure,
} from '../src/error-metadata.ts';
import { readTranscriptSnapshot } from '../src/transcript-reader.ts';
import { seedAppDb } from './app-fixture.ts';
import { sampleModels, seedSummaryDb } from './cli-fixture.ts';
import { mockRpc } from './mock-rpc.ts';

// Synthetic fixture mirroring the persisted ERROR_MESSAGE step layout. The
// native JSONL omits these steps; only the conversation DB carries them.
interface ErrorFixture {
  seconds?: number;
  message?: string;
  code?: number;
  reason?: string;
  model?: string;
  reset?: string;
  metadata?: Record<string, string>;
  helpLinks?: Array<{ description?: string; url?: string }>;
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
  if (fixture.reason || fixture.metadata) {
    writer.tag(10, WireType.LengthDelimited).string(
      JSON.stringify({
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        ...(fixture.reason && { reason: fixture.reason }),
        domain: 'example.googleapis.com',
        metadata: {
          ...(fixture.model && { model: fixture.model }),
          ...(fixture.reset && { quotaResetTimeStamp: fixture.reset }),
          ...fixture.metadata,
        },
      }),
    );
    writer
      .tag(10, WireType.LengthDelimited)
      .string('{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"60s"}');
  }
  if (fixture.helpLinks?.length) {
    writer.tag(10, WireType.LengthDelimited).string(
      JSON.stringify({
        '@type': 'type.googleapis.com/google.rpc.Help',
        links: fixture.helpLinks,
      }),
    );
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

test('sanitizes credentials in first-line native error messages while preserving sanitized links', () => {
  const step = decodeNativeErrorStep(
    11,
    errorPayload({
      code: 403,
      reason: 'VALIDATION_REQUIRED',
      message: [
        'Verification Required: https://accounts.google.com/v3/signin/continue?token=xxx&api_key=yyy&cookie=zzz&plt=keep_plt (Bearer super_secret_bearer_12345, sk-secret_key_1234567890)',
        'Follow up: https://docs.example.com/verify?token=line2_secret&ref=guide',
      ].join('\n'),
    }),
  );
  assert.ok(step);
  assert.equal(step.message.includes('xxx'), false);
  assert.equal(step.message.includes('yyy'), false);
  assert.equal(step.message.includes('zzz'), false);
  assert.equal(step.message.includes('super_secret_bearer_12345'), false);
  assert.equal(step.message.includes('sk-secret_key_1234567890'), false);
  assert.equal(step.message.includes('line2_secret'), false);
  assert.equal(step.message.includes('Follow up:'), false);
  assert.ok(step.message.includes('Verification Required:'));
  assert.ok(step.message.includes('Bearer [REDACTED]'));
  assert.ok(step.message.includes('[REDACTED]'));
  assert.deepEqual(step.links, [
    { url: 'https://accounts.google.com/v3/signin/continue?plt=keep_plt' },
    { url: 'https://docs.example.com/verify?ref=guide' },
  ]);

  const projected = nativeErrorMessage(step, 'turn-10');
  assert.equal(projected.text, step.message);
  assert.equal(projected.presentation?.kind, 'notice');
  if (projected.presentation?.kind === 'notice') {
    assert.deepEqual(projected.presentation.links, step.links);
  }
  const serialized = JSON.stringify(projected);
  for (const leaked of [
    'xxx',
    'yyy',
    'zzz',
    'super_secret_bearer_12345',
    'sk-secret_key_1234567890',
    'line2_secret',
  ]) {
    assert.equal(serialized.includes(leaked), false, `projected message leaked ${leaked}`);
  }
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

test('decodes Google RPC VALIDATION_REQUIRED links with deduplication, query redaction, and XSS filtering across Agy App and Agy CLI', async (t) => {
  const validationRaw =
    'https://accounts.google.com/v3/signin/continue?plt=sample_plt_value&continue=https://example.com/done?api_key=nested_secret&sarp=1&scc=1&flowName=GlifWebSignIn&authuser=&token=secret_tok&cookie=secret_cookie';
  const validationClean =
    'https://accounts.google.com/v3/signin/continue?plt=sample_plt_value&continue=https%3A%2F%2Fexample.com%2Fdone&sarp=1&scc=1&flowName=GlifWebSignIn&authuser=';
  const appealRaw = 'https://support.example.com/appeal?case=403&api_key=secret_key';
  const appealClean = 'https://support.example.com/appeal?case=403';
  const learnMoreClean = 'https://support.google.com/accounts?p=example_help';

  const validationFixture: ErrorFixture = {
    message: 'Verification Required',
    code: 403,
    reason: 'VALIDATION_REQUIRED',
    metadata: {
      validation_error_message: 'Verify your account to continue.',
      validation_url: validationRaw,
      validation_url_link_text: 'Verify your account',
      appeal_url: appealRaw,
      appeal_url_link_text: 'Submit appeal',
      validation_learn_more_url: learnMoreClean,
      validation_learn_more_link_text: 'Learn more',
      unsafe_js_url: 'javascript:alert(1)',
      unsafe_data_url: 'data:text/html,<script>alert(1)</script>',
      unsafe_file_url: 'file:///etc/passwd',
    },
    helpLinks: [
      { description: 'Verify your account', url: validationClean },
      { description: 'Learn more', url: learnMoreClean },
      { description: 'Blocked XSS', url: 'javascript:alert(2)' },
      { description: 'Extra guide', url: 'https://docs.example.com/verify' },
      { description: 'Capped fifth link', url: 'https://docs.example.com/overflow' },
    ],
  };

  const decoded = decodeNativeErrorStep(9, errorPayload(validationFixture));
  assert.ok(decoded);
  assert.equal(decoded.code, 403);
  assert.equal(decoded.reason, 'VALIDATION_REQUIRED');
  assert.equal(decoded.validationMessage, 'Verify your account to continue.');
  assert.equal(decoded.validationUrl, validationClean);
  assert.equal(decoded.appealUrl, appealClean);
  assert.equal(decoded.learnMoreUrl, learnMoreClean);
  assert.deepEqual(decoded.links, [
    { url: validationClean, label: 'Verify your account' },
    { url: appealClean, label: 'Submit appeal' },
    { url: learnMoreClean, label: 'Learn more' },
    { url: 'https://docs.example.com/verify', label: 'Extra guide' },
  ]);
  const serializedDecoded = JSON.stringify(decoded);
  assert.equal(serializedDecoded.includes('secret_tok'), false);
  assert.equal(serializedDecoded.includes('secret_cookie'), false);
  assert.equal(serializedDecoded.includes('secret_key'), false);
  assert.equal(serializedDecoded.includes('nested_secret'), false);
  assert.equal(serializedDecoded.includes('javascript:'), false);
  assert.equal(serializedDecoded.includes('data:text/html'), false);
  assert.equal(serializedDecoded.includes('file:///'), false);
  assert.equal(serializedDecoded.includes('TraceID'), false);

  // End-to-end Agy App read exposes structured links + backward-compatible sanitized detail.
  const { root, profile, nativeId } = await setupProfile([userRow(0, 'check account')]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  await mkdir(work, { recursive: true });
  seedAppDb(profile, [
    { id: nativeId, cwd: work, title: 'Verify Chat', updatedAt: '2026-12-19 01:00:02+00:00' },
  ]);
  seedConversationDb(profile, nativeId, [{ idx: 1, payload: errorPayload(validationFixture) }]);

  const appAdapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
  });
  t.after(() => appAdapter.close?.());

  const appDetail = await appAdapter.read(nativeId);
  const appNotice = appDetail.messages.at(-1);
  assert.equal(appNotice?.presentation?.kind, 'notice');
  if (appNotice?.presentation?.kind === 'notice') {
    assert.equal(appNotice.presentation.title, '账号需要验证，请在 Antigravity 中完成验证后重发');
    assert.equal(appNotice.presentation.status, 'failed');
    assert.deepEqual(appNotice.presentation.links, decoded.links);
    assert.deepEqual(appNotice.presentation.detail, {
      code: 403,
      reason: 'VALIDATION_REQUIRED',
      validation_error_message: 'Verify your account to continue.',
      validation_url: validationClean,
      appeal_url: appealClean,
      learn_more_url: learnMoreClean,
    });
  }
  const appFailure = extractLastTurnFailure(appDetail.messages);
  assert.equal(appFailure?.kind, 'auth_required');
  assert.equal(appFailure?.code, 'VALIDATION_REQUIRED');
  assert.deepEqual(appFailure?.links, decoded.links);

  // End-to-end Agy CLI read (persisted DB path) exposes identical structured links.
  seedSummaryDb(profile, [
    { id: nativeId, cwd: work, title: 'Verify CLI Chat', updatedAt: '2026-12-19 01:00:02+00:00' },
  ]);
  const cliAdapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
  });
  t.after(() => cliAdapter.close?.());
  const cliDetail = await cliAdapter.read(nativeId);
  const cliNotice = cliDetail.messages.at(-1);
  assert.equal(cliNotice?.presentation?.kind, 'notice');
  if (cliNotice?.presentation?.kind === 'notice') {
    assert.deepEqual(cliNotice.presentation.links, decoded.links);
  }
});

test('Agy CLI live ACP RPC VALIDATION_REQUIRED error projects clickable failure links before DB persistence and deduplicates after DB flush', async (t) => {
  const { root, profile, nativeId } = await setupProfile([
    userRow(0, 'first question'),
    plannerRow(1, 'first answer'),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  await mkdir(work, { recursive: true });
  seedSummaryDb(profile, [
    { id: nativeId, cwd: work, title: 'Live RPC Verify', updatedAt: '2026-12-19 01:00:02+00:00' },
  ]);

  const transcriptPath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let rejectPrompt!: (error: unknown) => void;
  const { rpc } = mockRpc((method) => {
    if (method === 'session/resume') return { sessionId: nativeId };
    if (method === 'session/prompt') {
      return appendFile(transcriptPath, userRow(2, 'prompt via cli') + '\n').then(
        () =>
          new Promise((_, reject) => {
            rejectPrompt = reject;
          }),
      );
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

  await adapter.send(nativeId, 'prompt via cli');
  // Reject after admission with Google RPC VALIDATION_REQUIRED metadata in `error.data`.
  const rpcError = {
    code: 403,
    message: 'Verification Required',
    data: {
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          metadata: {
            validation_error_message: 'Verify your account to continue.',
            validation_url:
              'https://accounts.google.com/v3/signin/continue?plt=live_plt&token=strip_me',
            validation_url_link_text: 'Verify your account',
            appeal_url: 'javascript:alert(1)',
          },
        },
      ],
    },
  };
  const parsedRpcFailure = parseAgyAcpRpcFailure(rpcError);
  assert.ok(parsedRpcFailure);
  const mappedError = buildAgyRpcFailureError(parsedRpcFailure);
  assert.ok(mappedError instanceof AgyRpcFailureError);
  assert.equal(mappedError.code, 'agy_validation_required');
  assert.equal(mappedError.status, 403);
  assert.ok(
    mappedError.message.includes('https://accounts.google.com/v3/signin/continue?plt=live_plt'),
  );
  assert.equal(mappedError.message.includes('strip_me'), false);

  rejectPrompt(mappedError);
  await delay(40);

  const liveDetail = await adapter.read(nativeId);
  assert.equal(liveDetail.turns?.at(-1)?.status, 'failed');
  const liveNotices = liveDetail.messages.filter(
    (m) => m.presentation?.kind === 'notice' && m.presentation.status === 'failed',
  );
  assert.equal(liveNotices.length, 1);
  if (liveNotices[0]?.presentation?.kind === 'notice') {
    assert.equal(
      liveNotices[0].presentation.title,
      '账号需要验证，请在 Antigravity 中完成验证后重发',
    );
    assert.deepEqual(liveNotices[0].presentation.links, [
      {
        url: 'https://accounts.google.com/v3/signin/continue?plt=live_plt',
        label: 'Verify your account',
      },
    ]);
  }

  // Once the persisted DB error step lands, only one failed notice is projected (no duplicate).
  seedConversationDb(profile, nativeId, [
    {
      idx: 3,
      payload: errorPayload({
        message: 'Verification Required',
        code: 403,
        reason: 'VALIDATION_REQUIRED',
        metadata: {
          validation_url: 'https://accounts.google.com/v3/signin/continue?plt=live_plt',
          validation_url_link_text: 'Verify your account',
        },
      }),
    },
  ]);
  const persistedDetail = await adapter.read(nativeId);
  const persistedNotices = persistedDetail.messages.filter(
    (m) => m.presentation?.kind === 'notice' && m.presentation.status === 'failed',
  );
  assert.equal(persistedNotices.length, 1);
});

test('WAL-mode conversation DB read with no -wal sidecar uses immutable URI and creates zero -wal/-shm files (including special URI chars)', async (t) => {
  clearNativeErrorCache();
  const root = await mkdtemp(join(tmpdir(), 'agy-wal-#%? 中文-'));
  const profile = join(root, 'profile #1?x%20');
  const convDir = join(profile, 'conversations');
  await mkdir(convDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  const dbPath = join(convDir, `${nativeId}.db`);

  // Create a real WAL-mode SQLite DB, insert one error step, and close cleanly so no -wal/-shm remain.
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      step_payload BLOB
    );
  `);
  writer
    .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 17, 3, ?)')
    .run(3, errorPayload(quota));
  writer.close();

  assert.deepEqual(await readdir(convDir), [`${nativeId}.db`]);

  // Immutable read-only open must decode the error step AND leave zero -wal/-shm files on disk.
  const first = await readNativeErrorSteps(profile, nativeId);
  assert.equal(first.steps.length, 1);
  assert.equal(first.steps[0]?.code, 429);
  assert.deepEqual(
    await readdir(convDir),
    [`${nativeId}.db`],
    'readNativeErrorSteps must not create .db-wal or .db-shm when no WAL exists',
  );

  // Even when an external process left a 0-byte .db-wal on disk, readNativeErrorSteps must still
  // use ?immutable=1 (zero .db-shm created, 0-byte .db-wal untouched, cache revision unchanged).
  const emptyWalPath = `${dbPath}-wal`;
  await writeFile(emptyWalPath, Buffer.alloc(0));
  const withEmptyWal = await readNativeErrorSteps(profile, nativeId);
  assert.equal(withEmptyWal, first, '0-byte .db-wal must not bust errorSets cache');
  clearNativeErrorCache();
  const coldWithEmptyWal = await readNativeErrorSteps(profile, nativeId);
  assert.equal(coldWithEmptyWal.steps.length, 1);
  assert.deepEqual(
    (await readdir(convDir)).sort(),
    [`${nativeId}.db`, `${nativeId}.db-wal`].sort(),
    '0-byte .db-wal must still open immutable without creating .db-shm or unlinking .db-wal',
  );
  await unlink(emptyWalPath);

  // When an active writer holds an uncheckpointed WAL transaction, normal readOnly open reads it.
  const activeWriter = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      activeWriter.close();
    } catch {
      // Ignore already closed DB in test cleanup.
    }
  });
  activeWriter.exec('PRAGMA wal_autocheckpoint=0;');
  activeWriter
    .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 17, 3, ?)')
    .run(
      9,
      errorPayload({
        message: 'Verification Required',
        code: 403,
        reason: 'VALIDATION_REQUIRED',
      }),
    );
  const filesDuringWrite = await readdir(convDir);
  assert.ok(
    filesDuringWrite.includes(`${nativeId}.db-wal`),
    `expected active writer to create -wal sidecar, got ${JSON.stringify(filesDuringWrite)}`,
  );

  const live = await readNativeErrorSteps(profile, nativeId);
  assert.deepEqual(
    live.steps.map((s) => s.stepIndex),
    [3, 9],
  );
  activeWriter.close();

  // Cache capacity must hold well over 64 conversations without LRU thrashing.
  assert.ok(NATIVE_ERROR_CACHE_MAX >= 2048);
  assert.ok(NATIVE_ERROR_CACHE_TTL_MS >= 10 * 60_000);
  clearNativeErrorCache();
  for (let i = 0; i < 80; i++) {
    const id = `conv-cache-${String(i).padStart(4, '0')}`;
    seedConversationDb(profile, id, []);
    await readNativeErrorSteps(profile, id);
  }
  assert.equal(getNativeErrorCacheSize(), 80);
});

test('non-error WAL writes keep NativeErrorSet.revision stable so incremental transcript caches never bust', async (t) => {
  const { readTranscriptTailWindow, getAgyTailCacheStats, clearAgyTailCache } =
    await import('../src/transcript-tail-reader.ts');
  const { tryReadIncrementalObservedTail } = await import('../src/transcript-observe-reader.ts');
  const { clearObservedTurnInventoryCache, getObservedTurnInventory } =
    await import('../src/transcript-observed-inventory.ts');
  clearNativeErrorCache();
  clearAgyTailCache();
  clearObservedTurnInventoryCache();

  const rows: string[] = [];
  for (let i = 0; i < 6; i++) {
    rows.push(userRow(i * 2, `question-${i}`));
    rows.push(plannerRow(i * 2 + 1, `answer-${i}`));
  }
  const { root, profile, nativeId } = await setupProfile(rows);
  t.after(() => rm(root, { recursive: true, force: true }));

  const dbPath = join(profile, 'conversations', `${nativeId}.db`);
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  const activeWriter = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      activeWriter.close();
    } catch {
      /* ignore */
    }
  });
  activeWriter.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      step_payload BLOB
    );
  `);
  activeWriter
    .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)')
    .run(1, Buffer.from('normal-step-1'));

  const errsBefore = await readNativeErrorSteps(profile, nativeId);
  assert.equal(errsBefore.steps.length, 0);
  assert.equal(errsBefore.revision, 'none');

  const full1 = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(full1);
  const checkpoint = full1.ranges.map((r) => ({ id: r.id, revision: r.revision }));
  assert.ok(getObservedTurnInventory(filePath));

  // Prime tail cache.
  const tail1 = await readTranscriptTailWindow(profile, nativeId, {
    recentTurns: 4,
    minFileBytes: 0,
  });
  assert.ok(tail1);

  // Append a normal non-error step to the active WAL + a new turn to transcript_full.jsonl.
  activeWriter
    .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)')
    .run(12, Buffer.from('normal-step-12-tool-output'));
  await appendFile(filePath, `${userRow(12, 'question-6')}\n${plannerRow(13, 'answer-6')}\n`);

  const errsAfterNormalWal = await readNativeErrorSteps(profile, nativeId);
  assert.equal(
    errsAfterNormalWal.revision,
    errsBefore.revision,
    'normal non-error WAL mutation must keep NativeErrorSet.revision identical',
  );

  // Incremental observe MUST hit warm observedInventory + incremental tail append!
  const incTail = await tryReadIncrementalObservedTail({
    profile,
    nativeId,
    request: { checkpoint, changedTurns: [], rewritten: false },
    allowed: true,
  });
  assert.ok(incTail, 'tryReadIncrementalObservedTail must succeed across non-error WAL writes');
  assert.ok(incTail.prefixTurns.length >= 2);
  assert.equal(incTail.tailSnapshot.ranges.at(-1)?.id, 'turn-12');
  assert.ok(getAgyTailCacheStats().entries >= 1);

  // Now insert a genuine user-facing ERROR_MESSAGE step (step_type=17): revision MUST change!
  activeWriter
    .prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 17, 3, ?)')
    .run(14, errorPayload(quota));
  const errsAfterRealError = await readNativeErrorSteps(profile, nativeId);
  assert.equal(errsAfterRealError.steps.length, 1);
  assert.notEqual(
    errsAfterRealError.revision,
    errsBefore.revision,
    'new user-facing error step must change NativeErrorSet.revision and invalidate caches',
  );
  const fullWithError = await readTranscriptSnapshot(profile, nativeId);
  assert.equal(fullWithError?.ranges.at(-1)?.status, 'failed');
});

test('cold snapshot and turn-index still seed caches when transcript grows monotonically during read', async (t) => {
  const { clearObservedTurnInventoryCache, getObservedTurnInventory } =
    await import('../src/transcript-observed-inventory.ts');
  const { buildAndPersistTurnIndex, clearAgyTurnIndexCache } =
    await import('../src/transcript-turn-index.ts');
  const { open } = await import('node:fs/promises');
  clearObservedTurnInventoryCache();
  clearAgyTurnIndexCache();

  const rows: string[] = [];
  for (let i = 0; i < 4; i++) {
    rows.push(userRow(i * 2, `q-${i}`));
    rows.push(plannerRow(i * 2 + 1, `a-${i}`));
  }
  const { root, profile, nativeId } = await setupProfile(rows);
  t.after(() => rm(root, { recursive: true, force: true }));

  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );

  // Simulate concurrent monotonic append while buildAndPersistTurnIndex runs: capture stat BEFORE append,
  // append a new line, and pass the pre-append stat snapshot (mirroring growth during the chunk scan).
  const handle = await open(filePath, 'r');
  try {
    const beforeInfo = await handle.stat({ bigint: true });
    await appendFile(filePath, `${userRow(8, 'q-4')}\n${plannerRow(9, 'a-4')}\n`);
    const built = await buildAndPersistTurnIndex(profile, nativeId, filePath, handle, beforeInfo);
    assert.ok(
      built,
      'buildAndPersistTurnIndex must persist valid prefix index across monotonic same-inode append',
    );
    assert.equal(built.size, Number(beforeInfo.size));
    assert.equal(built.turns.length, 4);
  } finally {
    await handle.close();
  }

  // Also verify cold readTranscriptSnapshot seeds observedInventoryCache.
  const snap = await readTranscriptSnapshot(profile, nativeId);
  assert.ok(snap);
  assert.equal(getObservedTurnInventory(filePath)?.turns.length, 5);
});

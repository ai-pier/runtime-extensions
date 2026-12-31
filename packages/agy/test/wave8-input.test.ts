import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import { createAppOverlay, capturePendingTurnAnchor } from '../src/app-overlay.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import {
  clearImageAssetIndexCache,
  clearInputBindingCache,
  computeLegacyV1ImageKey,
  computeStableNativeImageKey,
  getImageAssetStats,
  IMAGE_KEY_PATTERN,
  loadSessionInputBindings,
  stageInputBinding,
} from '../src/input-binding/index.ts';
import {
  buildSnapshotFromRows,
  formatPromptWithImagePaths,
  readStoredImage,
} from '../src/store.ts';
import {
  getAgyTranscriptCacheStats,
  invalidateTranscriptCacheForFile,
} from '../src/transcript-reader.ts';
import { clearAgyTailCache, getAgyTailCacheStats } from '../src/transcript-tail-reader.ts';
import { seedAppDb } from './app-fixture.ts';

// Minimal valid raster magic headers with distinct trailing pixel bytes.
function makePng(tag: number): Buffer {
  return Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    tag & 0xff,
  ]);
}

function makeJpeg(tag: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, tag & 0xff]);
}

function userStep(stepIndex: number, content: string, createdAt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>`,
  });
}

function nativeImageUserStep(
  stepIndex: number,
  text: string,
  imagePaths: readonly string[],
  createdAt: string,
): string {
  const metaLines = imagePaths.map((p) => `- ${p}`).join('\n');
  const content = `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded ${imagePaths.length} image(s):\n${metaLines}\n</ADDITIONAL_METADATA>`;
  return JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content,
  });
}

function modelStep(stepIndex: number, text: string, createdAt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: createdAt,
    model: 'gemini-4-neon-high',
    content: text,
  });
}

function toolStep(stepIndex: number, output: string, createdAt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: createdAt,
    tool_call: {
      id: `call-${stepIndex}`,
      name: 'run_command',
      arguments_json: JSON.stringify({ CommandLine: `echo step-${stepIndex}` }),
    },
    content: output,
  });
}

function extractUploadedImagePathsFromPrompt(promptText: string): string[] {
  return promptText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
}

test('B2 pure-memory reproduction: pending overlay key and flushed native transcript key are identical and turnId-free (0x 404)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wave8-b2-mem-'));
  const profile = join(root, 'antigravity');
  const nativeId = randomUUID();
  const uploadDir = join(profile, 'brain', nativeId, '.user_uploaded');
  await mkdir(uploadDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const imgBytes = makePng(0x11);
  const imgPath = join(uploadDir, 'pier-100-0-deadbeef.png');
  await writeFile(imgPath, imgBytes);

  const overlay = createAppOverlay(profile, { now: () => 1_700_000_000_000 });
  overlay.enqueuePendingTurn(nativeId, {
    baseTurnCount: 0,
    turnId: 'pending-volatile-1',
    requestId: 'req-img-mem',
    text: 'inspect screenshot',
    uploadedImages: [{ path: imgPath, name: 'shot.png', mediaType: 'image/png' }],
    startedAt: '2026-12-30T00:00:00Z',
  });

  // 1. While pending, overlay emits a 64-hex stable key that does NOT include pending.turnId.
  const pendingSnap = overlay.applyOverlay(
    nativeId,
    {
      revision: 'rev-0',
      bytes: 0,
      messages: [],
      ranges: [],
      toolBodies: new Map(),
      images: new Map(),
    },
    { isRunning: true },
  );
  const pendingImgMsg = pendingSnap.messages.find((m) => m.presentation?.kind === 'attachment');
  assert.ok(pendingImgMsg?.presentation?.kind === 'attachment');
  const pendingKey = pendingImgMsg.presentation.imageKey!;
  assert.match(pendingKey, IMAGE_KEY_PATTERN);
  assert.equal(pendingKey, computeStableNativeImageKey(nativeId, imgPath));
  const pendingRead = await readStoredImage(profile, nativeId, pendingSnap, pendingKey);
  assert.deepEqual(Buffer.from(pendingRead), imgBytes);

  // 2. Native transcript flushes under a totally different turnId (`turn-42`).
  const diskSnapshot = buildSnapshotFromRows(
    nativeId,
    [
      {
        step_index: 42,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-30T00:00:01Z',
        content: `<USER_REQUEST>\n${formatPromptWithImagePaths('inspect screenshot', [imgPath])}\n</USER_REQUEST>`,
      },
    ],
    'rev-1',
    512,
  );
  const settledSnap = overlay.applyOverlay(nativeId, diskSnapshot, { isRunning: true });
  assert.equal(settledSnap.messages.filter((m) => m.provisional).length, 0);
  const nativeImgMsg = settledSnap.messages.find((m) => m.presentation?.kind === 'attachment');
  assert.ok(nativeImgMsg?.presentation?.kind === 'attachment');
  const nativeKey = nativeImgMsg.presentation.imageKey!;

  // Pending key and native key are 100% identical; browser request with old key never 404s.
  assert.equal(nativeKey, pendingKey);
  assert.equal(settledSnap.images.has(pendingKey), true);
  assert.equal(nativeImgMsg.sourceMessageId, 'req-img-mem');

  const nativeRead = await readStoredImage(profile, nativeId, settledSnap, pendingKey);
  assert.deepEqual(Buffer.from(nativeRead), imgBytes);
});

test('B2 end-to-end send (1 image, pure image, 3 images) & create with image: commit-before-send, 0x 404 across transitions & cold restart direct index read', async (t) => {
  clearImageAssetIndexCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'wave8-b2-e2e-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  const createdId = randomUUID();
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Image Stability Chat',
      updatedAt: '2026-12-30 01:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);

  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    transcriptPath,
    [userStep(0, 'hello', '2026-12-30T01:00:00Z'), modelStep(1, 'hi', '2026-12-30T01:00:01Z')].join(
      '\n',
    ) + '\n',
  );

  let fakeNow = Date.parse('2026-12-30T01:01:00Z');
  const sentPayloads: string[] = [];
  let stagedCheckPassedInBridge = false;
  let assetIndexReadableBeforeBridgeSend = false;

  const bridge: AgyAppBridge = {
    async health() {
      return {
        ok: true,
        protocolVersion: 1,
        canSend: true,
        canCreate: true,
        projectCwd: work,
      };
    },
    async send(input) {
      sentPayloads.push(input.text);
      // Verify staged binding and committed asset index are ALREADY durable before native send.
      const persisted = await loadSessionInputBindings(profile, input.conversationId);
      if (persisted.some((r) => r.state === 'staged')) {
        stagedCheckPassedInBridge = true;
      }
      const assetStats = getImageAssetStats();
      if (assetStats.commits > 0) {
        assetIndexReadableBeforeBridgeSend = true;
      }
      return { conversationId: input.conversationId };
    },
    async create(input) {
      sentPayloads.push(input.text);
      return { conversationId: createdId };
    },
  };

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId, createdId]),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  const png1 = makePng(0x21);
  const png2 = makePng(0x22);
  const jpg3 = makeJpeg(0x23);

  // Case 1: Text + 1 image
  const req1 = randomUUID();
  await adapter.send!(
    nativeId,
    'check single image',
    [{ mediaType: 'image/png', data: png1.toString('base64') }],
    undefined,
    { requestId: req1 },
  );
  assert.equal(stagedCheckPassedInBridge, true, 'InputBinding must be staged BEFORE bridge.send()');
  assert.equal(
    assetIndexReadableBeforeBridgeSend,
    true,
    'Image asset index must be committed BEFORE bridge.send()',
  );

  const pendingDetail1 = await adapter.read(nativeId);
  const pendingAtt1 = pendingDetail1.messages.find(
    (m) => m.provisional && m.presentation?.kind === 'attachment',
  );
  assert.ok(pendingAtt1?.presentation?.kind === 'attachment');
  const key1 = pendingAtt1.presentation.imageKey!;
  assert.match(key1, IMAGE_KEY_PATTERN);
  assert.deepEqual(Buffer.from(await adapter.readImage!(nativeId, key1)), png1);

  // Case 2: Pure image (empty text)
  const req2 = randomUUID();
  fakeNow += 1_000;
  await adapter.send!(
    nativeId,
    '',
    [{ mediaType: 'image/png', data: png2.toString('base64') }],
    undefined,
    { requestId: req2 },
  );

  // Case 3: Multi-image (3 images)
  const req3 = randomUUID();
  fakeNow += 1_000;
  await adapter.send!(
    nativeId,
    'three images',
    [
      { mediaType: 'image/png', data: png1.toString('base64') },
      { mediaType: 'image/png', data: png2.toString('base64') },
      { mediaType: 'image/jpeg', data: jpg3.toString('base64') },
    ],
    undefined,
    { requestId: req3 },
  );

  const pendingBeforeFlush = await adapter.read(nativeId);
  const pendingKeysByReq = new Map<string, string[]>();
  for (const msg of pendingBeforeFlush.messages) {
    if (!msg.provisional || msg.presentation?.kind !== 'attachment' || !msg.sourceMessageId) {
      continue;
    }
    const list = pendingKeysByReq.get(msg.sourceMessageId) ?? [];
    list.push(msg.presentation.imageKey!);
    pendingKeysByReq.set(msg.sourceMessageId, list);
  }
  assert.equal(pendingKeysByReq.get(req1)?.length, 1);
  assert.equal(pendingKeysByReq.get(req2)?.length, 1);
  assert.equal(pendingKeysByReq.get(req3)?.length, 3);
  const allPendingKeys = [
    ...(pendingKeysByReq.get(req1) ?? []),
    ...(pendingKeysByReq.get(req2) ?? []),
    ...(pendingKeysByReq.get(req3) ?? []),
  ];
  assert.equal(new Set(allPendingKeys).size, 5, 'Every uploaded image must get a unique assetId');

  // Flush all 3 native turns to transcript_full.jsonl with real uploaded paths.
  await appendFile(
    transcriptPath,
    [
      userStep(2, sentPayloads[0]!, '2026-12-30T01:01:05Z'),
      modelStep(3, 'handled single', '2026-12-30T01:01:06Z'),
      userStep(4, sentPayloads[1]!, '2026-12-30T01:01:10Z'),
      modelStep(5, 'handled pure', '2026-12-30T01:01:11Z'),
      userStep(6, sentPayloads[2]!, '2026-12-30T01:01:15Z'),
      modelStep(7, 'handled three', '2026-12-30T01:01:16Z'),
    ].join('\n') + '\n',
  );

  const settledDetail = await adapter.read(nativeId);
  assert.equal(settledDetail.messages.filter((m) => m.provisional).length, 0);

  const nativeKeysByReq = new Map<string, string[]>();
  for (const msg of settledDetail.messages) {
    if (msg.presentation?.kind !== 'attachment' || !msg.sourceMessageId) continue;
    const list = nativeKeysByReq.get(msg.sourceMessageId) ?? [];
    list.push(msg.presentation.imageKey!);
    nativeKeysByReq.set(msg.sourceMessageId, list);
  }
  assert.deepEqual(nativeKeysByReq.get(req1), pendingKeysByReq.get(req1));
  assert.deepEqual(nativeKeysByReq.get(req2), pendingKeysByReq.get(req2));
  assert.deepEqual(nativeKeysByReq.get(req3), pendingKeysByReq.get(req3));

  // Verify every published key is readable with 0x 404.
  for (const k of allPendingKeys) {
    const bytes = await adapter.readImage!(nativeId, k);
    assert.ok(bytes.length > 0);
  }

  // Case 4: Cold restart on a brand-new adapter instance — readImage directly by key WITHOUT list() or read()!
  await adapter.close?.();
  clearImageAssetIndexCache();
  clearInputBindingCache();
  clearAgyTailCache();

  const freshProfileCopy = await mkdtemp(join(tmpdir(), 'wave8-b2-cold-'));
  // Instead of copying, use a brand-new adapter pointing at the same profile + clear transcript snapshot cache by using a unique symlink/fresh session?
  // Wait: readSessionImageByKey reads directly from disk index; verify cold adapter does NOT call readTranscriptSnapshot.
  await rm(freshProfileCopy, { recursive: true, force: true });

  const coldAdapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId, createdId]),
    now: () => fakeNow + 5_000,
  });
  t.after(() => coldAdapter.close?.());

  const statsBeforeColdRead = getImageAssetStats();
  const coldBytes1 = await coldAdapter.readImage!(nativeId, key1);
  assert.deepEqual(Buffer.from(coldBytes1), png1);
  assert.equal(getImageAssetStats().directIndexHits, statsBeforeColdRead.directIndexHits + 1);
  assert.equal(
    getImageAssetStats().coldHistoryScans,
    statsBeforeColdRead.coldHistoryScans,
    'Indexed upload image must be served in O(1) without scanning transcript',
  );

  // Case 5: create() with image shares identical assetId across pending and native disk flush.
  const createReq = randomUUID();
  await coldAdapter.create!(
    work,
    'brand new with image',
    [{ mediaType: 'image/jpeg', data: jpg3.toString('base64') }],
    undefined,
    { requestId: createReq },
  );
  const createdPending = await coldAdapter.read(createdId);
  const createdAtt = createdPending.messages.find(
    (m) => m.provisional && m.presentation?.kind === 'attachment',
  );
  assert.ok(createdAtt?.presentation?.kind === 'attachment');
  const createdKey = createdAtt.presentation.imageKey!;
  assert.match(createdKey, IMAGE_KEY_PATTERN);
  assert.deepEqual(Buffer.from(await coldAdapter.readImage!(createdId, createdKey)), jpg3);

  const createdLogs = join(profile, 'brain', createdId, '.system_generated', 'logs');
  await mkdir(createdLogs, { recursive: true });
  await writeFile(
    join(createdLogs, 'transcript_full.jsonl'),
    userStep(0, sentPayloads.at(-1)!, '2026-12-30T01:02:00Z') + '\n',
  );
  const createdSettled = await coldAdapter.read(createdId);
  assert.equal(createdSettled.messages.filter((m) => m.provisional).length, 0);
  const createdNativeAtt = createdSettled.messages.find(
    (m) => m.presentation?.kind === 'attachment',
  );
  assert.ok(createdNativeAtt?.presentation?.kind === 'attachment');
  assert.equal(createdNativeAtt.presentation.imageKey, createdKey);
  assert.equal(createdNativeAtt.sourceMessageId, createReq);
  assert.deepEqual(Buffer.from(await coldAdapter.readImage!(createdId, createdKey)), jpg3);
});

test('B2 cold native history image, single legacy v1 compatibility boundary, strict security rejections, and delivery_unknown vs send failure cleanup', async (t) => {
  clearImageAssetIndexCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'wave8-b2-sec-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  const outsideDir = join(root, 'outside-secret');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Cold History & Security',
      updatedAt: '2026-12-30 02:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      appDataDir: basename(profile),
    },
  ]);

  const brainDir = join(profile, 'brain', nativeId);
  const logsDir = join(brainDir, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });

  const nativePng = makePng(0x77);
  const nativeImgPath = join(brainDir, 'native-shot.png');
  await writeFile(nativeImgPath, nativePng);

  const outsideSecretPng = join(outsideDir, 'secret.png');
  await writeFile(outsideSecretPng, makePng(0x99));
  const escapedSymlink = join(brainDir, 'escape-link.png');
  await symlink(outsideSecretPng, escapedSymlink);

  const fakePngPath = join(brainDir, 'not-an-image.png');
  await writeFile(fakePngPath, Buffer.from('plain text masquerading as png'));

  const deletedPngPath = join(brainDir, 'deleted.png');
  await writeFile(deletedPngPath, makePng(0x55));

  await writeFile(
    transcriptPath,
    [
      nativeImageUserStep(
        10,
        'history shot',
        [nativeImgPath, escapedSymlink, fakePngPath, deletedPngPath],
        '2026-12-30T02:00:00Z',
      ),
      modelStep(11, 'ok', '2026-12-30T02:00:01Z'),
    ].join('\n') + '\n',
  );

  let sendMode: 'ok' | 'unknown' | 'fail' = 'unknown';
  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send() {
      if (sendMode === 'unknown') {
        throw new PierError('delivery_unknown', 'socket closed after write', 503);
      }
      if (sendMode === 'fail') {
        throw new PierError('agy_app_send_failed', 'explicit bridge reject', 502);
      }
      return { conversationId: nativeId };
    },
    async create() {
      return { conversationId: nativeId };
    },
  };

  const legacyEvents: unknown[] = [];
  const diag = channel('ai-pier.agy.image-assets');
  const onDiag = (msg: unknown) => legacyEvents.push(msg);
  diag.subscribe(onDiag);
  t.after(() => diag.unsubscribe(onDiag));

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter.close?.());

  // 1. Cold read of native history image (never uploaded via Pier) via stable v2 key WITHOUT full transcript snapshot.
  const stableNativeKey = computeStableNativeImageKey(nativeId, nativeImgPath);
  const bytesV2 = await adapter.readImage!(nativeId, stableNativeKey);
  assert.deepEqual(Buffer.from(bytesV2), nativePng);
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'Cold image read must not materialize full TranscriptSnapshot',
  );

  // 2. Single versioned legacy v1 compatibility boundary resolves legacy turnId-based key with observability.
  const legacyV1Key = computeLegacyV1ImageKey(nativeId, 'turn-10', nativeImgPath);
  assert.notEqual(legacyV1Key, stableNativeKey);
  const hitsBefore = getImageAssetStats().legacyV1Hits;
  const bytesV1 = await adapter.readImage!(nativeId, legacyV1Key);
  assert.deepEqual(Buffer.from(bytesV1), nativePng);
  assert.equal(getImageAssetStats().legacyV1Hits, hitsBefore + 1);
  assert.ok(
    legacyEvents.some(
      (evt) =>
        typeof evt === 'object' &&
        evt !== null &&
        (evt as { stage?: string }).stage === 'legacy-key-hit',
    ),
  );

  // 3. Security negative checks: invalid key, symlink escape, non-raster bytes (415), deleted file (404).
  await assert.rejects(
    () => adapter.readImage!(nativeId, '../etc/passwd'),
    (err: unknown) =>
      err instanceof PierError && err.code === 'image_unavailable' && err.status === 404,
  );
  await assert.rejects(
    () => adapter.readImage!(nativeId, computeStableNativeImageKey(nativeId, escapedSymlink)),
    (err: unknown) =>
      err instanceof PierError && err.code === 'image_unavailable' && err.status === 404,
  );
  await assert.rejects(
    () => adapter.readImage!(nativeId, computeStableNativeImageKey(nativeId, fakePngPath)),
    (err: unknown) => err instanceof PierError && err.code === 'image_format' && err.status === 415,
  );
  const deletedKey = computeStableNativeImageKey(nativeId, deletedPngPath);
  await unlink(deletedPngPath);
  await assert.rejects(
    () => adapter.readImage!(nativeId, deletedKey),
    (err: unknown) =>
      err instanceof PierError && err.code === 'image_unavailable' && err.status === 404,
  );

  // 4. delivery_unknown preserves uploaded image & marks persisted binding delivery_unknown.
  const unknownReq = randomUUID();
  sendMode = 'unknown';
  await assert.rejects(
    () =>
      adapter.send!(
        nativeId,
        'uncertain send',
        [{ mediaType: 'image/png', data: makePng(0x88).toString('base64') }],
        undefined,
        { requestId: unknownReq },
      ),
    (err: unknown) => err instanceof PierError && err.code === 'delivery_unknown',
  );
  const bindingsAfterUnknown = await loadSessionInputBindings(profile, nativeId);
  const unknownRecord = bindingsAfterUnknown.find((b) => b.requestId === unknownReq);
  assert.ok(unknownRecord);
  assert.equal(unknownRecord.state, 'delivery_unknown');
  assert.equal(unknownRecord.attachments.length, 1);
  await access(unknownRecord.attachments[0]!.path);
  const keptAssetBytes = await adapter.readImage!(nativeId, unknownRecord.attachments[0]!.assetId);
  assert.deepEqual(Buffer.from(keptAssetBytes), makePng(0x88));

  // 5. Confirmed native failure cleans up uploaded file, asset index entry, and staged binding.
  const failReq = randomUUID();
  sendMode = 'fail';
  await assert.rejects(
    () =>
      adapter.send!(
        nativeId,
        'rejected send',
        [{ mediaType: 'image/png', data: makePng(0x89).toString('base64') }],
        undefined,
        { requestId: failReq },
      ),
    (err: unknown) => err instanceof PierError && err.code === 'agy_app_send_failed',
  );
  const bindingsAfterFail = await loadSessionInputBindings(profile, nativeId);
  assert.equal(
    bindingsAfterFail.some((b) => b.requestId === failReq),
    false,
    'Confirmed bridge failure must abort staged binding',
  );
});

test('B1 deterministic ordering, out-of-order native-before-ACK, cross-restart recovery, requestId conflict, ambiguity guard, bridgeGroupId & steer anchor', async (t) => {
  clearImageAssetIndexCache();
  clearInputBindingCache();
  const root = await mkdtemp(join(tmpdir(), 'wave8-b1-order-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'B1 Ordering & Ambiguity',
      updatedAt: '2026-12-30 03:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);

  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    transcriptPath,
    [
      userStep(0, 'seed', '2026-12-30T03:00:00Z'),
      modelStep(1, 'ready', '2026-12-30T03:00:01Z'),
    ].join('\n') + '\n',
  );

  let fakeNow = Date.parse('2026-12-30T03:01:00Z');
  let holdBridgeResolve: (() => void) | undefined;
  let capturedPromptInBridge = '';
  let bridgeNextHint: { nativeGroupId?: string } = {};

  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send(input) {
      capturedPromptInBridge = input.text;
      if (holdBridgeResolve) {
        await new Promise<void>((resolve) => {
          const done = holdBridgeResolve!;
          holdBridgeResolve = () => {
            done();
            resolve();
          };
        });
      }
      const hint = bridgeNextHint;
      bridgeNextHint = {};
      return { conversationId: input.conversationId, ...hint };
    },
    async create() {
      return { conversationId: nativeId };
    },
  };

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  // 1. Out-of-order: native flushes image+text to disk BEFORE bridge.send() resolves ACK!
  const reqOutOfOrder = randomUUID();
  const imgA = makePng(0x31);
  let releaseBridge: (() => void) | undefined;
  const enteredBridge = new Promise<void>((resolve) => {
    holdBridgeResolve = resolve;
  });
  const pendingSendPromise = adapter.send!(
    nativeId,
    'out of order image',
    [{ mediaType: 'image/png', data: imgA.toString('base64') }],
    undefined,
    { requestId: reqOutOfOrder },
  );
  // Wait until bridge.send() is entered (stageInputBinding already committed on disk).
  await new Promise<void>((resolve) => {
    const check = () => {
      if (capturedPromptInBridge) {
        releaseBridge = holdBridgeResolve;
        resolve();
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });
  const uploadedPaths = extractUploadedImagePathsFromPrompt(capturedPromptInBridge);
  assert.equal(uploadedPaths.length, 1);

  // Native flushes to disk BEFORE ACK!
  await appendFile(
    transcriptPath,
    [
      userStep(2, capturedPromptInBridge, '2026-12-30T03:01:02Z'),
      modelStep(3, 'got it early', '2026-12-30T03:01:03Z'),
    ].join('\n') + '\n',
  );

  // Read BEFORE bridge ACK resolves: staged binding proves uploaded-asset-match -> bound with 0 duplicates!
  const preAckDetail = await adapter.read(nativeId);
  const oooMsgs = preAckDetail.messages.filter((m) => m.sourceMessageId === reqOutOfOrder);
  assert.equal(oooMsgs.length, 2, 'text + image must both bind to reqOutOfOrder before ACK');
  assert.equal(preAckDetail.messages.filter((m) => m.provisional).length, 0);

  // Release bridge ACK late -> must NOT re-enqueue a duplicate provisional bubble!
  releaseBridge?.();
  await enteredBridge;
  holdBridgeResolve = undefined;
  await pendingSendPromise;

  const postAckDetail = await adapter.read(nativeId);
  assert.equal(postAckDetail.messages.filter((m) => m.provisional).length, 0);
  assert.equal(
    postAckDetail.messages.filter((m) => m.text === 'out of order image').length,
    1,
    'Late ACK must not duplicate already-bound user message',
  );

  // 2. Duplicate requestId: same fingerprint is idempotent; different fingerprint rejects with 409.
  const dupReq = randomUUID();
  await stageInputBinding({
    profile,
    nativeId,
    requestId: dupReq,
    pendingTurnId: 'pending-dup',
    baseTurnCount: 2,
    text: 'same payload',
    uploadedImages: [],
    startedAt: '2026-12-30T03:01:10Z',
  });
  const idempotent = await stageInputBinding({
    profile,
    nativeId,
    requestId: dupReq,
    pendingTurnId: 'pending-dup-2',
    baseTurnCount: 2,
    text: 'same payload',
    uploadedImages: [],
    startedAt: '2026-12-30T03:01:10Z',
  });
  assert.equal(idempotent.requestId, dupReq);
  await assert.rejects(
    () =>
      stageInputBinding({
        profile,
        nativeId,
        requestId: dupReq,
        pendingTurnId: 'pending-dup-3',
        baseTurnCount: 2,
        text: 'conflicting payload',
        uploadedImages: [],
        startedAt: '2026-12-30T03:01:10Z',
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'request_id_conflict' && err.status === 409,
  );

  // 3. Bridge optional nativeGroupId hint binds deterministically via `bridge-group-id`.
  const bridgeHintReq = randomUUID();
  bridgeNextHint = { nativeGroupId: 'turn-4/step-4' };
  await adapter.send!(nativeId, 'with bridge hint', undefined, undefined, {
    requestId: bridgeHintReq,
  });
  await appendFile(
    transcriptPath,
    [
      userStep(4, 'with bridge hint', '2026-12-30T03:01:15Z'),
      modelStep(5, 'ack hint', '2026-12-30T03:01:16Z'),
    ].join('\n') + '\n',
  );
  const afterBridgeHint = await adapter.read(nativeId);
  const hintedMsg = afterBridgeHint.messages.find((m) => m.id === 'turn-4/step-4');
  assert.equal(hintedMsg?.sourceMessageId, bridgeHintReq);

  // 4. External bypass concurrent same-text input -> marks ambiguous, claims NEITHER, 0 duplicate provisional, 0 hidden markers.
  const ambReq = randomUUID();
  await adapter.send!(nativeId, 'please continue', undefined, undefined, { requestId: ambReq });
  assert.equal(
    capturedPromptInBridge,
    'please continue',
    'User text must NEVER have hidden markers injected',
  );
  // Two identical text-only groups land concurrently (Pier + external bypass).
  await appendFile(
    transcriptPath,
    [
      userStep(6, 'please continue', '2026-12-30T03:01:20Z'),
      modelStep(7, 'first reply', '2026-12-30T03:01:21Z'),
      userStep(8, 'please continue', '2026-12-30T03:01:22Z'),
      modelStep(9, 'second reply', '2026-12-30T03:01:23Z'),
    ].join('\n') + '\n',
  );
  const afterAmbiguous = await adapter.read(nativeId);
  assert.equal(
    afterAmbiguous.messages.filter((m) => m.provisional).length,
    0,
    'Ambiguous request must not draw a duplicate provisional text bubble',
  );
  assert.equal(
    afterAmbiguous.messages.filter((m) => m.sourceMessageId === ambReq).length,
    0,
    'Ambiguous external concurrent input must NEVER be falsely claimed',
  );
  // Allow async resolution persistence to flush, then assert persisted state is `ambiguous`.
  await new Promise((r) => setTimeout(r, 20));
  const persistedBindings = await loadSessionInputBindings(profile, nativeId);
  const ambRecord = persistedBindings.find((b) => b.requestId === ambReq);
  assert.equal(ambRecord?.state, 'ambiguous');
  assert.equal(ambRecord?.ambiguityReason, 'ambiguous_external_input');

  // 5. Cross-restart recovery: brand-new adapter instance reads by nativeId directly (no list()) and restores bindings!
  await adapter.close?.();
  clearImageAssetIndexCache();
  clearInputBindingCache();
  const restarted = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
    now: () => fakeNow + 10_000,
  });
  t.after(() => restarted.close?.());

  const recoveredDetail = await restarted.read(nativeId);
  assert.equal(
    recoveredDetail.messages.filter((m) => m.sourceMessageId === reqOutOfOrder).length,
    2,
    'Restarted adapter must restore bound sourceMessageId for text+image without list()',
  );
  assert.equal(
    recoveredDetail.messages.find((m) => m.id === 'turn-4/step-4')?.sourceMessageId,
    bridgeHintReq,
    'Restarted adapter must restore bridge-group-id binding without list()',
  );
  assert.equal(
    recoveredDetail.messages.filter((m) => m.sourceMessageId === ambReq).length,
    0,
    'Restarted adapter must keep ambiguous request unclaimed',
  );

  // 6. capturePendingTurnAnchor skips trailing `pending-*` ranges (steer anchor safety).
  const anchor = capturePendingTurnAnchor({
    messages: [
      {
        id: 'step-8',
        turnId: 'turn-8',
        nativeType: 'userMessage',
        role: 'user',
        text: 'hello',
        at: '2026-12-30T03:01:22Z',
      },
      {
        id: 'pending-abcd/user',
        turnId: 'pending-abcd',
        nativeType: 'userMessage',
        role: 'user',
        text: 'pending follow-up',
        at: '2026-12-30T03:01:25Z',
        provisional: true,
      },
    ],
    ranges: [
      {
        id: 'turn-8',
        start: 0,
        end: 1,
        status: 'running',
        startedAt: '2026-12-30T03:01:22Z',
        revision: 'r8',
        previousRevision: '',
      },
      {
        id: 'pending-abcd',
        start: 1,
        end: 2,
        status: 'running',
        startedAt: '2026-12-30T03:01:25Z',
        revision: 'pending:pending-abcd:2',
        previousRevision: 'r8',
      },
    ],
  });
  assert.equal(anchor?.lastTurnId, 'turn-8');
  assert.equal(anchor?.lastTurnNumber, 8);
  assert.equal(anchor?.lastGroupKey, 'step-8');
});

test('Pillar 3 (L3): proseOnly decouples from bypassCache and active pending overlay reuses bounded tail/observeTail on >2 MiB sessions', async (t) => {
  clearImageAssetIndexCache();
  clearInputBindingCache();
  clearAgyTailCache();
  const root = await mkdtemp(join(tmpdir(), 'wave8-l3-light-read-'));
  const profile = join(root, 'antigravity');
  const work = join(root, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = randomUUID();
  seedAppDb(profile, [
    {
      id: nativeId,
      cwd: work,
      title: 'Large Session >2MiB',
      updatedAt: '2026-12-30 04:00:00+00:00',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      appDataDir: basename(profile),
    },
  ]);

  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await mkdir(logsDir, { recursive: true });

  // Generate 12 turns totaling > 2.3 MiB so the reverse tail-window (> 2 MiB) engages.
  const lines: string[] = [];
  const bigToolPayload = 'X'.repeat(210 * 1024);
  for (let turn = 0; turn < 12; turn++) {
    const baseStep = turn * 3;
    const sec = String(turn).padStart(2, '0');
    lines.push(userStep(baseStep, `question turn ${turn}`, `2026-12-30T04:00:${sec}Z`));
    lines.push(toolStep(baseStep + 1, bigToolPayload, `2026-12-30T04:00:${sec}Z`));
    lines.push(modelStep(baseStep + 2, `answer turn ${turn}`, `2026-12-30T04:00:${sec}Z`));
  }
  await writeFile(transcriptPath, lines.join('\n') + '\n');

  let fakeNow = Date.parse('2026-12-30T04:05:00Z');
  const bridge: AgyAppBridge = {
    async health() {
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
    },
    async send(input) {
      return { conversationId: input.conversationId };
    },
    async create() {
      return { conversationId: nativeId };
    },
  };

  const adapter = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set([nativeId]),
    now: () => fakeNow,
  });
  t.after(() => adapter.close?.());

  // 1. proseOnly=true with bypassCache=false must use bounded prose read (never populate full snapshot cache).
  const proseDetail = await adapter.read(nativeId, { proseOnly: true, bypassCache: false });
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'proseOnly=true, bypassCache=false must not build full TranscriptSnapshot',
  );
  assert.ok(proseDetail.messages.some((m) => m.text.includes('answer turn 11')));
  assert.equal(
    proseDetail.messages.some((m) => m.nativeType === 'toolCall' || m.nativeType === 'toolResult'),
    false,
    'proseOnly read must omit tool calls/results',
  );

  // 2. Send a follow-up (creating an active pending turn with baseAnchor) on this >2 MiB session.
  const pendingReq = randomUUID();
  await adapter.send!(nativeId, 'lightweight follow-up', undefined, undefined, {
    requestId: pendingReq,
  });

  // 3. Bounded recentTurns read WITH active pending overlay must reuse tail directly (NO full snapshot!).
  const tailWithPending = await adapter.read(nativeId, {
    recentTurns: 4,
    toolBodies: 'on-demand',
  });
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'Pending overlay on >2 MiB session must reuse bounded tail without full snapshot rebuild',
  );
  assert.equal(getAgyTailCacheStats().hasState(transcriptPath), true);
  assert.equal(tailWithPending.messages.filter((m) => m.provisional).length, 1);
  assert.equal(tailWithPending.messages.at(-1)?.sourceMessageId, pendingReq);
  assert.ok(
    tailWithPending.history?.before,
    'tail page must preserve before cursor for older history',
  );

  // 4. Flush pending turn to disk, then verify lookup() & list() settle it via bounded tail (no full snapshot!).
  await appendFile(
    transcriptPath,
    [
      userStep(36, 'lightweight follow-up', '2026-12-30T04:05:10Z'),
      modelStep(37, 'lightweight answer', '2026-12-30T04:05:11Z'),
    ].join('\n') + '\n',
  );
  await adapter.lookup(nativeId);
  await adapter.list();
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'lookup()/list() pending settlement must use bounded tail instead of full snapshot',
  );

  const settledTail = await adapter.read(nativeId, { recentTurns: 4, toolBodies: 'on-demand' });
  assert.equal(settledTail.messages.filter((m) => m.provisional).length, 0);
  const settledMsg = settledTail.messages.find((m) => m.text === 'lightweight follow-up');
  assert.equal(settledMsg?.sourceMessageId, pendingReq);
  assert.equal(getAgyTranscriptCacheStats().hasSnapshot(transcriptPath), false);

  // 5. Incremental readObserved WITH an active pending overlay reuses observeTail without rebuilding full snapshot!
  const baselineObserved = await adapter.readObserved!(nativeId, {
    changedTurns: [],
    rewritten: false,
  });
  const checkpoint = baselineObserved.history?.turns ?? [];
  assert.ok(checkpoint.length >= 13);
  invalidateTranscriptCacheForFile(transcriptPath);
  assert.equal(getAgyTranscriptCacheStats().hasSnapshot(transcriptPath), false);

  const pendingReq2 = randomUUID();
  fakeNow += 2_000;
  await adapter.send!(nativeId, 'observed pending follow-up', undefined, undefined, {
    requestId: pendingReq2,
  });
  const observedWithPending = await adapter.readObserved!(nativeId, {
    checkpoint,
    changedTurns: [],
    rewritten: false,
  });
  assert.equal(
    getAgyTranscriptCacheStats().hasSnapshot(transcriptPath),
    false,
    'readObserved with checkpoint and active pending turn must reuse observeTail without full snapshot',
  );
  assert.equal(observedWithPending.detail.messages.filter((m) => m.provisional).length, 1);
  assert.ok(
    (observedWithPending.history?.turns.length ?? 0) >= 14,
    'observed turn inventory must preserve all prefix turns alongside active pending turn',
  );
});

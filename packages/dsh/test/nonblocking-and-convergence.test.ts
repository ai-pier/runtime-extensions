import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import type { LiveMessage, NativeChange, NativeStreamUpdate } from '@ai-pier/core';
import { liveHistory, projectLiveTranscript } from '@ai-pier/core/live';
import { createDshAdapter } from '../src/index.ts';

const mockScript = fileURLToPath(new URL('./mock-dsh-acp.mjs', import.meta.url));

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (v: T) => boolean,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

test('P0 non-blocking create/send: returns Receipt in <200ms while [SLOW] runs, interrupt cancels immediately with 0 unhandledRejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-nonblocking-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });
  const changes: NativeChange[] = [];
  const stopObserve = await adapter.observe!((hint) => changes.push(hint));

  try {
    // Pre-prompt validation still fails synchronously before returning Receipt.
    await assert.rejects(() => adapter.create!(join(root, 'missing-dir'), 'hello'), {
      code: 'invalid_request',
      status: 400,
    });

    // Warm up ACP subprocess so the latency measurement isolates prompt dispatch.
    const warmup = await adapter.create!(workDir, 'Warmup quick turn', [], undefined, {
      requestId: 'req-warmup',
    });
    assert.equal(warmup.turnId, 'turn-1');
    await waitFor(
      () => adapter.read(warmup.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );

    // 1. Non-blocking send() on long-running [SLOW] prompt returns Receipt in <200ms.
    const t0 = performance.now();
    const slowReceipt = await adapter.send(
      warmup.nativeId,
      'Long running task [SLOW]',
      [],
      undefined,
      { requestId: 'req-slow-nonblock' },
    );
    const sendElapsedMs = performance.now() - t0;
    assert.equal(slowReceipt.nativeId, warmup.nativeId);
    assert.equal(slowReceipt.turnId, 'turn-2');
    assert.equal(slowReceipt.clientMessageId, 'req-slow-nonblock');
    assert.ok(
      sendElapsedMs < 200,
      `send() must return Receipt immediately without awaiting session/prompt (took ${sendElapsedMs.toFixed(1)}ms)`,
    );

    // Concurrent send while running rejects immediately with 409 session_in_use.
    await assert.rejects(
      () =>
        adapter.send(warmup.nativeId, 'Concurrent blocked', [], undefined, {
          requestId: 'req-concurrent-blocked',
        }),
      { code: 'session_in_use', status: 409 },
    );

    // 2. Real-time interrupt() dispatches session/cancel and settles cleanly without blocking.
    const runningDetail = await adapter.read(warmup.nativeId);
    assert.equal(runningDetail.session.activity?.state, 'running');
    assert.equal(runningDetail.interruptibleTurnId, 'turn-2');

    await adapter.interrupt!(warmup.nativeId, slowReceipt.turnId!);

    const afterInterrupt = await adapter.read(warmup.nativeId);
    assert.equal(afterInterrupt.session.activity?.state, 'interrupted');
    assert.equal(afterInterrupt.interruptibleTurnId, undefined);
    assert.ok(
      changes.some(
        (c) =>
          c.nativeId === warmup.nativeId &&
          c.transition?.type === 'turn.interrupted' &&
          c.transition.turnId === 'turn-2',
      ),
    );

    // 3. Follow-up turn succeeds cleanly and settles back to idle.
    const followUp = await adapter.send(warmup.nativeId, 'After cancel', [], undefined, {
      requestId: 'req-after-cancel',
    });
    assert.equal(followUp.turnId, 'turn-3');
    const afterFollowUp = await waitFor(
      () => adapter.read(warmup.nativeId),
      (d) =>
        d.session.activity?.state === 'idle' &&
        d.messages.some((m) => m.role === 'assistant' && m.text.includes('After cancel')),
    );
    assert.equal(afterFollowUp.turns?.at(-1)?.id, 'turn-3');
    assert.equal(afterFollowUp.turns?.at(-1)?.status, 'completed');

    // 4. Non-blocking create() on [SLOW] also returns Receipt immediately and is interruptible.
    const tCreate = performance.now();
    const slowCreate = await adapter.create!(workDir, 'Slow create [SLOW]', [], undefined, {
      requestId: 'req-create-slow',
    });
    const createElapsedMs = performance.now() - tCreate;
    assert.equal(slowCreate.turnId, 'turn-1');
    assert.ok(
      createElapsedMs < 200,
      `create() on warm client must return Receipt immediately (took ${createElapsedMs.toFixed(1)}ms)`,
    );
    await adapter.interrupt!(slowCreate.nativeId, slowCreate.turnId!);
    const afterCreateInterrupt = await adapter.read(slowCreate.nativeId);
    assert.equal(afterCreateInterrupt.session.activity?.state, 'interrupted');

    assert.equal(unhandled.length, 0, 'zero unhandledRejection must occur across lifecycle');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    stopObserve();
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('P1 hot-to-cold convergence: liveText retires 100% after session.v4.jsonl.zstd flush with 0 pendingOutputs (no flow-sync-toggle) and filters pure <system-reminder>', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-dsh-convergence-'));
  const workDir = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });

  const adapter = createDshAdapter({
    executable: process.execPath,
    args: [mockScript],
    profile: dshHome,
  });

  // Track exact live_items rows the Pier daemon would persist from NativeChange.liveText.
  const liveRows = new Map<string, LiveMessage>();
  const streamFrames: NativeStreamUpdate[] = [];
  const stopObserve = await adapter.observe!((change) => {
    const sample = change.liveText;
    if (!sample) return;
    const key = `${sample.turnId}:${sample.itemId}`;
    const existing = liveRows.get(key);
    liveRows.set(key, {
      id: `live:${sample.turnId}:${sample.itemId}`,
      turnId: sample.turnId,
      anchor: 'turn',
      sourceMessageId: sample.itemId,
      ...(sample.inputId && { inputId: sample.inputId }),
      at: existing?.at ?? new Date().toISOString(),
      text: sample.text,
      ...(sample.phase && { phase: sample.phase }),
    });
  });

  try {
    const receipt = await adapter.create!(workDir, 'Converge check [DELAY]', [], undefined, {
      requestId: 'req-converge-1',
      onStream: (_id, update) => streamFrames.push(update),
    });
    assert.equal(receipt.turnId, 'turn-1');

    // Wait for mid-turn liveText chunk to arrive while turn is still running.
    await waitFor(
      () => liveRows.size,
      (size) => size > 0,
    );
    assert.equal(
      streamFrames.length,
      0,
      'DSH must not emit synthetic submission onStream frames alongside turn-anchored liveText',
    );

    // Mid-turn projection: live preview merges cleanly with 0 pendingOutputs and 0 duplicate bubbles.
    const midDetail = await adapter.read(receipt.nativeId);
    const midProjected = projectLiveTranscript(midDetail, [...liveRows.values()]);
    assert.equal(midProjected.pendingOutputs, undefined);
    const midAssistantCount = midProjected.messages.filter(
      (m) => m.role === 'assistant' && m.presentation?.kind !== 'reasoning',
    ).length;
    assert.equal(midAssistantCount, liveRows.size);

    // Wait for turn-1 to settle naturally.
    await waitFor(
      () => adapter.read(receipt.nativeId),
      (d) => d.session.activity?.state === 'idle',
    );

    // Simulate DSH flushing session.v4.jsonl.zstd to disk with DSH's own cold message UUIDs
    // PLUS a pure <system-reminder> framework context injection.
    const sessionDir = join(dshHome, 'sessions', 'proj-1', receipt.nativeId);
    await mkdir(sessionDir, { recursive: true });
    const nowMs = Date.now();
    const jsonlLines = [
      JSON.stringify({
        version: 4,
        id: receipt.nativeId,
        createdAt: nowMs - 5_000,
        cwd: workDir,
      }),
      JSON.stringify({ seq: 0, type: 'turn/start', time: nowMs - 4_000, data: { turn: 1 } }),
      JSON.stringify({
        seq: 1,
        type: 'user/message',
        time: nowMs - 3_900,
        surfaceOp: 'append',
        data: {
          id: 'dsh-cold-user-uuid-1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Converge check [DELAY]' }],
        },
      }),
      JSON.stringify({
        seq: 2,
        type: 'user/message',
        time: nowMs - 3_850,
        surfaceOp: 'append',
        data: {
          id: 'dsh-cold-ctx-reminder',
          role: 'user',
          source: { kind: 'context' },
          content: [
            {
              type: 'text',
              text: '<system-reminder>\nInternal runtime instruction.\n</system-reminder>',
            },
          ],
        },
      }),
      JSON.stringify({
        seq: 3,
        type: 'assistant/message',
        time: nowMs - 1_000,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'dsh-cold-assistant-uuid-1',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'Slow step complete.' }],
          },
          stream: [],
        },
      }),
      JSON.stringify({
        seq: 4,
        type: 'turn/end',
        time: nowMs - 500,
        data: { turn: 1, reason: { kind: 'completed' } },
      }),
    ];
    const zstdBytes = zstdCompressSync(Buffer.from(jsonlLines.join('\n') + '\n', 'utf8'));
    await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), zstdBytes);

    // Cold-flushed detail MUST retire 100% of liveRows under @ai-pier/core/live!
    const coldDetail = await adapter.read(receipt.nativeId);
    assert.equal(coldDetail.session.activity?.state, 'idle');
    assert.equal(coldDetail.turns?.length, 1);
    assert.equal(coldDetail.turns?.[0]?.id, 'turn-1');
    assert.equal(coldDetail.turns?.[0]?.status, 'completed');

    const history = liveHistory(coldDetail);
    for (const row of liveRows.values()) {
      assert.equal(
        history.supersedes(row),
        true,
        `live row ${row.id} (turnId=${row.turnId}) must be superseded after turn completes`,
      );
    }

    const projected = projectLiveTranscript(coldDetail, [...liveRows.values()]);
    assert.equal(
      projected.pendingOutputs,
      undefined,
      'pendingOutputs must be empty (0 items) so Web flow-sync-toggle never lingers',
    );
    const finalAssistants = projected.messages.filter((m) => m.role === 'assistant');
    assert.equal(finalAssistants.length, 1);
    assert.equal(finalAssistants[0]!.text, 'Slow step complete.');
    assert.equal(
      projected.messages.some((m) => m.text.includes('<system-reminder>')),
      false,
      'pure <system-reminder> framework context injection should not clutter transcript',
    );
  } finally {
    stopObserve();
    await adapter.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

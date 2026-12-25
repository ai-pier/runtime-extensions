import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeThreadRecencyAt,
  summary,
  thread as threadSchema,
  type Thread,
} from '../src/protocol.ts';
import { mergeReconciledThreads, reconcileListedThreads } from '../src/threads.ts';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'thr_recency',
    cwd: '/workspace/demo-repo',
    updatedAt: 1_760_000_500,
    preview: 'Hello Codex',
    status: { type: 'idle' },
    ...overrides,
  };
}

test('protocol thread schema and summary forward valid native recencyAt while ignoring null/zero/missing', () => {
  const modern = threadSchema.parse({
    id: 'thr_modern',
    cwd: '/workspace/app',
    updatedAt: 1_760_000_900,
    recencyAt: 1_760_000_300,
    preview: 'Active thread',
    status: { type: 'active' },
  });
  assert.equal(modern.recencyAt, 1_760_000_300);
  const modernSummary = summary(modern, 1_760_001_200);
  assert.equal(modernSummary.updatedAt, new Date(1_760_001_200 * 1000).toISOString());
  assert.equal(modernSummary.recencyAt, new Date(1_760_000_300 * 1000).toISOString());

  for (const raw of [undefined, null, 0, -10]) {
    const parsed = threadSchema.parse({
      id: 'thr_legacy',
      cwd: '/workspace/app',
      updatedAt: 1_760_000_500,
      ...(raw !== undefined && { recencyAt: raw }),
      preview: 'Legacy thread',
      status: { type: 'idle' },
    });
    assert.equal(normalizeThreadRecencyAt(parsed), undefined);
    const out = summary(parsed);
    assert.equal('recencyAt' in out, false);
  }
});

test('reconcileListedThreads and mergeReconciledThreads preserve native recencyAt across duplicates', async () => {
  const diskCandidate = makeThread({
    id: 'thr_dup',
    path: '/tmp/rollout-a.jsonl',
    updatedAt: 1_760_000_800,
    recencyAt: null,
  });
  const stateDbCandidate = makeThread({
    id: 'thr_dup',
    path: '/tmp/rollout-a.jsonl',
    updatedAt: 1_760_000_700,
    recencyAt: 1_760_000_200,
  });

  const converged = await reconcileListedThreads(
    [stateDbCandidate, diskCandidate],
    async () => undefined,
  );
  assert.equal(converged.length, 1);
  assert.equal(converged[0].updatedAt, 1_760_000_800);
  assert.equal(converged[0].recencyAt, 1_760_000_200);

  const merged = await mergeReconciledThreads(
    [stateDbCandidate],
    [diskCandidate],
    async () => undefined,
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].recencyAt, 1_760_000_200);
});

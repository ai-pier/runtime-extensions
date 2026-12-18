import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgyCliQuota, normalizeAgyQuota } from '../src/cli-quota.ts';
import { createAgyAppAdapter } from '../src/app.ts';
const scope = { quotaScopeId: 'cli-scope', accountGeneration: 'cli-generation' };
const raw = {
  conversation_id: '',
  status: 'SUCCESS',
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.15676696598529816,
              reset_time: '2026-12-21T03:30:29Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
            { id: 'future', name: 'Future', window: 'future', remaining_fraction: 0.5 },
          ],
        },
      ],
    },
  },
};
test('Agy official zero-turn JSON fraction and optional reset; unknown windows not guessed', () => {
  const snapshot = normalizeAgyQuota(raw, scope, '2026-12-18T00:00:00.000Z', {
    'Gemini Models': ['model-test'],
  });
  assert.equal(snapshot.windows[0].windowSeconds, 604800);
  assert.equal(snapshot.windows[1].windowSeconds, 18000);
  assert.equal(snapshot.windows[1].resetsAt, undefined);
  assert.equal(snapshot.windows[2].windowSeconds, undefined);
  assert.deepEqual(snapshot.windows[0].modelMatch, {
    kind: 'group',
    groupId: 'Gemini Models',
    modelIds: ['model-test'],
  });
  for (const remaining_fraction of [NaN, Infinity, -0.1, 1.1])
    assert.throws(() =>
      normalizeAgyQuota(
        {
          ...raw,
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Test',
                  buckets: [{ id: 'test', name: 'Test', window: '5h', remaining_fraction }],
                },
              ],
            },
          },
        },
        scope,
        '2026-12-18T00:00:00Z',
      ),
    );
  assert.throws(() => normalizeAgyQuota({ ...raw, num_turns: 1 }, scope, '2026-12-18T00:00:00Z'));
});
test('Agy read uses only official usage --json and explicit CLI profile, respects cancellation', async () => {
  let calls = 0;
  const quota = createAgyCliQuota({
    profile: '/isolated/cli-profile',
    executable: 'agy-test',
    scope: () => scope,
    execute: async (executable, args, options) => {
      calls++;
      assert.equal(executable, 'agy-test');
      assert.deepEqual(args, [
        'usage',
        '--json',
        '--gemini-dir',
        '/isolated',
        '--app-data-dir',
        'cli-profile',
      ]);
      assert.equal(options.maxBuffer, 65536);
      assert.equal(options.signal.aborted, false);
      return { stdout: JSON.stringify(raw) };
    },
  });
  assert.deepEqual(await quota.read({ mode: 'cached' }), {
    kind: 'unavailable',
    reason: 'not-observed',
  });
  assert.equal((await quota.read({ mode: 'refresh' })).kind, 'available');
  assert.equal(calls, 1);
  const controller = new AbortController();
  controller.abort(Error('cancelled'));
  await assert.rejects(quota.read({ mode: 'refresh', signal: controller.signal }), /cancelled/);
  assert.equal(calls, 1);
});
test('Agy App honestly unsupported and cannot borrow CLI pool', async () => {
  const app = createAgyAppAdapter({ profile: '/isolated/app-profile' });
  assert.equal(app.quotaCapabilities?.active, 'unsupported');
  assert.deepEqual(await app.readQuota?.({ mode: 'refresh' }), {
    kind: 'unavailable',
    reason: 'unsupported',
  });
  assert.equal((await app.readQuotaAttribution?.('test'))?.channel, 'unknown');
  await app.close?.();
});

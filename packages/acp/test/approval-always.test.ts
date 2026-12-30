import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, mapped, raw } from './fixture.ts';

test('QA1-D007: ACP projects allow_always and round-trips always decision to native optionId', async (t) => {
  const { dir, mount } = await fixture(t);
  const runtime = await mount('perm-always-ok', {
    preset: 'opencode',
    env: { MOCK_ID: raw, MOCK_CAPS: '{"loadSession":true}' },
  });
  const { adapter, frames } = runtime;

  const receipt = await adapter.create!(dir, 'approve-tri-state');
  const [card] = await t.waitFor(
    async () => {
      const cards = await adapter.inspectApprovals!(mapped);
      assert.equal(cards.length, 1);
      return cards;
    },
    { interval: 10 },
  );

  assert.deepEqual(card.choices, ['accept', 'always', 'decline']);
  assert.equal((await adapter.read(mapped)).session.activity?.state, 'waiting-approval');

  await adapter.decideApproval!(mapped, card.key, 'always');
  await runtime.finished(receipt);

  assert.deepEqual(
    frames().map((f) => f.result),
    [{ outcome: { outcome: 'selected', optionId: 'tri-always' } }],
  );
  assert.deepEqual(await adapter.inspectApprovals!(mapped), []);

  // Re-submitting the settled approval key must fail closed with 409 approval_stale.
  await assert.rejects(
    adapter.decideApproval!(mapped, card.key, 'always'),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'approval_stale' &&
      (error as { status?: number }).status === 409,
  );
});

test('QA1-D007: submitting always when native approval omits allow_always returns approval_choice_unsupported without dropping pending approval', async (t) => {
  const { dir, mount } = await fixture(t);
  const runtime = await mount('perm-always-unsupported', {
    preset: 'opencode',
    env: { MOCK_ID: raw, MOCK_CAPS: '{"loadSession":true}' },
  });
  const { adapter, frames } = runtime;

  const receipt = await adapter.create!(dir, 'approve-once-only');
  const [card] = await t.waitFor(
    async () => {
      const cards = await adapter.inspectApprovals!(mapped);
      assert.equal(cards.length, 1);
      return cards;
    },
    { interval: 10 },
  );

  assert.deepEqual(card.choices, ['accept', 'decline']);

  // Submitting unsupported `always` must NOT misreport approval_stale and must leave approval pending.
  await assert.rejects(
    adapter.decideApproval!(mapped, card.key, 'always'),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'approval_choice_unsupported' &&
      (error as { status?: number }).status === 409,
  );
  assert.equal(frames().length, 0);

  const stillPending = await adapter.inspectApprovals!(mapped);
  assert.equal(stillPending.length, 1);
  assert.equal(stillPending[0]!.key, card.key);
  assert.equal((await adapter.read(mapped)).session.activity?.state, 'waiting-approval');

  // User can still settle the pending approval with a supported decision.
  await adapter.decideApproval!(mapped, card.key, 'accept');
  await runtime.finished(receipt);

  assert.deepEqual(
    frames().map((f) => f.result),
    [{ outcome: { outcome: 'selected', optionId: 'once-only-0' } }],
  );
});

test('QA1-D007/P1-3: allow_always_config + reject_once maps to always (never accept) and rejects accept without consuming approval', async (t) => {
  const { dir, mount } = await fixture(t);
  const runtime = await mount('perm-always-config-only', {
    preset: 'opencode',
    env: { MOCK_ID: raw, MOCK_CAPS: '{"loadSession":true}' },
  });
  const { adapter, frames } = runtime;

  const receipt = await adapter.create!(dir, 'approve-always-config-only');
  const [card] = await t.waitFor(
    async () => {
      const cards = await adapter.inspectApprovals!(mapped);
      assert.equal(cards.length, 1);
      return cards;
    },
    { interval: 10 },
  );

  // Persistent grant must never silently map to one-shot `accept`.
  assert.deepEqual(card.choices, ['always', 'decline']);

  await assert.rejects(
    adapter.decideApproval!(mapped, card.key, 'accept'),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'approval_choice_unsupported' &&
      (error as { status?: number }).status === 409,
  );
  assert.equal(frames().length, 0);
  assert.equal((await adapter.inspectApprovals!(mapped)).length, 1);

  await adapter.decideApproval!(mapped, card.key, 'always');
  await runtime.finished(receipt);

  assert.deepEqual(
    frames().map((f) => f.result),
    [{ outcome: { outcome: 'selected', optionId: 'cfg-always' } }],
  );
});

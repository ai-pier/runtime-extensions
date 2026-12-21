import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture.ts';

test('ACP setPermissionMode applies session/set_config_option and session/set_mode live during running and waiting-approval turns', async (t) => {
  const { dir, mount } = await fixture(t);

  // 1. configOptions-backed mode protocol: live switch while running and while waiting for approval.
  const configRt = await mount('perm-config', {
    preset: 'gemini',
    env: {
      MOCK_CAPS: JSON.stringify({ loadSession: true }),
      MOCK_SETTINGS: JSON.stringify({
        configOptions: [
          {
            id: 'policy',
            category: 'mode',
            currentValue: 'ask',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'plan', name: 'Plan' },
              { value: 'auto', name: 'Auto' },
            ],
          },
        ],
      }),
    },
  });
  const created = await configRt.adapter.create!(dir, 'hello');
  await configRt.finished(created);

  // Live switch during waiting-approval turn.
  const waitingTurn = await configRt.adapter.send(created.nativeId, 'approve');
  await t.waitFor(
    async () =>
      assert.equal((await configRt.adapter.inspectApprovals!(created.nativeId)).length, 2),
    { interval: 10 },
  );
  const switched = await configRt.adapter.setPermissionMode!(created.nativeId, 'auto');
  assert.deepEqual(switched, { permissionMode: 'auto' });
  assert.deepEqual(configRt.frames('session/set_config_option').at(-1)?.params, {
    sessionId: created.nativeId,
    configId: 'policy',
    value: 'auto',
  });
  assert.equal(
    (await configRt.adapter.read(created.nativeId)).replySelection?.permissionMode,
    'auto',
  );
  const approvals = await configRt.adapter.inspectApprovals!(created.nativeId);
  for (const card of approvals) {
    await configRt.adapter.decideApproval!(created.nativeId, card.key, card.choices[0]!);
  }
  await configRt.finished(waitingTurn);

  // Invalid mode rejects with 409 permission_mode_unavailable.
  await assert.rejects(configRt.adapter.setPermissionMode!(created.nativeId, 'nonexistent'), {
    code: 'permission_mode_unavailable',
    status: 409,
  });
  await configRt.close();

  // 2. Legacy modes protocol: live switch during running turn + remember across cold restart and apply on next send.
  const legacyOpts = {
    preset: 'gemini' as const,
    env: {
      MOCK_CAPS: JSON.stringify({ loadSession: true }),
      MOCK_SETTINGS: JSON.stringify({
        modes: {
          currentModeId: 'ask',
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
            { id: 'auto', name: 'Auto' },
          ],
        },
      }),
    },
  };
  const legacyRt = await mount('perm-legacy', legacyOpts);
  const s = await legacyRt.adapter.create!(dir, 'seed');
  await legacyRt.finished(s);

  const running = await legacyRt.adapter.send(s.nativeId, 'silent');
  const liveLegacy = await legacyRt.adapter.setPermissionMode!(s.nativeId, 'plan');
  assert.deepEqual(liveLegacy, { permissionMode: 'plan' });
  assert.deepEqual(legacyRt.frames('session/set_mode').at(-1)?.params, {
    sessionId: s.nativeId,
    modeId: 'plan',
  });
  assert.equal((await legacyRt.adapter.read(s.nativeId)).replySelection?.permissionMode, 'plan');
  await legacyRt.adapter.interrupt!(s.nativeId, running.turnId!);
  await legacyRt.finished(running, 'turn.interrupted');
  await legacyRt.close();

  // Cold restart: setPermissionMode before session is loaded (only initialize/list known), then next send applies it.
  const coldRt = await mount('perm-legacy', legacyOpts);
  const coldSwitch = await coldRt.adapter.setPermissionMode!(s.nativeId, 'auto');
  assert.deepEqual(coldSwitch, { permissionMode: 'auto' });
  const nextTurn = await coldRt.adapter.send(s.nativeId, 'after cold switch');
  await coldRt.finished(nextTurn);
  assert.ok(
    coldRt
      .frames('session/set_mode')
      .some((f) => f.params.sessionId === s.nativeId && f.params.modeId === 'auto'),
  );
  await coldRt.close();
});

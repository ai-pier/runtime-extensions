import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '@ai-pier/core/service';

import { fixture } from './fixture.ts';

test('ACP live turnId, sourceMessageId, tool bodyRef, and imageKey stay identical across native CLI reload and cold restart', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({
    loadSession: true,
    sessionCapabilities: { list: {} },
    promptCapabilities: { image: true },
  });
  const gemOpts = { preset: 'gemini', env: { MOCK_CAPS: caps } };
  const first = await mount('turn-stability', gemOpts);
  const svc1 = new PierService([first], () => true);

  const img0 = {
    mediaType: 'image/png' as const,
    data: Buffer.from('png-turn-0-bytes').toString('base64'),
  };
  const img2 = {
    mediaType: 'image/png' as const,
    data: Buffer.from('png-turn-2-bytes').toString('base64'),
  };

  // 1. Live turn-0 with tools + image attachment
  const req0 = randomUUID();
  const created = await (
    await svc1.prepareCreate('acp-gemini', dir, req0, 'tools', [img0])
  ).deliver();
  await first.finished(created);
  assert.equal(created.turnId, 'turn-0');

  const live0 = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  const live0Tool = live0.messages.find(
    (m) => m.turnId === 'turn-0' && m.presentation?.kind === 'tool' && m.presentation.bodyRef,
  );
  const live0Img = live0.messages.find(
    (m) =>
      m.turnId === 'turn-0' && m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(live0Tool?.presentation?.kind === 'tool' && live0Tool.presentation.bodyRef);
  assert.ok(live0Img?.presentation?.kind === 'attachment' && live0Img.presentation.imageKey);
  const bodyRef0 = live0Tool.presentation.bodyRef;
  const imageKey0 = live0Img.presentation.imageKey;
  assert.equal(bodyRef0.turnId, 'turn-0');
  assert.equal(
    live0.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(live0Img.sourceMessageId, req0);

  // 2. Simulate native CLI appending turn-1 + newer updatedAt -> list() invalidates cache -> session/load replays!
  const nativeFile = join(first.data, 'native.json');
  const nativeStore = JSON.parse(await readFile(nativeFile, 'utf8')) as {
    sessions: Record<string, { cwd: string; updatedAt?: string; updates: unknown[] }>;
  };
  const nativeEntry = nativeStore.sessions[created.nativeId]!;
  nativeEntry.updates.push(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'native turn 1' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native reply 1' } },
  );
  nativeEntry.updatedAt = new Date(Date.now() + 60_000).toISOString();
  await writeFile(nativeFile, JSON.stringify(nativeStore));

  await svc1.list();
  const afterNative = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  assert.deepEqual(
    afterNative.turns?.map((turn) => turn.id),
    ['turn-0', 'turn-1'],
  );
  // Cached bodyRef0, imageKey0, and req0 sourceMessageId MUST remain valid after session/load!
  assert.equal(
    afterNative.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(
    afterNative.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userImage')
      ?.sourceMessageId,
    req0,
  );
  const loadedBody0 = await svc1.readToolBody(created.sessionId, bodyRef0);
  assert.ok(loadedBody0.output !== undefined || loadedBody0.changes?.length);
  assert.equal(
    Buffer.from(await svc1.readImage(created.sessionId, imageKey0)).toString(),
    'png-turn-0-bytes',
  );

  // 3. Rejected prompt must NOT shift turn index or poison turn_requests; subsequent live turn-2 gets exact 'turn-2'
  await assert.rejects(
    () => svc1.prepareSend(created.sessionId, 'reject-prompt').then((p) => p.deliver()),
    { code: 'invalid_request', status: 400 },
  );
  const req2 = randomUUID();
  const sent2 = await (
    await svc1.prepareSend(created.sessionId, 'tools', [img2], undefined, req2)
  ).deliver();
  await first.finished(sent2);
  assert.equal(sent2.turnId, 'turn-2');

  const live2 = await svc1.read(created.sessionId, { toolBodies: 'on-demand' });
  const live2Tool = live2.messages.find(
    (m) => m.turnId === 'turn-2' && m.presentation?.kind === 'tool' && m.presentation.bodyRef,
  );
  const live2Img = live2.messages.find(
    (m) =>
      m.turnId === 'turn-2' && m.presentation?.kind === 'attachment' && m.presentation.imageKey,
  );
  assert.ok(live2Tool?.presentation?.kind === 'tool' && live2Tool.presentation.bodyRef);
  assert.ok(live2Img?.presentation?.kind === 'attachment' && live2Img.presentation.imageKey);
  const bodyRef2 = live2Tool.presentation.bodyRef;
  const imageKey2 = live2Img.presentation.imageKey;
  assert.equal(bodyRef2.turnId, 'turn-2');
  await first.close();

  // 4. Cold restart: session/load replays all 3 turns -> BOTH turn-0 and turn-2 preserve turnId, reqId, bodyRef, imageKey!
  const second = await mount('turn-stability', gemOpts);
  const svc2 = new PierService([second], () => true);
  const replayed = await svc2.read(created.sessionId, { toolBodies: 'on-demand' });
  assert.deepEqual(
    replayed.turns?.map((turn) => turn.id),
    ['turn-0', 'turn-1', 'turn-2'],
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-0' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req0,
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-2' && m.nativeType === 'userMessage')
      ?.sourceMessageId,
    req2,
  );
  assert.equal(
    replayed.messages.find((m) => m.turnId === 'turn-2' && m.nativeType === 'userImage')
      ?.sourceMessageId,
    req2,
  );
  const replayedBody0 = await svc2.readToolBody(created.sessionId, bodyRef0);
  const replayedBody2 = await svc2.readToolBody(created.sessionId, bodyRef2);
  assert.ok(replayedBody0.output !== undefined || replayedBody0.changes?.length);
  assert.ok(replayedBody2.output !== undefined || replayedBody2.changes?.length);
  assert.equal(
    Buffer.from(await svc2.readImage(created.sessionId, imageKey0)).toString(),
    'png-turn-0-bytes',
  );
  assert.equal(
    Buffer.from(await svc2.readImage(created.sessionId, imageKey2)).toString(),
    'png-turn-2-bytes',
  );
});

test('consecutive early rejections emit no turn lifecycle events and turn_requests persistence errors never crash or hang delivery', async (t) => {
  const { dir, mount } = await fixture(t);
  const caps = JSON.stringify({ loadSession: true });
  const mounted = await mount('reject-and-sqlite-err', {
    preset: 'gemini',
    env: { MOCK_CAPS: caps },
  });
  const svc = new PierService([mounted], () => true);

  const created = await (
    await svc.prepareCreate('acp-gemini', dir, randomUUID(), 'initial turn')
  ).deliver();
  await mounted.finished(created);

  // 1. Two consecutive immediate -32602 rejections must NEVER emit turn.started or turn.failed transitions
  //    (which would collide on the same deterministic turnId in EventStore's unique lifecycle index).
  const observedTransitions: Array<{ type: string; turnId?: string }> = [];
  const stopObserve = await mounted.adapter.observe!((change) => {
    if (change.nativeId === created.nativeId && change.transition) {
      observedTransitions.push({
        type: change.transition.type,
        turnId: 'turnId' in change.transition ? change.transition.turnId : undefined,
      });
    }
  });
  t.after(() => stopObserve());

  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      () =>
        svc
          .prepareSend(created.sessionId, 'reject-prompt', [], undefined, randomUUID())
          .then((p) => p.deliver()),
      { code: 'invalid_request', status: 400 },
    );
  }
  assert.deepEqual(
    observedTransitions.filter((tr) => tr.type === 'turn.started' || tr.type === 'turn.failed'),
    [],
    'unadmitted early rejections must not emit turn.started or turn.failed lifecycle events',
  );

  // 2. If locators.sqlite fails during recordTurnRequest (e.g. disk full / trigger abort),
  //    admitTurn MUST still resolve deliver() cleanly without crashing or hanging!
  const dbPath = join(dir, 'state', 'acp', 'locators.sqlite');
  const faultDb = new DatabaseSync(dbPath);
  faultDb.exec(`
    CREATE TRIGGER block_turn_requests_update
    BEFORE UPDATE OF turn_requests ON acp_locators
    BEGIN
      SELECT RAISE(ABORT, 'simulated_sqlite_full');
    END;
  `);
  t.after(() => {
    try {
      faultDb.exec('DROP TRIGGER IF EXISTS block_turn_requests_update');
    } catch {
      /* ignore */
    }
    faultDb.close();
  });

  // Both immediate-reply turn AND silent turn (settled via 180ms timer) succeed without crash/hang!
  const afterFault = await (
    await svc.prepareSend(created.sessionId, 'still works', [], undefined, randomUUID())
  ).deliver();
  await mounted.finished(afterFault);
  assert.equal(afterFault.turnId, 'turn-1');

  const silentReqId = randomUUID();
  const silentReceipt = await (
    await svc.prepareSend(created.sessionId, 'silent', [], undefined, silentReqId)
  ).deliver();
  assert.equal(silentReceipt.turnId, 'turn-2');
  await mounted.adapter.interrupt!(created.nativeId, silentReceipt.turnId);
  await mounted.finished(silentReceipt, 'turn.interrupted');
});

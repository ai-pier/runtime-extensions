import assert from 'node:assert/strict';
import test from 'node:test';
import { createZCodeCommands } from '../src/conversation.ts';
import type { ZCodeClient, ZCodeNotification } from '../src/transport.ts';

test('oversized retained native snapshots fail closed and release their owned state', async () => {
  const observers = new Set<(notification: ZCodeNotification) => void>();
  let closed = false;
  const client: ZCodeClient = {
    get closed() {
      return closed;
    },
    async request(method) {
      assert.equal(method, 'v4/conversation/subscribe');
      const frame = {
        topic: 'conversation/large',
        subscriptionId: 'sub',
        fromSeq: 0,
        toSeq: 1,
        sentAt: 1,
        payload: {
          kind: 'snapshot',
          snapshot: {
            protocolVersion: 1,
            sessionId: 'large',
            logEpoch: 'epoch',
            seq: 1,
            revision: 1,
            control: { phase: 'completedSuccess', canStop: false, activeWorks: [] },
            pendingInteractions: [],
            rows: {
              window: [{ rowId: 1, kind: 'assistantText', text: 'x'.repeat(16 * 1024 * 1024) }],
              totalCount: 1,
              firstRowId: 1,
            },
          },
        },
      };
      for (const observer of observers)
        observer({
          method: 'v4/conversation/frame',
          params: {
            kind: 'complete',
            wireVersion: 3,
            deliveryKind: 'initial',
            logicalFrameId: 'frame',
            logicalFrameOrdinal: 1,
            topic: frame.topic,
            subscriptionId: frame.subscriptionId,
            frame,
          },
        });
      return { ack: { subscriptionId: 'sub', mode: 'snapshot', logEpoch: 'epoch' } };
    },
    observe(listener) {
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    observeClose() {
      return () => {};
    },
    async close() {
      closed = true;
    },
  };
  const commands = createZCodeCommands(client, { timeoutMs: 1000 });
  await assert.rejects(commands.snapshot('large'), { code: 'zcode_protocol' });
  assert.equal(closed, true);
  assert.equal(commands.current('large'), undefined);
  await commands.close();
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeLiveText } from '@ai-pier/core';
import { changes } from '../src/notifications.ts';

test('steering records the exact client input at assistant start, including delayed deltas', () => {
  let notify!: (frame: unknown) => void;
  const rows: NativeLiveText[] = [];
  const stop = changes(
    {
      async request() {
        throw new Error('unexpected request');
      },
      observe(callback) {
        notify = callback;
        return () => {};
      },
    },
    (hint) => {
      if (hint.liveText) rows.push(hint.liveText);
    },
  );
  const item = (type: string, id: string, clientId?: string, turnId = 'turn') => {
    notify({
      method: 'item/started',
      params: { threadId: 'thread', turnId, item: { type, id, clientId } },
    });
  };
  const finish = (id: string, turnId = 'turn') => {
    notify({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread', turnId, itemId: id, delta: 'answer' },
    });
    notify({
      method: 'item/completed',
      params: { threadId: 'thread', turnId, item: { type: 'agentMessage', id } },
    });
  };
  item('userMessage', 'u1', 'first');
  item('agentMessage', 'a1');
  item('userMessage', 'u2', 'second');
  item('agentMessage', 'a2');
  finish('a2');
  finish('a1');
  item('agentMessage', 'another', undefined, 'other-turn');
  finish('another', 'other-turn');
  item('userMessage', 'u3');
  item('agentMessage', 'local');
  finish('local');
  stop();
  assert.deepEqual(
    rows.map((row) => [row.itemId, row.inputId]),
    [
      ['a2', 'second'],
      ['a1', 'first'],
      ['another', undefined],
      ['local', undefined],
    ],
  );
});

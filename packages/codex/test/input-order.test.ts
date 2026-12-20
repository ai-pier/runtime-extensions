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

test('after restart a delayed fragment does not inherit the new input and requests one ordered read', () => {
  const hints: string[] = [],
    rows: NativeLiveText[] = [];
  let notify!: (frame: unknown) => void;
  const connect = () =>
    changes(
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
        else if (hint.changedTurn) hints.push(hint.changedTurn);
      },
    );
  const boundary = (id: string) =>
    notify({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 't',
        item: { type: 'userMessage', id, clientId: 'client-' + id },
      },
    });
  const stop = connect();
  boundary('first');
  stop();
  const disconnect = connect();
  boundary('second');
  hints.length = 0;
  for (const delta of ['late', ' fragment']) {
    notify({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread', turnId: 't', itemId: 'old', delta },
    });
  }
  disconnect();
  assert.deepEqual(hints, ['t']);
  assert.deepEqual(
    rows.map((r) => [r.itemId, r.inputId, r.fromStart, r.text]),
    [['old', undefined, false, 'late fragment']],
  );
});

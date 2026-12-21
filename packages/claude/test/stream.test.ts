import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeStreamUpdate } from '@ai-pier/core';
import { nativeTextStream } from '../src/stream.ts';

function stream() {
  const updates: NativeStreamUpdate[] = [];
  const session_id = 'session';
  const ingest = nativeTextStream(session_id, (event) => updates.push(event));
  const event = (event: object) => ingest({ type: 'stream_event', session_id, event });
  return {
    updates,
    start: (id: string) => event({ type: 'message_start', message: { id } }),
    stop: () => event({ type: 'message_stop' }),
    block: (index: number, type: string) =>
      event({ type: 'content_block_start', index, content_block: { type } }),
    text: (index: number, text: string) =>
      event({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }),
    assistant: (id: string, uuid: string, ...types: string[]) =>
      ingest({
        type: 'assistant',
        session_id,
        uuid,
        message: { id, content: types.map((type) => ({ type })) },
      }),
    completions: () => updates.filter(({ type }) => type === 'complete'),
  };
}

test('assistant rows after message_stop complete their own text blocks in native order', () => {
  const s = stream();
  s.start('first');
  s.block(0, 'thinking');
  s.block(1, 'text');
  s.text(1, 'one');
  s.block(2, 'tool_use');
  s.block(3, 'text');
  s.text(3, 'two');
  s.stop();
  s.start('next');
  s.block(0, 'text');
  s.assistant('first', 'thought', 'thinking');
  s.assistant('first', 'one', 'text');
  assert.deepEqual(s.completions(), [
    { type: 'complete', messageId: 'first:1', sourceMessageId: 'one' },
  ]);
  s.assistant('first', 'one', 'text');
  s.assistant('first', 'tool', 'tool_use');
  s.assistant('first', 'two', 'text');
  s.text(0, 'three');
  s.assistant('next', 'three', 'text');
  s.stop();
  assert.deepEqual(s.updates, [
    { type: 'start', messageId: 'first:1' },
    { type: 'delta', messageId: 'first:1', text: 'one' },
    { type: 'start', messageId: 'first:3' },
    { type: 'delta', messageId: 'first:3', text: 'two' },
    { type: 'start', messageId: 'next:0' },
    { type: 'complete', messageId: 'first:1', sourceMessageId: 'one' },
    { type: 'complete', messageId: 'first:3', sourceMessageId: 'two' },
    { type: 'delta', messageId: 'next:0', text: 'three' },
    { type: 'complete', messageId: 'next:0', sourceMessageId: 'three' },
  ]);
});

test('thinking and sequential text rows can arrive before message_stop', () => {
  const s = stream();
  s.start('request');
  s.block(0, 'thinking');
  s.assistant('request', 'thought', 'thinking');
  s.block(1, 'text');
  s.text(1, 'one');
  s.assistant('request', 'one', 'text');
  s.block(2, 'text');
  s.text(2, 'two');
  s.assistant('request', 'two', 'text');
  s.stop();
  assert.deepEqual(s.completions(), [
    { type: 'complete', messageId: 'request:1', sourceMessageId: 'one' },
    { type: 'complete', messageId: 'request:2', sourceMessageId: 'two' },
  ]);
});

test('one assistant row can confirm several text blocks with a shared source UUID', () => {
  const s = stream();
  s.start('request');
  s.block(0, 'thinking');
  s.block(1, 'text');
  s.block(2, 'text');
  s.stop();
  s.assistant('request', 'combined', 'thinking', 'text', 'text');
  s.assistant('request', 'combined', 'thinking', 'text', 'text');
  assert.deepEqual(s.completions(), [
    { type: 'complete', messageId: 'request:1', sourceMessageId: 'combined' },
    { type: 'complete', messageId: 'request:2', sourceMessageId: 'combined' },
  ]);
});

test('unconfirmed provider messages are bounded and never cross stream instances', () => {
  const s = stream();
  for (let index = 0; index < 65; index++) {
    s.start('request-' + index);
    s.block(0, 'text');
    s.stop();
  }
  s.assistant('request-0', 'evicted', 'text');
  s.assistant('request-1', 'retained', 'text');
  const next = stream();
  next.assistant('request-64', 'prior-run', 'text');
  assert.deepEqual(s.completions(), [
    { type: 'complete', messageId: 'request-1:0', sourceMessageId: 'retained' },
  ]);
  assert.deepEqual(next.updates, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PierService } from '../packages/core/src/service.ts';
import type {
  Adapter,
  Detail,
  Message,
  NativeLiveText,
  NativeSession,
} from '../packages/core/src/index.ts';
import { applyLiveConversation } from '../packages/core/src/live.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { nativeTextStream } from '../packages/claude/src/stream.ts';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const end = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < end);
    await delay(20);
  }
}

test('Claude-compatible native stream is session scoped and reconciles with the exact assistant message', () => {
  const id = randomUUID(),
    other = randomUUID(),
    source = randomUUID();
  const updates: unknown[] = [];
  const feed = nativeTextStream(id, (event) => updates.push(event));
  feed({
    type: 'stream_event',
    session_id: other,
    parent_tool_use_id: null,
    event: { type: 'message_start', message: { id: 'bad' } },
  });
  feed({
    type: 'stream_event',
    session_id: id,
    parent_tool_use_id: null,
    event: { type: 'message_start', message: { id: 'provider' } },
  });
  feed({
    type: 'stream_event',
    session_id: id,
    parent_tool_use_id: 'child',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  });
  feed({
    type: 'stream_event',
    session_id: id,
    parent_tool_use_id: null,
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  });
  feed({
    type: 'stream_event',
    session_id: id,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
  });
  feed({
    type: 'assistant',
    session_id: id,
    parent_tool_use_id: null,
    uuid: source,
    message: { id: 'provider', content: [{ type: 'text', text: 'hello' }] },
  });
  assert.deepEqual(updates, [
    { type: 'start', messageId: 'provider:0' },
    { type: 'delta', messageId: 'provider:0', text: 'hello' },
    { type: 'complete', messageId: 'provider:0', sourceMessageId: source },
  ]);
});

test('a native thinking block followed by text does not end the provider message', () => {
  const updates: unknown[] = [];
  const feed = nativeTextStream('session', (event) => updates.push(event));
  const row = (event: object) =>
    feed({ type: 'stream_event', session_id: 'session', parent_tool_use_id: null, event });
  row({ type: 'message_start', message: { id: 'provider' } });
  row({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
  feed({
    type: 'assistant',
    session_id: 'session',
    uuid: 'thought',
    message: { id: 'provider', content: [{ type: 'thinking' }] },
  });
  row({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  row({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } });
  feed({
    type: 'assistant',
    session_id: 'session',
    uuid: 'answer',
    message: { id: 'provider', content: [{ type: 'text', text: 'answer' }] },
  });
  row({ type: 'message_stop' });
  assert.deepEqual(updates, [
    { type: 'start', messageId: 'provider:1' },
    { type: 'delta', messageId: 'provider:1', text: 'answer' },
    { type: 'complete', messageId: 'provider:1', sourceMessageId: 'answer' },
  ]);
});

test('independent observers do not mix partial offsets and recover the same native item across connections', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-live-item-'));
  const a = new EventStore(dir),
    b = new EventStore(dir);
  t.after(async () => {
    a.close();
    b.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = {
    id: 'session',
    nativeId: randomUUID(),
    agent: 'codex' as const,
    cwd: dir,
    title: 'original',
    updatedAt: new Date().toISOString(),
    activity: { state: 'running' as const },
  };
  const live: NativeLiveText = {
    turnId: 'turn',
    itemId: 'answer',
    observerId: 'observer-a',
    fromStart: false,
    text: 'late',
  };
  const detail: Detail = {
    session,
    acceptsImages: false,
    access: { mode: 'reply' },
    messages: [
      {
        turnId: 'previous',
        sourceMessageId: 'answer',
        id: 'previous/answer',
        role: 'assistant',
        text: 'unrelated',
      },
      { turnId: 'turn', id: 'turn/question', role: 'user', text: 'question' },
    ],
  };
  a.nativeText(session, live);
  b.nativeText(session, { ...live, observerId: 'other-late', text: 'unpositioned suffix' });
  assert.equal(b.overlay(detail).messages.at(-1)?.text, 'late');
  assert.equal(b.overlay(detail).messages.at(-1)?.provisionalFrom, 'mid-message');
  const releaseHistory = gate();
  const slowHistory = b.read(session.id, async () => {
    await releaseHistory.promise;
    return detail;
  });
  const anchored = { ...live, observerId: 'observer-b', fromStart: true, text: 'from the start' };
  b.nativeText(session, anchored);
  a.nativeText(session, {
    ...anchored,
    observerId: 'another-complete-prefix',
    text: 'from the start and growing',
  });
  assert.equal(b.overlay(detail).messages.at(-1)?.text, 'from the start and growing');
  assert.equal(b.overlay(detail).messages.at(-1)?.provisionalFrom, undefined);
  assert.throws(() => a.nativeText(session, { ...anchored, text: 'divergent' }), /prefix diverged/);
  assert.equal(b.page(0).filter((row) => row.event.type === 'message.delta').length, 3);
  const currentLive = b.readLive(session.id);
  releaseHistory.resolve();
  const staleHistory = await slowHistory;
  assert.equal(staleHistory.messages.at(-1)?.text, 'late');
  assert.equal(
    applyLiveConversation(staleHistory, currentLive).messages.at(-1)?.text,
    'from the start and growing',
  );
  detail.messages.push({
    turnId: 'turn',
    sourceMessageId: 'answer',
    id: 'turn/answer',
    role: 'assistant',
    text: 'complete answer',
  });
  const finished = await b.read(session.id, async () => detail);
  assert.deepEqual(applyLiveConversation(finished, currentLive).messages, detail.messages);
  assert.deepEqual(b.readLive(session.id).messages, []);
});

test(
  'an independent service reads incremental source text before completion and reconciles native history',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-live-'));
    const id = randomUUID(),
      request = randomUUID(),
      sourceMessageId = randomUUID();
    const native: NativeSession = {
      nativeId: id,
      cwd: root,
      title: 'stream fixture',
      updatedAt: new Date().toISOString(),
    };
    const messages: Message[] = [];
    const first = gate(),
      continueStream = gate(),
      second = gate(),
      complete = gate();
    const adapter: Adapter = {
      agent: 'compatible-agent',
      async list() {
        return [native];
      },
      async lookup() {
        return native;
      },
      async read() {
        return { session: native, access: { mode: 'reply' }, messages: structuredClone(messages) };
      },
      async send(_id, text, _images, _settings, context) {
        assert.equal(context?.requestId, request);
        messages.push({ id: request + ':0', sourceMessageId: request, role: 'user', text });
        context!.onStream!({ type: 'start', messageId: 'provider:0' });
        context!.onStream!({ type: 'delta', messageId: 'provider:0', text: 'first' });
        first.resolve();
        await continueStream.promise;
        context!.onStream!({ type: 'delta', messageId: 'provider:0', text: ' second' });
        second.resolve();
        await complete.promise;
        messages.push({
          id: sourceMessageId + ':0',
          sourceMessageId,
          turnId: request,
          role: 'assistant',
          text: 'first second',
        });
        context!.onStream!({ type: 'complete', messageId: 'provider:0', sourceMessageId });
        return { nativeId: id };
      },
    };
    const servers: ReturnType<typeof buildServer>[] = [];
    async function setup() {
      const journal = new SendJournal(root);
      const service = new PierService([{ adapter, source: 'fixture' }], () => true);
      const server = buildServer({ journal, service });
      servers.push(server);
      const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
      return new PierClient({ baseUrl, token: journal.token });
    }
    t.after(async () => {
      continueStream.resolve();
      complete.resolve();
      for (const server of servers) await server.close();
      await rm(root, { recursive: true, force: true });
    });
    const a = await setup(),
      b = await setup();
    const publicId = (await a.list()).sessions[0].id;
    const observed: string[] = [];
    const ready = gate();
    const stop = b.subscribe((event) => observed.push(event.type), {
      onReady: () => ready.resolve(),
    });
    t.after(stop);
    await ready.promise;
    const send = a.send(publicId, 'a question', request);
    await first.promise;
    const partial = await b.read(publicId);
    assert.deepEqual(
      partial.messages.map((message) => message.text),
      ['a question', 'first'],
    );
    assert.equal(partial.messages.at(-1)?.provisional, true);
    await until(() => observed.includes('message.delta'));
    continueStream.resolve();
    await second.promise;
    assert.equal((await b.read(publicId)).messages.at(-1)?.text, 'first second');
    complete.resolve();
    await send;
    const done = await b.read(publicId);
    assert.deepEqual(
      done.messages.map((message) => message.text),
      ['a question', 'first second'],
    );
    assert.equal(done.messages.at(-1)?.provisional, undefined);
  },
);

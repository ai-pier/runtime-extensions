import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexAdapter, type CodexRpc } from '../src/index.ts';

const thread = {
  id: 'child',
  cwd: process.cwd(),
  preview: '',
  updatedAt: 1_700_000_000,
  status: { type: 'active' },
};
const content = [{ type: 'text', text: 'first input', text_elements: [] }];
const item = { id: 'input', type: 'userMessage', content };
const turn = { id: 'turn', status: 'inProgress', items: [item] };
const completed = {
  method: 'item/completed',
  params: { threadId: thread.id, turnId: turn.id, item },
};
const ended = {
  method: 'turn/completed',
  params: { threadId: thread.id, turn: { id: turn.id, status: 'completed' } },
};
const admission = { turn: { id: turn.id } };
const receipt = { nativeId: thread.id, turnId: turn.id };
const unconfirmed = { code: 'delivery_unknown', status: 502 };

function create(
  frames: unknown[],
  result: unknown = admission,
  history?: unknown,
  options?: { text?: string; images?: { mediaType: 'image/png' | 'image/jpeg'; data: string }[] },
) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const observers = new Set<(frame: unknown) => void>();
  const rpc: CodexRpc = {
    observe(listener) {
      observers.add(listener);
      return () => observers.delete(listener);
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread };
      if (method === 'turn/start') {
        for (const frame of frames) for (const observer of observers) observer(frame);
        if (result instanceof Error) throw result;
        return result;
      }
      assert.equal(method, 'thread/read');
      if (history === undefined) throw new Error('history not published');
      return { thread: history };
    },
  };
  const adapter = createCodexAdapter({ rpc });
  const text = options?.text ?? content[0].text;
  const images = options?.images ?? [];
  const expectedInput = [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...images.map((img) => ({ type: 'image', url: `data:${img.mediaType};base64,${img.data}` })),
  ];
  const creating = adapter.create!(thread.cwd, text, images);
  return {
    creating,
    check(read: boolean) {
      assert.deepEqual(
        calls.map((c) => c.method),
        ['thread/start', 'turn/start', ...(read ? ['thread/read'] : [])],
      );
      assert.equal(calls[1].params.threadId, thread.id);
      assert.deepEqual(calls[1].params.input, expectedInput);
      if (read) assert.deepEqual(calls[2].params, { threadId: thread.id, includeTurns: true });
      assert.equal(observers.size, 0);
    },
  };
}

test('an exact completed input survives a later terminal notice or disconnect before turn/start resumes', async () => {
  for (const frames of [[completed], [completed, ended, null]]) {
    const { creating, check } = create(frames);
    assert.deepEqual(await creating, receipt);
    check(false);
  }
});

test('a completed input cannot replace an absent, rejected or mismatched admission', async () => {
  for (const result of [
    new Error('rejected'),
    {},
    { turn: { id: '' } },
    { turn, threadId: 'other' },
    { turn: { ...turn, threadId: 'other' } },
  ]) {
    const { creating, check } = create([completed], result);
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('unrelated events and post-disconnect frames do not confirm the first input', async () => {
  for (const frame of [
    { method: 'turn/started', params: { threadId: thread.id, turn } },
    { ...completed, params: { ...completed.params, threadId: 'other' } },
    { ...completed, params: { ...completed.params, turnId: 'other' } },
    { ...completed, method: 'item/started' },
  ]) {
    const { creating, check } = create([frame, null, completed]);
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('contradictory or malformed first input cannot be replaced by another event or readable history', async () => {
  for (const invalid of [
    { ...item, id: '' },
    { ...item, content: null },
    { ...item, content: [...content, ...content] },
    { ...item, content: [{ type: 'text', text: 'first input ' }] },
  ]) {
    const conflict = { ...completed, params: { ...completed.params, item: invalid } };
    const { creating, check } = create([conflict, completed, ended], admission, {
      ...thread,
      turns: [turn],
    });
    await assert.rejects(creating, unconfirmed);
    check(false);
  }
});

test('turn-end and sparse item notices require the matching first native user item on a single read', async () => {
  const sparse = {
    ...completed,
    params: { ...completed.params, item: { id: item.id, type: item.type } },
  };
  const confirmed = create([ended], admission, { ...thread, turns: [turn] });
  assert.deepEqual(await confirmed.creating, receipt);
  confirmed.check(true);
  for (const history of [
    undefined,
    { ...thread, turns: [] },
    { ...thread, id: 'other', turns: [turn] },
    { ...thread, turns: [{ ...turn, id: 'other' }] },
    { ...thread, turns: [{ ...turn, items: [{ ...item, id: 'other' }] }] },
    {
      ...thread,
      turns: [
        { ...turn, items: [{ ...item, content: [{ type: 'text', text: 'different' }] }, item] },
      ],
    },
  ]) {
    const { creating, check } = create([sparse], admission, history);
    await assert.rejects(creating, unconfirmed);
    check(true);
  }
});

test('first input with images confirms directly from item/completed without redundant thread/read', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const jpg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a';
  const textAndImagesContent = [
    { type: 'text', text: 'check this racing line', text_elements: [] },
    { type: 'image', url: `data:image/jpeg;base64,${jpg}`, detail: null },
    { type: 'image', url: `data:image/png;base64,${png}`, detail: null },
  ];
  const liveItem = {
    id: '01a2b6b7-636a-78d3-a5bf-9647a9c00cd5',
    type: 'userMessage',
    content: textAndImagesContent,
  };
  const liveNotice = {
    method: 'item/completed',
    params: { threadId: thread.id, turnId: turn.id, item: liveItem },
  };
  const withText = create([liveNotice], admission, undefined, {
    text: 'check this racing line',
    images: [
      { mediaType: 'image/jpeg', data: jpg },
      { mediaType: 'image/png', data: png },
    ],
  });
  assert.deepEqual(await withText.creating, receipt);
  withText.check(false);

  const imageOnlyNotice = {
    method: 'item/completed',
    params: {
      threadId: thread.id,
      turnId: turn.id,
      item: {
        id: '01a2b6b7-636a-78d3-a5bf-9647a9c00cd6',
        type: 'userMessage',
        content: [{ type: 'image', url: `data:image/png;base64,${png}`, detail: null }],
      },
    },
  };
  const imageOnly = create([imageOnlyNotice], admission, undefined, {
    text: '',
    images: [{ mediaType: 'image/png', data: png }],
  });
  assert.deepEqual(await imageOnly.creating, receipt);
  imageOnly.check(false);

  // Mismatched image URL on item/completed is rejected immediately without falling back to thread/read.
  const wrongImage = create(
    [
      {
        ...imageOnlyNotice,
        params: {
          ...imageOnlyNotice.params,
          item: {
            ...imageOnlyNotice.params.item,
            content: [{ type: 'image', url: 'data:image/png;base64,DIFFERENT', detail: null }],
          },
        },
      },
    ],
    admission,
    {
      ...thread,
      historyMode: 'legacy',
      turns: [{ ...turn, items: [imageOnlyNotice.params.item] }],
    },
    { text: '', images: [{ mediaType: 'image/png', data: png }] },
  );
  await assert.rejects(wrongImage.creating, unconfirmed);
  wrongImage.check(false);
});

test('sparse item/completed with native UUID confirms legacy thread/read synthetic item-1 but still rejects spoofed or paginated IDs', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const nativeUuid = '01a2b6b7-636a-78d3-a5bf-9647a9c00cd5';
  const sparseUuid = {
    method: 'item/completed',
    params: { threadId: thread.id, turnId: turn.id, item: { id: nativeUuid, type: 'userMessage' } },
  };
  const storedContent = [
    { type: 'text', text: 'first input', text_elements: [] },
    { type: 'image', url: `data:image/png;base64,${png}`, detail: null },
  ];
  const syntheticItem = { id: 'item-1', type: 'userMessage', content: storedContent };

  // Legacy historyMode (and older app-servers omitting historyMode) synthesize item-1 on thread/read.
  for (const historyMode of ['legacy', undefined] as const) {
    const ok = create(
      [sparseUuid],
      admission,
      {
        ...thread,
        ...(historyMode ? { historyMode } : {}),
        turns: [{ ...turn, items: [syntheticItem] }],
      },
      { text: 'first input', images: [{ mediaType: 'image/png', data: png }] },
    );
    assert.deepEqual(await ok.creating, receipt);
    ok.check(true);
  }

  // Paginated historyMode must NOT accept synthetic item-1 mismatch.
  const paginatedMismatch = create(
    [sparseUuid],
    admission,
    { ...thread, historyMode: 'paginated', turns: [{ ...turn, items: [syntheticItem] }] },
    { text: 'first input', images: [{ mediaType: 'image/png', data: png }] },
  );
  await assert.rejects(paginatedMismatch.creating, unconfirmed);
  paginatedMismatch.check(true);

  // Empty observed.id cannot bypass validation via synthetic item-1.
  const emptyObservedId = create(
    [{ ...sparseUuid, params: { ...sparseUuid.params, item: { id: '   ', type: 'userMessage' } } }],
    admission,
    { ...thread, historyMode: 'legacy', turns: [{ ...turn, items: [syntheticItem] }] },
    { text: 'first input', images: [{ mediaType: 'image/png', data: png }] },
  );
  await assert.rejects(emptyObservedId.creating, unconfirmed);
  emptyObservedId.check(true);

  // Mismatched content still rejects even when legacy synthetic item-1 ID matches.
  const wrongStoredContent = create(
    [sparseUuid],
    admission,
    {
      ...thread,
      historyMode: 'legacy',
      turns: [{ ...turn, items: [{ ...syntheticItem, content }] }],
    },
    { text: 'first input', images: [{ mediaType: 'image/png', data: png }] },
  );
  await assert.rejects(wrongStoredContent.creating, unconfirmed);
  wrongStoredContent.check(true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { createCodexAdapter } from '../src/index.ts';
import { imagesOf } from '../src/images.ts';
import { paginatedFixture } from './pagination-fixture.ts';

test('legacy media shares bounded pages, propagates loss and drops incomplete snapshots', async (t) => {
  const image = {
    id: 'input',
    type: 'userMessage',
    content: [{ type: 'image', url: 'data:image/png;base64,AQID' }],
  };
  const thread = {
    id: 'sample',
    historyMode: 'legacy',
    status: { type: 'idle' },
    cwd: '/tmp',
    updatedAt: 1700000000,
    preview: '',
  };
  const turns = Array.from({ length: 9 }, (_, i) => ({
    id: String(i),
    status: 'completed',
    items: i === 8 ? [image] : [],
  }));
  const cursors: unknown[] = [];
  const loss = new PierError('codex_rpc', 'disconnected', 502);
  let broken = true;
  const adapter = createCodexAdapter({
    rpc: {
      async request(method, params) {
        assert.equal(params.threadId, thread.id);
        if (method === 'thread/read') {
          assert.equal(params.includeTurns, false);
          return { thread };
        }
        assert.equal(method, 'thread/turns/list');
        assert.equal(params.itemsView, 'full');
        assert.equal(params.sortDirection, 'asc');
        assert.equal(params.limit, 4);
        cursors.push(params.cursor);
        if (broken && params.cursor === '4') throw loss;
        return paginatedFixture(method, params, { turns });
      },
    },
  });
  t.after(() => adapter.close?.());
  const { key } = imagesOf(image, '8', thread.id)[0];
  const read = () => adapter.readImage!(thread.id, key);
  const failed = await Promise.allSettled([read(), read()]);
  for (const result of failed) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, loss);
  }
  assert.deepEqual(cursors, [undefined, '4']);
  broken = false;
  const [bytes] = await Promise.all([
    read(),
    assert.rejects(adapter.readImage!(thread.id, '0'.repeat(64)), { code: 'image_unavailable' }),
  ]);
  assert.deepEqual(Array.from(bytes), [1, 2, 3]);
  assert.deepEqual(cursors, [undefined, '4', undefined, '4', '8']);
});

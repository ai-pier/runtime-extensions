import assert from 'node:assert/strict';
import test from 'node:test';
import type { Presentation } from '@ai-pier/core';
import { history } from '../src/messages.ts';
import type { FullThread } from '../src/protocol.ts';

// Synthetic Codex turn records only. The outcome contract keeps the complete
// state phrase in both message.text and presentation.title so text-only
// consumers (agent-view compactText, raw message readers) can distinguish the
// terminal state on their own. The shared React/Vue heading decomposes the exact
// phrase against the structured `status` to render it once. No real session data.
const base: FullThread = {
  id: 'outcome-thread',
  cwd: '/tmp',
  updatedAt: 1700000000,
  preview: 'mock',
  historyMode: 'paginated',
  status: { type: 'notLoaded' },
  turns: [],
};

test('native context compaction carries its turn boundary', () => {
  const messages = history({
    ...base,
    turns: [
      { id: 't', status: 'completed', items: [{ id: 'compact', type: 'contextCompaction' }] },
    ],
  });
  assert.equal(messages[0].contextCompacted, true);
  assert.equal(messages[0].turnId, 't');
});

function outcomeNotice(
  status: 'failed' | 'interrupted',
  errorMessage?: string,
): { nativeType?: string; text: string; notice: Extract<Presentation, { kind: 'notice' }> } {
  const messages = history({
    ...base,
    turns: [
      {
        id: 't',
        status,
        items: [],
        ...(errorMessage === undefined ? {} : { error: { message: errorMessage } }),
      },
    ],
  });
  const message = messages.find((m) => m.id === 't/outcome');
  assert.ok(message, 'outcome message must exist');
  const notice = message.presentation;
  assert.ok(notice && notice.kind === 'notice', 'outcome presentation must be a notice');
  return { nativeType: message.nativeType, text: message.text, notice };
}

test('failed outcome keeps the complete state phrase in text and title plus machine status', () => {
  const { nativeType, text, notice } = outcomeNotice('failed', '示例错误');
  assert.equal(nativeType, 'turn/failed');
  assert.equal(text, '本轮执行失败');
  assert.equal(notice.title, '本轮执行失败');
  assert.equal(notice.status, 'failed');
  assert.equal(notice.detail, '示例错误');
});

test('quota exhaustion stays a failed outcome with the quota text only in detail', () => {
  const quotaDetail = 'You have exceeded your quota. 额度已用尽，请稍后重试 (rate limit)';
  const { nativeType, text, notice } = outcomeNotice('failed', quotaDetail);
  assert.equal(nativeType, 'turn/failed');
  assert.equal(text, '本轮执行失败');
  assert.equal(notice.title, '本轮执行失败');
  assert.equal(notice.status, 'failed');
  assert.equal(notice.detail, quotaDetail);
});

test('interrupted outcome keeps the complete interrupted phrase and status', () => {
  const { nativeType, text, notice } = outcomeNotice('interrupted');
  assert.equal(nativeType, 'turn/interrupted');
  assert.equal(text, '本轮已中断');
  assert.equal(notice.title, '本轮已中断');
  assert.equal(notice.status, 'interrupted');
  assert.equal(notice.detail, undefined);
});

test('the summary phrase is not copied into detail and the projection keeps both contracts', () => {
  const { notice } = outcomeNotice('failed', '示例错误');
  const detail = notice.detail;
  assert.equal(typeof detail, 'string');
  assert.ok(typeof detail === 'string' && !detail.includes('本轮执行失败'));
  const messages = history({
    ...base,
    turns: [{ id: 't', status: 'failed', items: [], error: { message: 'boom' } }],
  });
  const projected = JSON.stringify(messages);
  assert.ok(projected.includes('本轮执行失败'));
  assert.ok(projected.includes('"status":"failed"'));
});

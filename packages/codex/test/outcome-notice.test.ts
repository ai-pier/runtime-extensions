import assert from 'node:assert/strict';
import test from 'node:test';
import type { Presentation } from '@ai-pier/core';
import { history } from '../src/messages.ts';
import type { FullThread } from '../src/protocol.ts';

// Synthetic Codex turn records only. Covers the corrected producer chain for
// generic failure, quota-exhausted failure and interruption, plus the exact
// 0.15.8 outcome strings that must no longer be emitted by new projections.
const base: FullThread = {
  id: 'outcome-thread',
  cwd: '/tmp',
  updatedAt: 1700000000,
  preview: 'mock',
  historyMode: 'paginated',
  status: { type: 'notLoaded' },
  turns: [],
};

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

test('failed outcome separates the subject label from the machine status', () => {
  const { nativeType, text, notice } = outcomeNotice('failed', '示例错误');
  assert.equal(nativeType, 'turn/failed');
  assert.equal(text, '本轮执行');
  assert.equal(notice.title, '本轮执行');
  assert.equal(notice.status, 'failed');
  assert.equal(notice.detail, '示例错误');
  assert.equal(notice.title.includes('失败'), false);
});

test('quota exhaustion stays a failed outcome with the quota text only in detail', () => {
  const quotaDetail = 'You have exceeded your quota. 额度已用尽，请稍后重试 (rate limit)';
  const { nativeType, text, notice } = outcomeNotice('failed', quotaDetail);
  assert.equal(nativeType, 'turn/failed');
  assert.equal(text, '本轮执行');
  assert.equal(notice.title, '本轮执行');
  assert.equal(notice.status, 'failed');
  assert.equal(notice.detail, quotaDetail);
  assert.equal(notice.title.includes('额度'), false);
});

test('interrupted outcome uses the same orthogonal label with interrupted status', () => {
  const { nativeType, text, notice } = outcomeNotice('interrupted');
  assert.equal(nativeType, 'turn/interrupted');
  assert.equal(text, '本轮执行');
  assert.equal(notice.title, '本轮执行');
  assert.equal(notice.status, 'interrupted');
  assert.equal(notice.detail, undefined);
  assert.equal(notice.title.includes('中断'), false);
});

test('new projections never re-emit the duplicated 0.15.8 outcome titles', () => {
  for (const status of ['failed', 'interrupted'] as const) {
    const messages = history({
      ...base,
      turns: [{ id: 't', status, items: [], error: { message: 'boom' } }],
    });
    assert.equal(JSON.stringify(messages).includes('本轮执行失败'), false);
    assert.equal(JSON.stringify(messages).includes('本轮已中断'), false);
  }
});

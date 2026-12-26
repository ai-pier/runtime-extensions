import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import {
  getClaudeParsedCacheStats,
  getClaudeSnapshotCacheStats,
  readClaudeHistory,
} from '../src/history.ts';
import { createClaudeCompatibleAdapter } from '../src/index.ts';
import { readClaudeProseTranscript } from '../src/transcript-prose-reader.ts';
import type { InternalDetailReadOptions } from '../../prose-stream.ts';

function claudeRow(
  sessionId: string,
  cwd: string,
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  content: unknown,
  extra: Record<string, unknown> = {},
  messageExtra: Record<string, unknown> = {},
) {
  return JSON.stringify({
    sessionId,
    cwd,
    timestamp: '2026-12-26T05:00:00.000Z',
    isSidechain: false,
    parentUuid,
    type,
    uuid,
    message: {
      role: type,
      content,
      ...(type === 'assistant' ? { stop_reason: 'end_turn' } : {}),
      ...messageExtra,
    },
    ...extra,
  });
}

test('readClaudeProseTranscript filters meta, synthetic, compact, tool_result, thinking, and image blocks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-prose-small-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = randomUUID();
  const file = join(dir, `${id}.jsonl`);
  const u1 = randomUUID();
  const a1 = randomUUID();
  const lines = [
    claudeRow(id, dir, randomUUID(), null, 'user', 'meta prompt', { isMeta: true }),
    claudeRow(id, dir, randomUUID(), null, 'user', 'compact summary', { isCompactSummary: true }),
    claudeRow(id, dir, randomUUID(), null, 'user', '<system-reminder>hidden</system-reminder>'),
    claudeRow(id, dir, randomUUID(), null, 'user', 'sidechain prompt', { isSidechain: true }),
    claudeRow(id, dir, u1, null, 'user', [
      { type: 'text', text: '帮我重构全文检索回填模块' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]),
    claudeRow(
      id,
      dir,
      randomUUID(),
      u1,
      'assistant',
      [{ type: 'text', text: 'Prompt is too long' }],
      { isApiErrorMessage: true },
      { model: '<synthetic>' },
    ),
    claudeRow(id, dir, a1, u1, 'assistant', [
      { type: 'thinking', thinking: 'private chain of thought' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/x' } },
      { type: 'text', text: '好的，我先采用流式分段读取方案。' },
    ]),
    claudeRow(
      id,
      dir,
      randomUUID(),
      a1,
      'user',
      [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'raw file content' }],
      { sourceToolUseID: 'toolu_1' },
    ),
  ];
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  const prose = await readClaudeProseTranscript(file, id, { recentTurns: 200 });
  assert.equal(prose.truncated, false);
  assert.deepEqual(
    prose.messages.map((m) => [m.role, m.text]),
    [
      ['user', '帮我重构全文检索回填模块'],
      ['assistant', '好的，我先采用流式分段读取方案。'],
    ],
  );
  assert.equal(prose.messages[0].id, `${u1}:0`);
  assert.equal(prose.messages[1].id, `${a1}:2`);
});

test('readClaudeProseTranscript handles message-before-type key order, nested type:message/text, and toolUseResult:null (including >256KiB lines)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-prose-keyorder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = randomUUID();
  const file = join(dir, `${id}.jsonl`);
  const u1 = randomUUID();
  const a1 = randomUUID();
  const a2 = randomUUID();
  const longThinking = '思'.repeat(100_000); // > 256 KiB raw UTF-8 line

  // Real Claude Code key ordering: `message` (containing nested `"type":"message"` / `"type":"text"`)
  // and `"toolUseResult":null` serialized BEFORE top-level `"type":"user"` / `"type":"assistant"`.
  const lines = [
    JSON.stringify({
      toolUseResult: null,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '键序靠后的真实用户提问' }],
      },
      type: 'user',
      uuid: u1,
      sessionId: id,
      timestamp: '2026-12-26T06:00:00.000Z',
    }),
    JSON.stringify({
      message: {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: '键序靠后的真实助手回复' }],
        stop_reason: 'end_turn',
      },
      type: 'assistant',
      uuid: a1,
      sessionId: id,
      timestamp: '2026-12-26T06:00:05.000Z',
    }),
    JSON.stringify({
      message: {
        id: 'msg_02',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: longThinking },
          { type: 'text', text: '超256KB助手行中的最终结论' },
        ],
        stop_reason: 'end_turn',
      },
      type: 'assistant',
      uuid: a2,
      sessionId: id,
      timestamp: '2026-12-26T06:00:10.000Z',
    }),
  ];
  await writeFile(file, lines.join('\n') + '\n', 'utf8');

  const prose = await readClaudeProseTranscript(file, id, { recentTurns: 200 });
  assert.equal(prose.truncated, false);
  assert.deepEqual(
    prose.messages.map((m) => [m.role, m.text]),
    [
      ['user', '键序靠后的真实用户提问'],
      ['assistant', '键序靠后的真实助手回复'],
      ['assistant', '超256KB助手行中的最终结论'],
    ],
  );
});

test('readClaudeProseTranscript streams >5MB files with Head(5 users) + Tail, skips huge tool_result rows, and preserves multibyte UTF-8', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-prose-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = randomUUID();
  const file = join(dir, `${id}.jsonl`);
  const lines: string[] = [];
  let parent: string | null = null;

  for (let i = 1; i <= 7; i++) {
    const u = randomUUID();
    const a = randomUUID();
    lines.push(claudeRow(id, dir, u, parent, 'user', `最初中文需求-${i}：零内存暴涨`));
    lines.push(
      claudeRow(id, dir, a, u, 'assistant', [{ type: 'text', text: `早期助手回复-${i}` }]),
    );
    parent = a;
  }

  const hugeResult = '中文工具返回内容🚀'.repeat(20_000);
  for (let i = 0; i < 12; i++) {
    const u = randomUUID();
    lines.push(
      claudeRow(
        id,
        dir,
        u,
        parent,
        'user',
        [{ type: 'tool_result', tool_use_id: `toolu_big_${i}`, content: hugeResult }],
        { toolUseResult: { truncated: false } },
      ),
    );
    parent = u;
  }

  for (let i = 1; i <= 3; i++) {
    const u = randomUUID();
    const a = randomUUID();
    lines.push(claudeRow(id, dir, u, parent, 'user', `收尾中文提问-${i}：验证检索结果`));
    lines.push(
      claudeRow(id, dir, a, u, 'assistant', [
        { type: 'text', text: `收尾中文回复-${i}：全部通过` },
      ]),
    );
    parent = a;
  }

  await writeFile(file, lines.join('\n') + '\n', 'utf8');
  const prose = await readClaudeProseTranscript(file, id, { recentTurns: 200 });
  assert.equal(prose.truncated, true);

  const texts = prose.messages.map((m) => m.text);
  for (let i = 1; i <= 5; i++) {
    assert.ok(texts.includes(`最初中文需求-${i}：零内存暴涨`), `missing head user #${i}`);
  }
  assert.ok(!texts.includes('最初中文需求-6：零内存暴涨'));
  assert.ok(!texts.includes('早期助手回复-1'));
  assert.ok(texts.includes('收尾中文提问-3：验证检索结果'));
  assert.ok(texts.includes('收尾中文回复-3：全部通过'));
  assert.ok(prose.messages.every((m) => !m.text.includes('\uFFFD')));
});

test('readClaudeHistory proseOnly+bypassCache and bypassCache-only never pollute parsedCache or snapshots LRU, while preserving identity checks', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-lru-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });

  const hotId = randomUUID();
  const coldId = randomUUID();
  const bypassId = randomUUID();
  const foreignId = randomUUID();

  const hotFile = join(project, `${hotId}.jsonl`);
  const coldFile = join(project, `${coldId}.jsonl`);
  const bypassFile = join(project, `${bypassId}.jsonl`);
  const foreignFile = join(project, `${foreignId}.jsonl`);

  const uHot = randomUUID();
  const aHot = randomUUID();
  await writeFile(
    hotFile,
    [
      claudeRow(hotId, profile, uHot, null, 'user', 'hot question'),
      claudeRow(hotId, profile, aHot, uHot, 'assistant', [
        { type: 'thinking', thinking: 'hot reasoning' },
        { type: 'text', text: 'hot reply' },
      ]),
    ].join('\n') + '\n',
  );

  const uCold = randomUUID();
  const aCold = randomUUID();
  await writeFile(
    coldFile,
    [
      claudeRow(coldId, profile, uCold, null, 'user', 'cold backfill question'),
      claudeRow(coldId, profile, aCold, uCold, 'assistant', [
        { type: 'text', text: 'cold backfill reply' },
      ]),
    ].join('\n') + '\n',
  );

  const uBypass = randomUUID();
  const aBypass = randomUUID();
  await writeFile(
    bypassFile,
    [
      claudeRow(bypassId, profile, uBypass, null, 'user', 'bypass full question'),
      claudeRow(bypassId, profile, aBypass, uBypass, 'assistant', [
        { type: 'text', text: 'bypass full reply' },
      ]),
    ].join('\n') + '\n',
  );

  // Foreign sessionId inside file should fail identity check even on prose fast path.
  await writeFile(
    foreignFile,
    claudeRow(randomUUID(), profile, randomUUID(), null, 'user', 'mismatched') + '\n',
  );

  // 1. Warm hot session via normal read.
  const hotNormal = await readClaudeHistory(profile, hotId);
  assert.ok(hotNormal.messages.some((m) => m.presentation?.kind === 'reasoning'));
  assert.equal(hotNormal.turns.length, 1);

  const parsedBefore = getClaudeParsedCacheStats();
  const snapBefore = getClaudeSnapshotCacheStats();
  assert.equal(parsedBefore.has(hotFile), true);
  assert.equal(snapBefore.has(hotFile), true);

  // 2. Cold proseOnly + bypassCache read must bypass SDK getSessionMessages and not touch either LRU.
  const coldProse = await readClaudeHistory(profile, coldId, 200, {
    bypassCache: true,
    proseOnly: true,
  });
  assert.equal(coldProse.session.nativeId, coldId);
  assert.deepEqual(
    coldProse.messages.map((m) => m.text),
    ['cold backfill question', 'cold backfill reply'],
  );

  // 3. Hot session read with proseOnly + bypassCache reuses cached snapshot read-only.
  const hotProse = await readClaudeHistory(profile, hotId, 200, {
    bypassCache: true,
    proseOnly: true,
  });
  assert.deepEqual(
    hotProse.messages.map((m) => m.text),
    ['hot question', 'hot reply'],
  );

  // 4. bypassCache without proseOnly also skips writing to both LRUs.
  const bypassFull = await readClaudeHistory(profile, bypassId, 200, { bypassCache: true });
  assert.equal(bypassFull.turns.length, 1);

  const parsedAfter = getClaudeParsedCacheStats();
  const snapAfter = getClaudeSnapshotCacheStats();
  assert.equal(parsedAfter.size, parsedBefore.size);
  assert.equal(snapAfter.size, snapBefore.size);
  assert.equal(parsedAfter.has(hotFile), true);
  assert.equal(snapAfter.has(hotFile), true);
  assert.equal(parsedAfter.has(coldFile), false);
  assert.equal(snapAfter.has(coldFile), false);
  assert.equal(parsedAfter.has(bypassFile), false);
  assert.equal(snapAfter.has(bypassFile), false);

  // 5. Foreign sessionId is rejected cleanly.
  await assert.rejects(
    readClaudeProseTranscript(foreignFile, foreignId, { recentTurns: 200 }),
    (err: unknown) => err instanceof PierError && err.code === 'source_identity_mismatch',
  );

  // 6. End-to-end adapter.read() through worker forwards proseOnly + bypassCache cleanly.
  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable: 'claude',
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => ({
      sessions: new Map(),
      reportsStatus: false,
    }),
  });
  t.after(() => adapter.close?.());
  const proseOpts: InternalDetailReadOptions = {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  };
  const viaWorker = await adapter.read(coldId, proseOpts);
  assert.equal(viaWorker.session.nativeId, coldId);
  assert.deepEqual(
    viaWorker.messages.map((m) => m.text),
    ['cold backfill question', 'cold backfill reply'],
  );
});

test('E26: readClaudeProseTranscript preserves tail line when tailStart aligns to LF and handles mid-line UTF-8 & CRLF', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-prose-e26-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const id = randomUUID();
  const uHead = randomUUID();
  const uPad = randomUUID();
  const uTail = randomUUID();
  const aTail = randomUUID();

  const headLine = claudeRow(id, dir, uHead, null, 'user', 'Claude E26 首条问题');
  const padLine = claudeRow(
    id,
    dir,
    uPad,
    uHead,
    'user',
    [{ type: 'tool_result', tool_use_id: 't1', content: '中文字节填充🚀'.repeat(40) }],
    { toolUseResult: { truncated: false } },
  );
  const tailFirst = claudeRow(id, dir, uTail, uPad, 'user', 'Claude 行首对齐尾部问题✨');
  const tailSecond = claudeRow(id, dir, aTail, uTail, 'assistant', [
    { type: 'text', text: 'Claude 尾部回复🎉' },
  ]);

  // 1. Exact LF alignment (tailStart - 1 === 0x0a)
  const exactFile = join(dir, `${id}-exact.jsonl`);
  const tailBlock = `${tailFirst}\n${tailSecond}\n`;
  await writeFile(exactFile, `${headLine}\n${padLine}\n${tailBlock}`, 'utf8');
  const exact = await readClaudeProseTranscript(exactFile, id, {
    headBytes: Buffer.byteLength(`${headLine}\n`, 'utf8'),
    tailBytes: Buffer.byteLength(tailBlock, 'utf8'),
    recentTurns: 50,
  });
  assert.deepEqual(
    exact.messages.map((m) => m.text),
    ['Claude E26 首条问题', 'Claude 行首对齐尾部问题✨', 'Claude 尾部回复🎉'],
  );

  // 2. Mid-line UTF-8 cut inside padLine -> padLine skipped cleanly, tailFirst & tailSecond preserved.
  const mid = await readClaudeProseTranscript(exactFile, id, {
    headBytes: Buffer.byteLength(`${headLine}\n`, 'utf8'),
    tailBytes: Buffer.byteLength(tailBlock, 'utf8') + 37,
    recentTurns: 50,
  });
  assert.deepEqual(
    mid.messages.map((m) => m.text),
    ['Claude E26 首条问题', 'Claude 行首对齐尾部问题✨', 'Claude 尾部回复🎉'],
  );
  assert.ok(mid.messages.every((m) => !m.text.includes('\uFFFD')));

  // 3. CRLF alignment (both right after \r\n and between \r and \n).
  const crlfFile = join(dir, `${id}-crlf.jsonl`);
  const crlfTail = `${tailFirst}\r\n${tailSecond}\r\n`;
  await writeFile(crlfFile, `${headLine}\r\n${padLine}\r\n${crlfTail}`, 'utf8');
  for (const delta of [0, 1]) {
    const res = await readClaudeProseTranscript(crlfFile, id, {
      headBytes: Buffer.byteLength(`${headLine}\r\n`, 'utf8'),
      tailBytes: Buffer.byteLength(crlfTail, 'utf8') + delta,
      recentTurns: 50,
    });
    assert.deepEqual(
      res.messages.map((m) => m.text),
      ['Claude E26 首条问题', 'Claude 行首对齐尾部问题✨', 'Claude 尾部回复🎉'],
    );
  }
});

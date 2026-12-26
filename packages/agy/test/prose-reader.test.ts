import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgyAdapter } from '../src/index.ts';
import { createAgyAppAdapter } from '../src/app.ts';
import {
  getAgyTranscriptCacheStats,
  readAgyProseTranscript,
  type InternalDetailReadOptions,
} from '../src/store.ts';
import { seedAppDb } from './app-fixture.ts';
import { seedSummaryDb } from './cli-fixture.ts';

function agyTranscriptPath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

async function writeTranscript(profile: string, nativeId: string, lines: readonly string[]) {
  const file = agyTranscriptPath(profile, nativeId);
  await mkdir(join(profile, 'brain', nativeId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

const row = (fields: Record<string, unknown>) => JSON.stringify(fields);

test('readAgyProseTranscript parses small files cleanly and strips non-prose blocks', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-prose-small-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const id = 'agy-small-1';
  await writeTranscript(profile, id, [
    row({
      step_index: 1,
      type: 'USER_INPUT',
      created_at: '2026-12-26T01:00:00.000Z',
      content:
        '<USER_REQUEST>\n请帮我分析索引延迟问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- /tmp/a.png\n</ADDITIONAL_METADATA>',
    }),
    row({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-26T01:00:02.000Z',
      thinking: 'internal reasoning should be skipped',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      content: '正在排查慢查询。',
    }),
    row({
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-12-26T01:00:03.000Z',
      content: 'Created At: 2026-12-26T01:00:03Z\n巨型工具输出不应进入正文',
    }),
    row({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-26T01:00:05.000Z',
      content: '根因已定位并修复完成。',
    }),
  ]);

  const result = await readAgyProseTranscript(profile, id, { recentTurns: 200 });
  assert.ok(result);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.messages.map((m) => [m.role, m.text]),
    [
      ['user', '请帮我分析索引延迟问题'],
      ['assistant', '正在排查慢查询。'],
      ['assistant', '根因已定位并修复完成。'],
    ],
  );
  assert.ok(result.messages.every((m) => !m.presentation));
});

test('readAgyProseTranscript streams >5MB files with Head(5 users) + Tail, skips huge GENERIC rows, and keeps multibyte UTF-8 intact', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-prose-large-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const id = 'agy-large-1';
  const lines: string[] = [];
  let step = 1;
  // 7 early user prompts in the head window; only earliest 5 should be preserved from head.
  for (let i = 1; i <= 7; i++) {
    lines.push(
      row({
        step_index: step++,
        type: 'USER_INPUT',
        created_at: `2026-12-26T01:00:0${i}.000Z`,
        content: `<USER_REQUEST>\n开篇中文问题-${i}：性能基准目标\n</USER_REQUEST>`,
      }),
    );
    lines.push(
      row({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        content: `开篇回复-${i}`,
      }),
    );
  }
  // >5MB of middle GENERIC tool outputs containing multibyte UTF-8 right around chunk/tail boundaries.
  const hugeGenericPayload = '中文工具日志块😀'.repeat(20_000); // ~480KB each
  for (let i = 0; i < 12; i++) {
    lines.push(
      row({
        step_index: step++,
        type: 'GENERIC',
        content: hugeGenericPayload,
      }),
    );
  }
  // Tail messages with Chinese text crossing chunk boundaries.
  for (let i = 1; i <= 3; i++) {
    lines.push(
      row({
        step_index: step++,
        type: 'USER_INPUT',
        created_at: `2026-12-26T02:00:0${i}.000Z`,
        content: `<USER_REQUEST>\n尾部中文追问-${i}：确认最终结果\n</USER_REQUEST>`,
      }),
    );
    lines.push(
      row({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        created_at: `2026-12-26T02:00:1${i}.000Z`,
        content: `尾部中文总结-${i}：一切正常！`,
      }),
    );
  }

  await writeTranscript(profile, id, lines);
  const result = await readAgyProseTranscript(profile, id, { recentTurns: 200 });
  assert.ok(result);
  assert.equal(result.truncated, true);

  const texts = result.messages.map((m) => m.text);
  for (let i = 1; i <= 5; i++) {
    assert.ok(
      texts.some((text) => text.includes(`开篇中文问题-${i}：性能基准目标`)),
      `missing head user #${i}`,
    );
  }
  assert.ok(
    !texts.some((text) => text.includes('开篇中文问题-6')),
    'head user #6 should be skipped',
  );
  assert.ok(
    !texts.some((text) => text.includes('开篇回复-1')),
    'head assistant should not be kept',
  );
  assert.ok(texts.some((text) => text.includes('尾部中文追问-3：确认最终结果')));
  assert.ok(texts.some((text) => text.includes('尾部中文总结-3：一切正常！')));
  assert.ok(
    result.messages.every((m) => !m.text.includes('\uFFFD')),
    'no broken UTF-8 characters',
  );
});

test('readAgyProseTranscript handles missing step_index across >5MB Head+Tail windows and key-order-insensitive PLANNER_RESPONSE lines', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-prose-offset-id-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const id = 'agy-no-step-index';
  const lines: string[] = [];
  for (let i = 1; i <= 6; i++) {
    lines.push(row({ type: 'USER_INPUT', content: `无step开篇提问-${i}` }));
    lines.push(row({ type: 'PLANNER_RESPONSE', content: `无step开篇回复-${i}` }));
  }
  const hugeGeneric = 'X'.repeat(480_000);
  for (let i = 0; i < 12; i++) {
    lines.push(row({ type: 'GENERIC', content: hugeGeneric }));
  }
  // Tail messages omit `step_index` and place nested `tool_calls` with `"type":"CUSTOM_ENUM"`
  // BEFORE top-level `"type":"PLANNER_RESPONSE"` (both small and >256KiB lines).
  for (let i = 1; i <= 3; i++) {
    lines.push(row({ type: 'USER_INPUT', content: `无step尾部提问-${i}` }));
    lines.push(
      row({
        tool_calls: [{ name: 'search', args: { type: 'CUSTOM_ENUM', query: 'abc' } }],
        thinking: i === 3 ? '思'.repeat(100_000) : 'brief',
        content: `无step尾部回复-${i}`,
        type: 'PLANNER_RESPONSE',
      }),
    );
  }

  await writeTranscript(profile, id, lines);
  const result = await readAgyProseTranscript(profile, id, { recentTurns: 200 });
  assert.ok(result);
  assert.equal(result.truncated, true);
  const texts = result.messages.map((m) => m.text);
  for (let i = 1; i <= 5; i++) {
    assert.ok(texts.includes(`无step开篇提问-${i}`), `missing head user #${i}`);
  }
  assert.ok(!texts.includes('无step开篇提问-6'));
  for (let i = 1; i <= 3; i++) {
    assert.ok(texts.includes(`无step尾部提问-${i}`), `missing tail user #${i}`);
    assert.ok(texts.includes(`无step尾部回复-${i}`), `missing tail assistant #${i}`);
  }
  assert.equal(new Set(result.messages.map((m) => m.id)).size, result.messages.length);
});

test('agy CLI and agy-app proseOnly+bypassCache reads never pollute hot LRU caches and preserve normal read behavior', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-lru-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const hotId = 'agy-hot-session';
  const coldId = 'agy-cold-session';
  const bypassFullId = 'agy-bypass-full';
  const emptyId = 'agy-empty-session';
  const now = '2026-12-26T10:00:00.000Z';

  seedSummaryDb(profile, [
    { id: hotId, cwd: profile, title: 'Hot Session', updatedAt: now },
    { id: coldId, cwd: profile, title: 'Cold Session', updatedAt: now },
    { id: bypassFullId, cwd: profile, title: 'Bypass Full', updatedAt: now },
    { id: emptyId, cwd: profile, title: 'Empty Session', updatedAt: now },
  ]);

  const hotFile = await writeTranscript(profile, hotId, [
    row({ step_index: 1, type: 'USER_INPUT', content: 'hot prompt' }),
    row({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      thinking: 'deep thought',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
      content: 'hot answer',
    }),
    row({ step_index: 3, type: 'GENERIC', content: '/tmp' }),
  ]);
  const coldFile = await writeTranscript(profile, coldId, [
    row({ step_index: 1, type: 'USER_INPUT', content: 'cold backfill question' }),
    row({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'cold backfill answer' }),
  ]);
  const bypassFile = await writeTranscript(profile, bypassFullId, [
    row({ step_index: 1, type: 'USER_INPUT', content: 'bypass full question' }),
    row({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'bypass full answer' }),
  ]);

  const cli = createAgyAdapter({
    profile,
    executable: '/nonexistent-agy',
    checkWriters: async () => new Set(),
    watchFiles: false,
  });
  t.after(() => cli.close?.());

  // 1. Warm the hot snapshot via normal read (verifying normal read still emits tools & thinking).
  const hotNormal = await cli.read(hotId);
  assert.ok(hotNormal.messages.some((m) => m.presentation?.kind === 'reasoning'));
  assert.ok(hotNormal.messages.some((m) => m.presentation?.kind === 'tool'));
  const beforeStats = getAgyTranscriptCacheStats();
  assert.equal(beforeStats.hasSnapshot(hotFile), true);

  // 2. Cold proseOnly + bypassCache read via CLI adapter must not write to snapshots/buildStates.
  const proseOpts: InternalDetailReadOptions = {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  };
  const coldDetail = await cli.read(coldId, proseOpts);
  assert.equal(coldDetail.session.nativeId, coldId);
  assert.equal(coldDetail.session.title, 'Cold Session');
  assert.deepEqual(
    coldDetail.messages.map((m) => m.text),
    ['cold backfill question', 'cold backfill answer'],
  );

  // 3. Hot session read with proseOnly+bypassCache reuses hot snapshot read-only.
  const hotProse = await cli.read(hotId, proseOpts);
  assert.deepEqual(
    hotProse.messages.map((m) => m.text),
    ['hot prompt', 'hot answer'],
  );

  // 4. bypassCache without proseOnly also skips polluting LRU.
  const bypassFull = await cli.read(bypassFullId, {
    bypassCache: true,
  } as InternalDetailReadOptions);
  assert.equal(bypassFull.messages.length, 2);

  const afterCliStats = getAgyTranscriptCacheStats();
  assert.equal(afterCliStats.snapshots, beforeStats.snapshots);
  assert.equal(afterCliStats.buildStates, beforeStats.buildStates);
  assert.equal(afterCliStats.hasSnapshot(hotFile), true);
  assert.equal(afterCliStats.hasSnapshot(coldFile), false);
  assert.equal(afterCliStats.hasSnapshot(bypassFile), false);

  // 5. Verify agy-app adapter proseOnly + bypassCache (with and without transcript file) has zero bridge write side-effects and zero LRU pollution.
  const appProfile = await mkdtemp(join(tmpdir(), 'pier-agy-app-lru-'));
  t.after(() => rm(appProfile, { recursive: true, force: true }));
  seedAppDb(appProfile, [
    { id: coldId, cwd: appProfile, title: 'Cold Session', updatedAt: now, appDataDir: '' },
    { id: emptyId, cwd: appProfile, title: 'Empty Session', updatedAt: now, appDataDir: '' },
  ]);
  const appColdFile = await writeTranscript(appProfile, coldId, [
    row({ step_index: 1, type: 'USER_INPUT', content: 'cold backfill question' }),
    row({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'cold backfill answer' }),
  ]);
  let sendCalls = 0;
  let createCalls = 0;
  const app = createAgyAppAdapter({
    profile: appProfile,
    checkWriters: async () => new Set(),
    watchFiles: false,
    bridge: {
      async health() {
        return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
      },
      async send() {
        sendCalls += 1;
        return { conversationId: coldId };
      },
      async create() {
        createCalls += 1;
        return { conversationId: 'new-id' };
      },
    },
  });
  t.after(() => app.close?.());

  const appCold = await app.read(coldId, proseOpts);
  assert.equal(appCold.session.nativeId, coldId);
  assert.equal(appCold.session.title, 'Cold Session');
  assert.equal(appCold.access.mode, 'reply');
  assert.deepEqual(
    appCold.messages.map((m) => m.text),
    ['cold backfill question', 'cold backfill answer'],
  );

  const appEmpty = await app.read(emptyId, proseOpts);
  assert.equal(appEmpty.session.nativeId, emptyId);
  assert.deepEqual(appEmpty.messages, []);
  assert.equal(sendCalls, 0);
  assert.equal(createCalls, 0);

  const afterAppStats = getAgyTranscriptCacheStats();
  assert.equal(afterAppStats.snapshots, beforeStats.snapshots);
  assert.equal(afterAppStats.buildStates, beforeStats.buildStates);
  assert.equal(afterAppStats.hasSnapshot(appColdFile), false);
});

test('E26: readAgyProseTranscript preserves tail line when tailStart aligns to LF, handles mid-line/UTF-8/CRLF/oversized/trailing partial', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-agy-prose-e26-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const headLines = [
    row({ step_index: 1, type: 'USER_INPUT', content: 'E26 开篇提问' }),
    row({ step_index: 2, type: 'GENERIC', content: 'P'.repeat(200) }),
  ];
  const tailFirst = row({
    step_index: 3,
    type: 'USER_INPUT',
    content: '对齐行首的第一条尾部正文🎯',
  });
  const tailSecond = row({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    content: '紧随其后的尾部回复✅',
  });

  const headBytes = Buffer.byteLength(`${headLines[0]}\n`, 'utf8');
  const crlfHeadBytes = Buffer.byteLength(`${headLines[0]}\r\n`, 'utf8');

  // 1. Exact LF alignment: tailStart === byte length of head + '\n', so byte at tailStart - 1 === 0x0a.
  const exactContent = `${headLines.join('\n')}\n${tailFirst}\n${tailSecond}\n`;
  const exactTailBytes = Buffer.byteLength(`${tailFirst}\n${tailSecond}\n`, 'utf8');
  const exactId = 'agy-e26-exact';
  const exactFile = agyTranscriptPath(profile, exactId);
  await mkdir(join(profile, 'brain', exactId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(exactFile, exactContent, 'utf8');

  const exactRes = await readAgyProseTranscript(profile, exactId, {
    headBytes,
    tailBytes: exactTailBytes,
    recentTurns: 50,
  });
  assert.ok(exactRes);
  assert.deepEqual(
    exactRes.messages.map((m) => m.text),
    ['E26 开篇提问', '对齐行首的第一条尾部正文🎯', '紧随其后的尾部回复✅'],
  );

  // 2. Mid-line UTF-8 boundary: tailStart lands inside a 4-byte emoji on a middle line -> partial skipped, next line intact.
  const midEmojiLine = row({ step_index: 9, type: 'USER_INPUT', content: '中间汉字😀🚀🔥尾部' });
  const midContent = `${headLines.join('\n')}\n${midEmojiLine}\n${tailFirst}\n${tailSecond}\n`;
  const midTailBytes =
    Buffer.byteLength(`${tailFirst}\n${tailSecond}\n`, 'utf8') +
    Math.floor(Buffer.byteLength(midEmojiLine, 'utf8') / 2);
  const midId = 'agy-e26-mid-utf8';
  const midFile = agyTranscriptPath(profile, midId);
  await mkdir(join(profile, 'brain', midId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(midFile, midContent, 'utf8');

  const midRes = await readAgyProseTranscript(profile, midId, {
    headBytes,
    tailBytes: midTailBytes,
    recentTurns: 50,
  });
  assert.ok(midRes);
  assert.deepEqual(
    midRes.messages.map((m) => m.text),
    ['E26 开篇提问', '对齐行首的第一条尾部正文🎯', '紧随其后的尾部回复✅'],
  );
  assert.ok(midRes.messages.every((m) => !m.text.includes('\uFFFD')));

  // 3. CRLF line endings (aligned after \r\n AND split between \r and \n) + trailing partial without trailing \n.
  const crlfTail = `${tailFirst}\r\n${tailSecond}`;
  const crlfContent = `${headLines.join('\r\n')}\r\n${crlfTail}`;
  const crlfTailBytes = Buffer.byteLength(crlfTail, 'utf8');
  const crlfId = 'agy-e26-crlf';
  const crlfFile = agyTranscriptPath(profile, crlfId);
  await mkdir(join(profile, 'brain', crlfId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(crlfFile, crlfContent, 'utf8');

  // Aligned right after \r\n (tailStart - 1 is 0x0a)
  const crlfAligned = await readAgyProseTranscript(profile, crlfId, {
    headBytes: crlfHeadBytes,
    tailBytes: crlfTailBytes,
    recentTurns: 50,
  });
  assert.ok(crlfAligned);
  assert.deepEqual(
    crlfAligned.messages.map((m) => m.text),
    ['E26 开篇提问', '对齐行首的第一条尾部正文🎯', '紧随其后的尾部回复✅'],
  );

  // Split right between \r and \n (tailStart - 1 is 0x0d, tailStart is 0x0a)
  const crlfSplit = await readAgyProseTranscript(profile, crlfId, {
    headBytes: crlfHeadBytes,
    tailBytes: crlfTailBytes + 1,
    recentTurns: 50,
  });
  assert.ok(crlfSplit);
  assert.deepEqual(
    crlfSplit.messages.map((m) => m.text),
    ['E26 开篇提问', '对齐行首的第一条尾部正文🎯', '紧随其后的尾部回复✅'],
  );

  // 4. Oversized non-prose line (>256 KiB) followed by exact-aligned tail prose line.
  const oversizedGeneric = row({ step_index: 10, type: 'GENERIC', content: 'G'.repeat(300_000) });
  const bigContent = `${headLines[0]}\n${oversizedGeneric}\n${tailFirst}\n${tailSecond}\n`;
  const bigTailBytes = Buffer.byteLength(`${tailFirst}\n${tailSecond}\n`, 'utf8');
  const bigId = 'agy-e26-oversized';
  const bigFile = agyTranscriptPath(profile, bigId);
  await mkdir(join(profile, 'brain', bigId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(bigFile, bigContent, 'utf8');

  const bigRes = await readAgyProseTranscript(profile, bigId, {
    headBytes: 128,
    tailBytes: bigTailBytes,
    recentTurns: 50,
  });
  assert.ok(bigRes);
  assert.deepEqual(
    bigRes.messages.map((m) => m.text),
    ['E26 开篇提问', '对齐行首的第一条尾部正文🎯', '紧随其后的尾部回复✅'],
  );
});

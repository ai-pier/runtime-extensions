import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CLAUDE_PARSED_CACHE_MAX_BYTES,
  getClaudeParsedCacheStats,
  readConversationRows,
} from '../src/transcript-cache.ts';

function claudeLine(
  sessionId: string,
  cwd: string,
  uuid: string,
  parentUuid: string | null,
  text: string,
): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid,
    sessionId,
    cwd,
    isSidechain: false,
    timestamp: '2026-12-30T00:00:00.000Z',
    message: { role: 'user', content: text },
  });
}

test('Claude parsedCache enforces 64MB estimated memory ceiling and skips oversized transcripts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-cache-bounds-'));
  const sessionId = randomUUID();
  try {
    // 1. Small normal transcript is cached and accounted in calculatedSize.
    const smallPath = join(dir, 'small.jsonl');
    await writeFile(
      smallPath,
      claudeLine(sessionId, dir, randomUUID(), null, 'hello') + '\n',
      'utf8',
    );
    const smallStat = await stat(smallPath, { bigint: true });
    const rows = await readConversationRows(sessionId, {
      path: smallPath,
      dev: smallStat.dev,
      ino: smallStat.ino,
      size: smallStat.size,
      mtimeNs: smallStat.mtimeNs,
      ctimeNs: smallStat.ctimeNs,
    });
    assert.equal(rows.length, 1);
    const statsAfterSmall = getClaudeParsedCacheStats();
    assert.equal(statsAfterSmall.has(smallPath), true);
    assert.ok(statsAfterSmall.calculatedSize > 0);
    assert.ok(statsAfterSmall.calculatedSize <= CLAUDE_PARSED_CACHE_MAX_BYTES);

    // 2. Oversized transcript (> 25.6 MB raw => > 64 MB estimated heap) parses cleanly without pinning in parsedCache.
    const hugePath = join(dir, 'huge.jsonl');
    const pad = 'x'.repeat(256 * 1024);
    const lines: string[] = [];
    // ~27 MB raw JSONL (108 lines * ~256 KB) -> estimated heap ~67.5 MB > 64 MB cap.
    let prev: string | null = null;
    for (let i = 0; i < 108; i++) {
      const uuid = randomUUID();
      lines.push(claudeLine(sessionId, dir, uuid, prev, pad));
      prev = uuid;
    }
    await writeFile(hugePath, lines.join('\n') + '\n', 'utf8');
    const hugeStat = await stat(hugePath, { bigint: true });
    assert.ok(Number(hugeStat.size) > 26 * 1024 * 1024);

    const hugeRows = await readConversationRows(sessionId, {
      path: hugePath,
      dev: hugeStat.dev,
      ino: hugeStat.ino,
      size: hugeStat.size,
      mtimeNs: hugeStat.mtimeNs,
      ctimeNs: hugeStat.ctimeNs,
    });
    assert.equal(hugeRows.length, 108);
    const statsAfterHuge = getClaudeParsedCacheStats();
    assert.equal(
      statsAfterHuge.has(hugePath),
      false,
      'oversized transcript must not be pinned in parsedCache',
    );
    assert.ok(statsAfterHuge.calculatedSize <= CLAUDE_PARSED_CACHE_MAX_BYTES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-1: appending a large non-LF-terminated line over 48 MiB evicts prior cached 18 MiB entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-cache-unterm-'));
  const sessionId = randomUUID();
  try {
    const filePath = join(dir, 'growing.jsonl');
    const pad = 'y'.repeat(256 * 1024);
    const lines: string[] = [];
    let prev: string | null = null;
    // ~18 MiB raw JSONL -> estimated ~45 MiB <= 64 MiB cap (gets cached)
    for (let i = 0; i < 72; i++) {
      const uuid = randomUUID();
      lines.push(claudeLine(sessionId, dir, uuid, prev, pad));
      prev = uuid;
    }
    await writeFile(filePath, lines.join('\n') + '\n', 'utf8');
    const st1 = await stat(filePath, { bigint: true });
    assert.ok(Number(st1.size) > 17 * 1024 * 1024 && Number(st1.size) < 20 * 1024 * 1024);

    const rows1 = await readConversationRows(sessionId, {
      path: filePath,
      dev: st1.dev,
      ino: st1.ino,
      size: st1.size,
      mtimeNs: st1.mtimeNs,
      ctimeNs: st1.ctimeNs,
    });
    assert.equal(rows1.length, 72);
    assert.equal(getClaudeParsedCacheStats().has(filePath), true);

    // Append a >31 MiB trailing line WITHOUT trailing LF so total exceeds 48 MiB while completeRecords === 0.
    const giantTail = claudeLine(sessionId, dir, randomUUID(), prev, 'z'.repeat(31 * 1024 * 1024));
    await appendFile(filePath, giantTail, 'utf8');
    const st2 = await stat(filePath, { bigint: true });
    assert.ok(Number(st2.size) > 48 * 1024 * 1024);

    const rows2 = await readConversationRows(sessionId, {
      path: filePath,
      dev: st2.dev,
      ino: st2.ino,
      size: st2.size,
      mtimeNs: st2.mtimeNs,
      ctimeNs: st2.ctimeNs,
    });
    assert.equal(rows2.length, 73);
    assert.equal(
      getClaudeParsedCacheStats().has(filePath),
      false,
      'stale 18 MiB cache entry must be evicted when file grows past 48 MiB without trailing LF',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

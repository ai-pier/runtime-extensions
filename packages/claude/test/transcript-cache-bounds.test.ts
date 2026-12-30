import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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

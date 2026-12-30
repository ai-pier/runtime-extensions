import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import {
  clearClaudeSummaryCache,
  findClaudeSession,
  getClaudeCatalogCacheStats,
  getClaudeSummaryCacheStats,
  listClaudeSessions,
  readClaudeHistory,
  readClaudeTerminals,
} from '../src/history.ts';
import { fileContainsUtf8Token, transcriptEntries } from '../src/json-lines.ts';
import { SUMMARY_CACHE_MAX, completeSummary } from '../src/summary-cache.ts';
import {
  WAIT_CACHE_MAX,
  clearClaudeWaitCache,
  getClaudeWaitCacheStats,
} from '../src/wait-reader.ts';

function record(
  sessionId: string,
  cwd: string,
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  content: unknown,
  extra: Record<string, unknown> = {},
) {
  return JSON.stringify({
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    isSidechain: false,
    parentUuid,
    type,
    uuid,
    message: { role: type, content, ...(type === 'assistant' ? { stop_reason: 'end_turn' } : {}) },
    ...extra,
  });
}

test('incremental transcript cache handles appends, trailing partial lines, and in-place rewrites accurately', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-hist-cache-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);

  const u1 = randomUUID();
  const a1 = randomUUID();
  await writeFile(
    file,
    [
      record(id, profile, u1, null, 'user', 'hello world'),
      record(id, profile, a1, u1, 'assistant', [{ type: 'text', text: 'reply 1' }]),
    ].join('\n') + '\n',
  );

  // 1. Cold duplicate lookup proves fresh UUID absent without failing, while existing UUID throws 409.
  const freshId = randomUUID();
  const found = await findClaudeSession(profile, id, freshId);
  assert.equal(found.nativeId, id);
  await assert.rejects(findClaudeSession(profile, id, u1), (err: unknown) => {
    assert.ok(err instanceof PierError);
    assert.equal(err.code, 'duplicate_request');
    assert.equal(err.status, 409);
    return true;
  });

  // 2. Initial read populates snapshot & incremental parsed cache.
  const first = await readClaudeHistory(profile, id);
  assert.equal(first.turns.length, 1);
  assert.equal(first.messages.at(-1)?.text, 'reply 1');

  // 3. Appending a partial (unterminated) second turn is ignored safely, then completing it shows up incrementally.
  const u2 = randomUUID();
  const a2 = randomUUID();
  const u2Line = record(id, profile, u2, a1, 'user', 'follow up');
  await appendFile(file, u2Line.slice(0, 40));
  const duringPartial = await readClaudeHistory(profile, id);
  assert.equal(duringPartial.turns.length, 1);

  await appendFile(
    file,
    u2Line.slice(40) +
      '\n' +
      record(id, profile, a2, u2, 'assistant', [{ type: 'text', text: 'reply 2' }]) +
      '\n',
  );
  const afterAppend = await readClaudeHistory(profile, id);
  assert.equal(afterAppend.turns.length, 2);
  assert.equal(afterAppend.messages.at(-1)?.text, 'reply 2');

  // 4. Terminals fast-path skips when baseline >= size, and finds new terminal when baseline < size.
  const terminalsBefore = await readClaudeTerminals(profile, id, 10_000_000);
  assert.deepEqual(terminalsBefore, []);
  const terminalsAfter = await readClaudeTerminals(profile, id, 0);
  assert.equal(terminalsAfter.length, 2);

  // 5. In-place rewrite (same inode, smaller/different bytes) invalidates the incremental cache via tail fingerprint.
  const u3 = randomUUID();
  await writeFile(file, record(id, profile, u3, null, 'user', 'rewritten session') + '\n');
  const afterRewrite = await readClaudeHistory(profile, id);
  assert.equal(afterRewrite.turns.length, 1);
  assert.equal(afterRewrite.turns[0].id, u3);
});

test('chunked transcriptEntries handles >2MiB lines and fileContainsUtf8Token handles chunk boundaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-bigline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'big.jsonl');
  const marker = 'MARKER-' + randomUUID();
  const bigPayload = 'A'.repeat(2_500_000);
  const line1 = JSON.stringify({ type: 'user', uuid: 'u1', payload: bigPayload });
  const line2 = JSON.stringify({ type: 'assistant', uuid: 'u2', note: marker });
  await writeFile(file, `${line1}\r\n${line2}\n`);

  const entries = [];
  for await (const rec of transcriptEntries(file)) entries.push(rec);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].entry.uuid, 'u1');
  assert.equal(entries[1].entry.uuid, 'u2');
  assert.equal(entries[0].endByte, Buffer.byteLength(line1));
  assert.equal(entries[0].lineEndOffset, Buffer.byteLength(line1) + 2);

  assert.equal(await fileContainsUtf8Token(file, marker), true);
  assert.equal(await fileContainsUtf8Token(file, 'MISSING-' + randomUUID()), false);
});

test('summary revision cache returns fresh customTitle/updatedAt on change and wait tail cache honors live expiry', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-summary-cache-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);

  const meta1 = randomUUID();
  const meta2 = randomUUID();
  const u1 = randomUUID();
  const a1 = randomUUID();
  // Two >40 KiB synthetic origin records place the first real prompt past 80 KiB (beyond the
  // 64 KiB initial nativeStart chunk) while keeping the first line inside the SDK 64 KiB head.
  const filler1 = record(id, profile, meta1, null, 'user', 'channel ' + 'S'.repeat(45_000), {
    origin: { kind: 'channel' },
  });
  const filler2 = record(id, profile, meta2, meta1, 'user', 'channel ' + 'T'.repeat(45_000), {
    origin: { kind: 'channel' },
  });
  await writeFile(
    file,
    [
      filler1,
      filler2,
      record(id, profile, u1, meta2, 'user', 'initial prompt title'),
      record(id, profile, a1, u1, 'assistant', [{ type: 'text', text: 'ok' }]),
    ].join('\n') + '\n',
  );

  // 1. Cold and warm reads resolve title and cwd from nativeStart across >64 KiB boundary.
  const firstRead = await readClaudeHistory(profile, id);
  assert.equal(firstRead.session.title, 'initial prompt title');
  assert.equal(firstRead.session.cwd, profile);
  const warmFind = await findClaudeSession(profile, id);
  assert.equal(warmFind.title, 'initial prompt title');
  assert.equal(warmFind.updatedAt, firstRead.session.updatedAt);

  // 2. Appending a custom-title immediately invalidates summaryCache on revision change.
  await appendFile(
    file,
    JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: 'Renamed Session' }) + '\n',
  );
  const afterRenameRead = await readClaudeHistory(profile, id);
  assert.equal(afterRenameRead.session.title, 'Renamed Session');
  const afterRenameFind = await findClaudeSession(profile, id);
  assert.equal(afterRenameFind.title, 'Renamed Session');

  // 3. Cached wait tail entries must still expire when wall-clock passes without any file change.
  const wakeToolId = randomUUID();
  const wakeTime = new Date(Date.now() - 200).toISOString();
  await appendFile(
    file,
    JSON.stringify({
      sessionId: id,
      cwd: profile,
      timestamp: wakeTime,
      isSidechain: false,
      parentUuid: a1,
      type: 'assistant',
      uuid: randomUUID(),
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: wakeToolId,
            name: 'ScheduleWakeup',
            input: { delaySeconds: 0.45, reason: 'short timer' },
          },
        ],
      },
    }) + '\n',
  );

  const whileActive = await findClaudeSession(profile, id);
  assert.equal(whileActive.waitItems?.length, 1);
  assert.equal(whileActive.waitItems?.[0]?.kind, 'timer');
  assert.equal(whileActive.waitItems?.[0]?.label, 'short timer');

  // Wait past expiresAt without touching the file; cached wait entry must expire live
  // across BOTH findClaudeSession and readClaudeHistory (even with warm snapshots cache)!
  await new Promise((resolve) => setTimeout(resolve, 350));
  const afterExpiry = await findClaudeSession(profile, id);
  assert.equal(afterExpiry.waitItems, undefined);
  const afterExpiryRead = await readClaudeHistory(profile, id);
  assert.deepEqual(afterExpiryRead.waiting, []);
});

test('listClaudeSessions populates summaryCache and incremental wait reader scans only appended bytes', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-list-cache-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  clearClaudeSummaryCache();
  clearClaudeWaitCache();

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);

  const u1 = randomUUID();
  const a1 = randomUUID();
  const bigLines = [
    record(id, profile, u1, null, 'user', 'Cached title prompt'),
    record(id, profile, a1, u1, 'assistant', [{ type: 'text', text: 'A'.repeat(200_000) }]),
  ];
  await writeFile(file, bigLines.join('\n') + '\n');

  // 1. Cold listClaudeSessions populates both summaryCache and waitCache.
  const firstList = await listClaudeSessions(profile);
  assert.equal(firstList.sessions.length, 1);
  assert.equal(firstList.sessions[0].title, 'Cached title prompt');
  assert.equal(firstList.sessions[0].waitItems, undefined);

  const afterFirstSummary = getClaudeSummaryCacheStats();
  const afterFirstWait = getClaudeWaitCacheStats();
  assert.equal(afterFirstSummary.misses, 1);
  assert.equal(afterFirstWait.fullReads, 1);
  const initialBytesRead = afterFirstWait.bytesRead;
  assert.ok(initialBytesRead >= 200_000);

  // 2. Second listClaudeSessions on unchanged file hits catalogCache, summaryCache, and waitCache with 0 bytes read.
  const secondList = await listClaudeSessions(profile);
  assert.equal(secondList.sessions[0].title, 'Cached title prompt');
  const afterSecondCatalog = getClaudeCatalogCacheStats();
  const afterSecondSummary = getClaudeSummaryCacheStats();
  const afterSecondWait = getClaudeWaitCacheStats();
  assert.equal(afterSecondCatalog.hits, 1);
  assert.equal(afterSecondCatalog.misses, 1);
  assert.equal(afterSecondSummary.hits, 1);
  assert.equal(afterSecondSummary.misses, 1);
  assert.equal(afterSecondWait.hits, 1);
  assert.equal(afterSecondWait.bytesRead, initialBytesRead);

  // 3. Pure append reads ONLY newly appended bytes incrementally (never re-scanning the 200 KiB prefix).
  const a2 = randomUUID();
  const appendedLine =
    JSON.stringify({
      sessionId: id,
      cwd: profile,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: a1,
      type: 'assistant',
      uuid: a2,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_inc_bg',
            name: 'Agent',
            input: { description: 'Incremental background worker', run_in_background: true },
          },
        ],
      },
    }) + '\n';
  await appendFile(file, appendedLine);

  const afterAppendList = await listClaudeSessions(profile);
  assert.equal(afterAppendList.sessions[0].waitItems?.length, 1);
  assert.equal(afterAppendList.sessions[0].waitItems?.[0]?.id, 'toolu_inc_bg');

  const afterAppendWait = getClaudeWaitCacheStats();
  assert.equal(afterAppendWait.incrementalReads, 1);
  assert.equal(afterAppendWait.fullReads, 1);
  const deltaBytes = afterAppendWait.bytesRead - initialBytesRead;
  assert.equal(deltaBytes, Buffer.byteLength(appendedLine));

  // 4. Subsequent readClaudeHistory hits both summaryCache and waitCache in O(1).
  const warmRead = await readClaudeHistory(profile, id);
  assert.equal(warmRead.waiting.length, 1);
  assert.equal(warmRead.waiting[0]?.id, 'toolu_inc_bg');
  assert.equal(getClaudeWaitCacheStats().hits, 2);
  assert.equal(getClaudeWaitCacheStats().bytesRead, afterAppendWait.bytesRead);
});

test('summaryCache tracks custom-title.json edits/deletes and never serves stale title across list, lookup, and read', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-sidecar-title-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  clearClaudeSummaryCache();
  clearClaudeWaitCache();

  const project = join(profile, 'projects', 'demo');
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);
  const sidecarDir = join(project, id);
  const sidecarPath = join(sidecarDir, 'custom-title.json');
  await mkdir(sidecarDir, { recursive: true });

  const u1 = randomUUID();
  const a1 = randomUUID();
  await writeFile(
    file,
    [
      record(id, profile, u1, null, 'user', 'Original prompt title'),
      record(id, profile, a1, u1, 'assistant', [{ type: 'text', text: 'ok' }]),
    ].join('\n') + '\n',
  );

  // 1. Seed summaryCache with the default prompt title.
  assert.equal((await listClaudeSessions(profile)).sessions[0]?.title, 'Original prompt title');
  assert.equal((await findClaudeSession(profile, id)).title, 'Original prompt title');
  assert.equal((await readClaudeHistory(profile, id)).session.title, 'Original prompt title');

  // 2. Create sidecar custom-title.json without modifying .jsonl at all.
  await writeFile(sidecarPath, JSON.stringify({ customTitle: 'Sidecar Name V1' }));
  assert.equal((await listClaudeSessions(profile)).sessions[0]?.title, 'Sidecar Name V1');
  assert.equal((await findClaudeSession(profile, id)).title, 'Sidecar Name V1');
  assert.equal((await readClaudeHistory(profile, id)).session.title, 'Sidecar Name V1');

  // 3. Edit sidecar custom-title.json to a different title.
  await writeFile(sidecarPath, JSON.stringify({ customTitle: 'Sidecar Name V2 Renamed' }));
  assert.equal((await listClaudeSessions(profile)).sessions[0]?.title, 'Sidecar Name V2 Renamed');
  assert.equal((await findClaudeSession(profile, id)).title, 'Sidecar Name V2 Renamed');
  assert.equal((await readClaudeHistory(profile, id)).session.title, 'Sidecar Name V2 Renamed');

  // 4. Delete custom-title.json: list, lookup, and read MUST revert to Original prompt title.
  await rm(sidecarPath);
  assert.equal((await listClaudeSessions(profile)).sessions[0]?.title, 'Original prompt title');
  assert.equal((await findClaudeSession(profile, id)).title, 'Original prompt title');
  assert.equal((await readClaudeHistory(profile, id)).session.title, 'Original prompt title');

  // 5. Creating/deleting archived.json must invalidate catalogCache immediately even when .jsonl is untouched.
  const hitsBeforeArchive = getClaudeCatalogCacheStats().hits;
  assert.equal((await listClaudeSessions(profile)).sessions.length, 1);
  assert.equal(getClaudeCatalogCacheStats().hits, hitsBeforeArchive + 1);
  const archivedPath = join(sidecarDir, 'archived.json');
  await writeFile(
    archivedPath,
    JSON.stringify({ archived: true, at: new Date(Date.now() + 60_000).toISOString() }),
  );
  const missesBeforeArchive = getClaudeCatalogCacheStats().misses;
  await listClaudeSessions(profile);
  assert.equal(getClaudeCatalogCacheStats().misses, missesBeforeArchive + 1);
  const hitsWhileArchived = getClaudeCatalogCacheStats().hits;
  await listClaudeSessions(profile);
  assert.equal(getClaudeCatalogCacheStats().hits, hitsWhileArchived + 1);
  await rm(archivedPath);
  const missesBeforeUnarchive = getClaudeCatalogCacheStats().misses;
  assert.equal((await listClaudeSessions(profile)).sessions.length, 1);
  assert.equal(getClaudeCatalogCacheStats().misses, missesBeforeUnarchive + 1);
});

test('transcript-cache invalidates on same-length in-place overwrite and middle-overwrite-then-append', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-inplace-hist-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);

  const u1 = randomUUID();
  const a1 = randomUUID();
  const a2 = randomUUID();
  const ts = '2026-12-20T06:00:00.000Z';
  const makeRow = (
    uuid: string,
    parentUuid: string | null,
    type: 'user' | 'assistant',
    content: unknown,
  ) =>
    JSON.stringify({
      sessionId: id,
      cwd: profile,
      timestamp: ts,
      isSidechain: false,
      parentUuid,
      type,
      uuid,
      message: {
        role: type,
        content,
        ...(type === 'assistant' ? { stop_reason: 'end_turn' } : {}),
      },
    });

  const head = makeRow(u1, null, 'user', 'H'.repeat(80));
  const midA = makeRow(a1, u1, 'assistant', [{ type: 'text', text: 'alpha-reply-1111' }]);
  const midB = makeRow(a1, u1, 'assistant', [{ type: 'text', text: 'bravo-reply-2222' }]);
  const tail = makeRow(a2, a1, 'assistant', [{ type: 'text', text: 'T'.repeat(80) }]);
  assert.equal(Buffer.byteLength(midA), Buffer.byteLength(midB));

  await writeFile(file, `${head}\n${midA}\n${tail}\n`);
  await utimes(file, 1_797_200_000, 1_797_200_000);
  const st1 = await stat(file, { bigint: true });
  const first = await readClaudeHistory(profile, id);
  assert.equal(
    first.messages.some((m) => m.text === 'alpha-reply-1111'),
    true,
  );

  // 1. Same inode, exact same byte size, identical head & tail 64B, changed mtime + middle text.
  await writeFile(file, `${head}\n${midB}\n${tail}\n`);
  await utimes(file, 1_797_200_100, 1_797_200_100);
  const st2 = await stat(file, { bigint: true });
  assert.equal(st2.ino, st1.ino);
  assert.equal(st2.size, st1.size);
  const second = await readClaudeHistory(profile, id);
  assert.equal(
    second.messages.some((m) => m.text === 'bravo-reply-2222'),
    true,
  );
  assert.equal(
    second.messages.some((m) => m.text === 'alpha-reply-1111'),
    false,
  );

  // 2. Middle equal-length overwrite FOLLOWED BY appended turn (size grows, prior head/tail 64B identical).
  const a3 = randomUUID();
  const extra = makeRow(a3, a2, 'assistant', [{ type: 'text', text: 'appended-turn' }]);
  await writeFile(file, `${head}\n${midA}\n${tail}\n${extra}\n`);
  const third = await readClaudeHistory(profile, id);
  assert.equal(
    third.messages.some((m) => m.text === 'alpha-reply-1111'),
    true,
  );
  assert.equal(
    third.messages.some((m) => m.text === 'bravo-reply-2222'),
    false,
  );
  assert.equal(
    third.messages.some((m) => m.text === 'appended-turn'),
    true,
  );
});

test('listClaudeSessions isolates a single corrupt transcript while readClaudeHistory rejects {bad} with 502', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-corrupt-catalog-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  clearClaudeSummaryCache();
  clearClaudeWaitCache();

  const project = join(profile, 'projects', 'demo');
  await mkdir(project, { recursive: true });
  const healthyId = randomUUID();
  const corruptId = randomUUID();
  const badBracesId = randomUUID();

  await writeFile(
    join(project, `${healthyId}.jsonl`),
    record(healthyId, profile, randomUUID(), null, 'user', 'Healthy session') + '\n',
  );
  await writeFile(
    join(project, `${corruptId}.jsonl`),
    [
      record(corruptId, profile, randomUUID(), null, 'user', 'Corrupt mid session'),
      '{bad',
      record(corruptId, profile, randomUUID(), null, 'assistant', [
        { type: 'text', text: 'after' },
      ]),
    ].join('\n') + '\n',
  );
  await writeFile(
    join(project, `${badBracesId}.jsonl`),
    [
      record(badBracesId, profile, randomUUID(), null, 'user', 'Bad braces session'),
      '{bad}',
      record(badBracesId, profile, randomUUID(), null, 'assistant', [
        { type: 'text', text: 'end' },
      ]),
    ].join('\n') + '\n',
  );

  // Catalog listing succeeds and still returns the healthy session alongside degraded corrupt rows.
  const listed = await listClaudeSessions(profile);
  const ids = new Set(listed.sessions.map((s) => s.nativeId));
  assert.ok(ids.has(healthyId));
  assert.ok(ids.has(corruptId));
  assert.ok(ids.has(badBracesId));

  // Single-session strict history reads still reject both corrupt files with 502 source_unavailable.
  for (const id of [corruptId, badBracesId]) {
    await assert.rejects(readClaudeHistory(profile, id), (err: unknown) => {
      assert.ok(err instanceof PierError);
      assert.equal(err.code, 'source_unavailable');
      assert.equal(err.status, 502);
      return true;
    });
  }
});

test('completeSummary prefers file cwd over stale SDK info and cache capacities support 4096+ sessions', async (t) => {
  assert.ok(SUMMARY_CACHE_MAX >= 4096);
  assert.ok(WAIT_CACHE_MAX >= 4096);

  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-summary-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID();
  const file = join(dir, `${id}.jsonl`);
  await writeFile(
    file,
    record(id, '/workspace/new-inode', randomUUID(), null, 'user', 'New title') + '\n',
  );

  const res = await completeSummary(
    {
      sessionId: id,
      summary: 'Old',
      lastModified: Date.now(),
      cwd: '/workspace/stale-old-inode',
    },
    file,
  );
  assert.equal(res.fromFile, true);
  assert.equal(res.session.cwd, '/workspace/new-inode');
  assert.equal(res.session.title, 'New title');
});

test('summaryCache invalidates fallbackSessionSummary immediately when archived.json is added or removed without touching jsonl', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pier-claude-fallback-archive-'));
  const priorConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = profile;
  t.after(async () => {
    if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorConfigDir;
    await rm(profile, { recursive: true, force: true });
  });

  clearClaudeSummaryCache();
  clearClaudeWaitCache();

  const project = join(profile, 'projects', 'demo');
  const id = randomUUID();
  const file = join(project, `${id}.jsonl`);
  const sidecarDir = join(project, id);
  const archivedPath = join(sidecarDir, 'archived.json');
  await mkdir(sidecarDir, { recursive: true });

  // Wrapper-prefixed prompt so SDK getSessionInfo returns undefined and summary() caches via fallbackSessionSummary.
  const u1 = randomUUID();
  const a1 = randomUUID();
  await writeFile(
    file,
    [
      record(
        id,
        profile,
        u1,
        null,
        'user',
        '<pier-matter-context>\nmatter=demo\n</pier-matter-context>\nActual task title',
      ),
      record(id, profile, a1, u1, 'assistant', [{ type: 'text', text: 'done' }]),
    ].join('\n') + '\n',
  );

  const expectedTitle =
    '<pier-matter-context> matter=demo </pier-matter-context> Actual task title';
  const initialFound = await findClaudeSession(profile, id);
  assert.equal(initialFound.title, expectedTitle);
  const initialRead = await readClaudeHistory(profile, id);
  assert.equal(initialRead.session.title, expectedTitle);

  // Create archived.json without modifying .jsonl -> both findClaudeSession and readClaudeHistory MUST fail with 404.
  await writeFile(
    archivedPath,
    JSON.stringify({ archived: true, at: new Date(Date.now() + 60_000).toISOString() }),
  );
  await assert.rejects(
    () => findClaudeSession(profile, id),
    (err: unknown) =>
      err instanceof PierError && err.code === 'session_not_found' && err.status === 404,
  );
  await assert.rejects(
    () => readClaudeHistory(profile, id),
    (err: unknown) =>
      err instanceof PierError && err.code === 'session_not_found' && err.status === 404,
  );

  // Removing archived.json restores visibility immediately.
  await rm(archivedPath);
  assert.equal((await findClaudeSession(profile, id)).title, expectedTitle);
  assert.equal((await readClaudeHistory(profile, id)).session.title, expectedTitle);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import { findClaudeSession, readClaudeHistory, readClaudeTerminals } from '../src/history.ts';
import { fileContainsUtf8Token, transcriptEntries } from '../src/json-lines.ts';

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

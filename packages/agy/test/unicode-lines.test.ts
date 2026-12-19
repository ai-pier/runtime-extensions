import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTranscriptSnapshot } from '../src/transcript-reader.ts';

test('transcript_full.jsonl keeps U+2028/U+2029 inside content as one record', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'agy-unicode-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sid = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const logsDir = join(profile, 'brain', sid, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });

  const brokenText = 'first\u2028line\u2029end';
  const rows = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-14T05:00:00Z',
      content: `<USER_REQUEST>\n${brokenText}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-14T05:00:01Z',
      model: 'gemini-test',
      content: `reply\u2028with\u2029separators`,
    }),
  ];
  // Write the bytes with the Unicode separators embedded in a single JSON line.
  await writeFile(join(logsDir, 'transcript_full.jsonl'), rows.join('\n') + '\n');

  const snapshot = await readTranscriptSnapshot(profile, sid);
  assert.ok(snapshot);
  const userText = snapshot.messages.find((m) => m.role === 'user')?.text ?? '';
  assert.ok(
    userText.includes(brokenText),
    `user text lost separators: ${JSON.stringify(userText)}`,
  );
  const assistantText = snapshot.messages.find((m) => m.role === 'assistant')?.text ?? '';
  assert.ok(
    assistantText.includes('reply\u2028with\u2029separators'),
    `assistant text lost separators: ${JSON.stringify(assistantText)}`,
  );
});

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLegacyHistory } from '../src/legacy-reader.ts';

const row = (type: string, payload: unknown) =>
  JSON.stringify({ timestamp: '2026-01-02T03:04:05Z', type, payload });

test('readLegacyHistory skips a corrupt middle record and keeps later facts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  const content = [
    row('session_meta', { id: 'sample' }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row('response_item', {
      type: 'function_call',
      call_id: 'call-1',
      name: 'shell',
      arguments: '{}',
    }),
    '{this is not valid json',
    row('response_item', {
      type: 'function_call_output',
      call_id: 'call-1',
      output: 'ok',
    }),
    row('event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
    '',
  ].join('\n');
  await writeFile(file, content);

  const turns = await readLegacyHistory(file, 'sample', Buffer.byteLength(content));
  const facts = turns.get('turn-1');
  assert.ok(facts, 'turn facts should survive the corrupt record');
  assert.ok(facts.calls.has('call-1'), 'call before corruption must be retained');
  const call = facts.calls.get('call-1');
  assert.equal(call?.item.contentItems, 'ok');
});

test('readLegacyHistory ignores a trailing unterminated fragment', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-legacy-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  const terminated =
    [
      row('session_meta', { id: 'sample' }),
      row('event_msg', { type: 'task_started', turn_id: 'turn-2' }),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-2',
        name: 'shell',
        arguments: '{}',
      }),
    ].join('\n') + '\n';
  // A partially appended final record has no LF and must not be parsed.
  const content =
    terminated +
    row('response_item', { type: 'function_call_output', call_id: 'call-2', output: 'partial' });
  await writeFile(file, content);

  const turns = await readLegacyHistory(file, 'sample', Buffer.byteLength(content));
  const call = turns.get('turn-2')?.calls.get('call-2');
  assert.equal(call?.item.contentItems, undefined);
});

test('readLegacyHistory still rejects a parseable foreign session identity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-legacy-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'rollout.jsonl');
  const content = row('session_meta', { id: 'other' }) + '\n';
  await writeFile(file, content);
  await assert.rejects(readLegacyHistory(file, 'sample', Buffer.byteLength(content)), {
    code: 'codex_identity',
  });
});

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { jsonLines } from '../src/json-lines.ts';

async function collect(input: Readable): Promise<string[]> {
  const lines = jsonLines(input);
  const out: string[] = [];
  for await (const line of lines as AsyncIterable<string>) out.push(line);
  return out;
}

test('ACP jsonLines preserves U+2028/U+2029 inside JSON frames', async () => {
  const frame = JSON.stringify({ method: 'session/update', params: { text: 'a\u2028b\u2029c' } });
  const lines = await collect(Readable.from([frame + '\n']));
  assert.deepEqual(lines, [frame]);
  const parsed = JSON.parse(lines[0]) as { params: { text: string } };
  assert.equal(parsed.params.text, 'a\u2028b\u2029c');
});

test('ACP jsonLines handles CRLF and chunked multibyte delivery', async () => {
  const frame = JSON.stringify({ text: '中文\u2028测试' });
  const buffer = Buffer.from(`{"id":1}\r\n${frame}\n`, 'utf8');
  const chunks: Buffer[] = [];
  for (let i = 0; i < buffer.length; i += 5) chunks.push(buffer.subarray(i, i + 5));
  const lines = await collect(Readable.from(chunks));
  assert.deepEqual(lines, ['{"id":1}', frame]);
});

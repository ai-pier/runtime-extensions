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

test('jsonLines keeps U+2028/U+2029 inside a JSON frame intact', async () => {
  const frame = JSON.stringify({ text: 'line1\u2028line2\u2029line3' });
  const lines = await collect(Readable.from([frame + '\n']));
  assert.deepEqual(lines, [frame]);
  const parsed = JSON.parse(lines[0]) as { text: string };
  assert.equal(parsed.text, 'line1\u2028line2\u2029line3');
});

test('jsonLines accepts CRLF and LF delimiters without leaving CR behind', async () => {
  const lines = await collect(Readable.from(['{"a":1}\r\n{"b":2}\n']));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test('jsonLines reassembles a frame split across arbitrary byte chunks', async () => {
  const frame = JSON.stringify({ text: '中文\u2028分隔\u2029' });
  const buffer = Buffer.from(frame + '\n', 'utf8');
  const chunks: Buffer[] = [];
  for (let i = 0; i < buffer.length; i += 3) chunks.push(buffer.subarray(i, i + 3));
  const lines = await collect(Readable.from(chunks));
  assert.deepEqual(lines, [frame]);
});

test('jsonLines emits a final unterminated frame', async () => {
  const lines = await collect(Readable.from(['{"tail":true}']));
  assert.deepEqual(lines, ['{"tail":true}']);
});

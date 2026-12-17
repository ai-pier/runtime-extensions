import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import split from 'split2';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { PierError } from '@ai-pier/core';
import { object } from './tool-step.ts';

// JSONL frames end at LF (or CRLF). Node readline also splits at U+2028 and
// U+2029, both legal characters inside provider text, tool results and CLI deltas.
export function jsonLines(input: Readable) {
  return input.pipe(split(/\r?\n/));
}

export async function* transcriptEntries(path: string, maxBytes?: number) {
  const input = createReadStream(path, { end: maxBytes === undefined ? undefined : maxBytes - 1 });
  const lines = jsonLines(input);
  input.on('error', (error) => lines.destroy(error));
  let partial = false;
  try {
    for await (const line of lines as AsyncIterable<string>) {
      if (!line.trim()) continue;
      if (partial) throw new PierError('source_unavailable', '原生会话包含无法解析的记录。', 502);
      let row;
      try {
        row = object(JSON.parse(line));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A snapshot can end during an append or at the title reader's byte limit.
        partial = true;
        continue;
      }
      if (typeof row.type === 'string') yield row as SessionStoreEntry;
    }
  } finally {
    input.destroy();
  }
}

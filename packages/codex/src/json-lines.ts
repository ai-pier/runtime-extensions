import type { Readable } from 'node:stream';
import split from 'split2';

// JSONL frames end at LF (or CRLF). Node readline also splits at U+2028 and
// U+2029, both legal characters inside provider text, tool results and CLI deltas.
// split2 decodes chunks with StringDecoder and only matches the explicit LF/CRLF
// separator, so those Unicode line separators stay inside one JSON frame.
export function jsonLines(input: Readable) {
  return input.pipe(split(/\r?\n/));
}

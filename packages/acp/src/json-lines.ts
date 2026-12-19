import type { Readable } from 'node:stream';
import split from 'split2';

// ACP frames are newline-delimited JSON. Node readline additionally splits at
// U+2028/U+2029, which are legal inside JSON string values; split2 only matches
// the explicit LF/CRLF separator while decoding UTF-8 across chunk boundaries.
export function jsonLines(input: Readable) {
  return input.pipe(split(/\r?\n/));
}

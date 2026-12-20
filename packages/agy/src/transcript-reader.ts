import { createReadStream, type BigIntStats } from 'node:fs';
import { stat as defaultStat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';
import { PierError, type Message } from '@ai-pier/core';
import type { StoredToolBody, TranscriptSnapshot } from '@ai-pier/adapter-acp/core';
import {
  buildSnapshotFromRows,
  type CachedTurnRange,
  type RawTranscriptRow,
  type SnapshotReuseIndex,
} from './transcript.ts';
import { readNativeErrorSteps, type NativeErrorSet } from './native-errors.ts';

// `bytes` proxies source-file size; cached DTOs share object identity with the
// BuildState reuse maps, so the retained heap is far smaller than this proxy.
// The bound must exceed the largest real transcript (~35 MB observed) or the
// entry is rejected on set and every unchanged read rebuilds.
const snapshots = new LRUCache<string, TranscriptSnapshot>({
  max: 32,
  maxSize: 128 * 1024 * 1024,
  sizeCalculation: (snapshot) => Math.max(1024, snapshot.bytes),
});

const pendingSnapshots = new Map<string, Promise<TranscriptSnapshot | undefined>>();
const fileReadQueues = new Map<string, Promise<void>>();

export type TranscriptReadTail = (filePath: string, start: number, end: number) => Promise<Buffer>;

export type TranscriptStat = (filePath: string, options: { bigint: true }) => Promise<BigIntStats>;

export interface ReadTranscriptSnapshotOptions {
  stat?: TranscriptStat;
  readTail?: TranscriptReadTail;
  readErrors?: (profile: string, nativeId: string) => Promise<NativeErrorSet>;
}

function enqueueFileRead<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = fileReadQueues.get(filePath) ?? Promise.resolve();
  const result = previous.then(task);
  const tail: Promise<void> = result.then(
    () => undefined,
    () => undefined,
  );
  fileReadQueues.set(filePath, tail);
  void tail.finally(() => {
    if (fileReadQueues.get(filePath) === tail) fileReadQueues.delete(filePath);
  });
  return result;
}

/**
 * Incremental build state per transcript file. The JSONL is append-only and a
 * row's position is stable, so parsed rows are retained and only newly appended
 * bytes are decoded. `messages`/`bodies` memoize constructed DTOs by a source
 * position key, letting unchanged messages keep object identity across
 * revisions (the daemon's digest memo then hashes each stable snapshot once).
 */
interface BuildState {
  rows: RawTranscriptRow[];
  /** Byte offset up to which the file has been read. */
  size: number;
  dev: bigint;
  ino: bigint;
  /** Unterminated trailing line carried across reads. */
  partial: string;
  /** A LF-terminated line failed to parse and a following line appeared. */
  badLine: boolean;
  /** Stateful UTF-8 decoder so a multibyte char split across reads survives. */
  decoder: StringDecoder;
  messages: Map<string, Message>;
  bodies: Map<string, StoredToolBody>;
  ranges: Map<string, CachedTurnRange>;
}

const buildStates = new LRUCache<string, BuildState>({ max: 4 });

function createBuildState(dev: bigint, ino: bigint): BuildState {
  return {
    rows: [],
    size: 0,
    dev,
    ino,
    partial: '',
    badLine: false,
    decoder: new StringDecoder('utf8'),
    messages: new Map(),
    bodies: new Map(),
    ranges: new Map(),
  };
}

function corruptHistory(): PierError {
  return new PierError('source_unavailable', 'Agy CLI 会话历史包含无法解析的记录。', 502);
}

/**
 * Decode one line. Returns `undefined` for invalid JSON (a torn flush), `null`
 * for valid JSON that is not a record object, and the row otherwise.
 */
function parseRecord(line: string): RawTranscriptRow | null | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as RawTranscriptRow;
  }
  return null;
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * Ingest newly decoded text into the retained row set. Mirrors the historical
 * whole-file tolerance: a parse failure is tolerated only while it is the
 * final line of the current read; any later non-empty line makes the history
 * unusable. A complete JSON object without a trailing LF is accepted early.
 */
function ingestText(state: BuildState, text: string): void {
  if (!text) return;
  const combined = state.partial + text;
  const segments = combined.split('\n');
  const endsWithLf = combined.endsWith('\n');
  const completeLines = endsWithLf ? segments.slice(0, -1) : segments.slice(0, -1);
  const tail = endsWithLf ? '' : segments[segments.length - 1];

  let badLine = state.badLine;
  for (const rawLine of completeLines) {
    const line = stripCr(rawLine);
    if (!line.trim()) continue;
    if (badLine) throw corruptHistory();
    const record = parseRecord(line);
    if (record === undefined) {
      badLine = true;
      continue;
    }
    badLine = false;
    if (record) state.rows.push(record);
  }

  if (tail.trim()) {
    if (badLine) throw corruptHistory();
    const record = parseRecord(stripCr(tail));
    if (record === undefined) {
      // The owner may still be flushing the final line; carry it forward.
      state.partial = tail;
      state.badLine = false;
      return;
    }
    state.partial = '';
    state.badLine = false;
    if (record) state.rows.push(record);
    return;
  }

  state.partial = '';
  state.badLine = badLine;
}

function readTail(filePath: string, start: number, end: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = createReadStream(filePath, { start, end });
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function readRevision(
  filePath: string,
  nativeId: string,
  statImpl: TranscriptStat,
  readTailImpl: TranscriptReadTail,
  errors: NativeErrorSet,
): Promise<TranscriptSnapshot | undefined> {
  let info: BigIntStats;
  try {
    info = await statImpl(filePath, { bigint: true });
    if (!info.isFile() || info.size === 0n) {
      buildStates.delete(filePath);
      return undefined;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      buildStates.delete(filePath);
      return undefined;
    }
    throw error;
  }

  const fileRevision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const revision = `${fileRevision}#${errors.revision}`;
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  const bytes = Number(info.size);
  let state = buildStates.get(filePath);
  if (!state || state.dev !== info.dev || state.ino !== info.ino || bytes < state.size) {
    state = createBuildState(info.dev, info.ino);
    buildStates.set(filePath, state);
  }

  if (bytes > state.size) {
    try {
      const buffer = await readTailImpl(filePath, state.size, bytes - 1);
      const decoded = state.decoder.write(buffer);
      ingestText(state, decoded);
      state.size = bytes;
    } catch (error) {
      buildStates.delete(filePath);
      throw error;
    }
  }

  const reuse: SnapshotReuseIndex = {
    messages: state.messages,
    bodies: state.bodies,
    ranges: state.ranges,
  };
  const snapshot = buildSnapshotFromRows(
    nativeId,
    state.rows,
    revision,
    bytes,
    reuse,
    errors.steps,
  );

  const current = await statImpl(filePath, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    },
  );
  if (
    current &&
    `${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}` ===
      fileRevision
  ) {
    snapshots.set(filePath, snapshot);
  }
  return snapshot;
}

export async function readTranscriptSnapshot(
  profile: string,
  nativeId: string,
  options: ReadTranscriptSnapshotOptions = {},
): Promise<TranscriptSnapshot | undefined> {
  const statImpl = options.stat ?? defaultStat;
  const readTailImpl = options.readTail ?? readTail;
  const readErrors = options.readErrors ?? readNativeErrorSteps;
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let info;
  try {
    info = await statImpl(filePath, { bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  const errors = await readErrors(profile, nativeId);
  const revision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}#${errors.revision}`;
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  // A change can wake the observer and several HTTP readers together. Only
  // coalesce reads for exactly this file revision. Different revisions still
  // queue on one file so their shared BuildState advances one revision at a time.
  const key = JSON.stringify([filePath, revision]);
  const pending = pendingSnapshots.get(key);
  if (pending) return pending;
  const reading = enqueueFileRead(filePath, () =>
    readRevision(filePath, nativeId, statImpl, readTailImpl, errors),
  ).finally(() => {
    pendingSnapshots.delete(key);
  });
  pendingSnapshots.set(key, reading);
  return reading;
}

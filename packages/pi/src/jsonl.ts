import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import split from 'split2';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { isPiAbsolutePath } from './config.ts';

const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const headerSchema = z
  .object({
    type: z.literal('session'),
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
    id: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/),
    cwd: z.string().min(1).refine(isPiAbsolutePath, 'Expected an absolute header cwd'),
    timestamp,
    parentSession: z.string().optional(),
  })
  .passthrough();
const entrySchema = z
  .object({
    type: z.string().min(1),
    id: z.string().min(1).max(512),
    parentId: z.string().min(1).max(512).nullable(),
    timestamp: timestamp.optional(),
  })
  .catchall(z.unknown());

export type PiHeader = z.infer<typeof headerSchema>;
export type PiEntry = z.infer<typeof entrySchema>;
export interface PiFingerprint {
  device: number;
  inode: number;
  size: number;
  modified: number;
  /** Completed byte prefix, excluding an unfinished append. */
  completedBytes: number;
  hash: string;
}
export interface PiSnapshot {
  header: PiHeader;
  entries: PiEntry[];
  leafId: string | null;
  revision: string;
  fingerprint: PiFingerprint;
}
export const piHistoryLimits = {
  fileBytes: 64 * 1024 * 1024,
  lineBytes: 16 * 1024 * 1024,
  entries: 100_000,
  catalogBytes: 64 * 1024,
} as const;

function corruption(file: string, line: number, error: unknown): PierError {
  const detail = error instanceof Error ? error.message : String(error);
  return new PierError('pi_history_corrupt', `${file}:${line}: ${detail}`, 422);
}

/** split2 is configured for LF only; its final fragment is never fed to it. */
async function parseCompleteLines(buffer: Buffer, file: string): Promise<unknown[]> {
  const end = buffer.lastIndexOf(0x0a);
  if (buffer.length - end - 1 > piHistoryLimits.lineBytes)
    throw new PierError(
      'pi_history_limit',
      `Unfinished JSONL record exceeds line bound: ${file}`,
      413,
    );
  if (end < 0) return [];
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end + 1));
  } catch (error) {
    throw corruption(file, 1, error);
  }
  const stream = Readable.from([buffer.subarray(0, end + 1)]).pipe(
    split('\n', {
      maxLength: piHistoryLimits.lineBytes,
    }),
  );
  const records: unknown[] = [];
  let line = 0;
  try {
    for await (const value of stream) {
      line++;
      const raw: unknown = value;
      if (typeof raw !== 'string') throw corruption(file, line, 'Invalid line framing');
      if (Buffer.byteLength(raw, 'utf8') > piHistoryLimits.lineBytes)
        throw new PierError(
          'pi_history_limit',
          `JSONL record exceeds line bound: ${file}:${line}`,
          413,
        );
      const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!text.trim()) throw corruption(file, line, 'Empty JSONL record');
      try {
        records.push(JSON.parse(text) as unknown);
      } catch (error) {
        throw corruption(file, line, error);
      }
      if (records.length > piHistoryLimits.entries)
        throw new PierError('pi_history_limit', `Too many entries in ${file}`, 413);
    }
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw corruption(file, line, error);
  }
  return records;
}

async function readBoundedBytes(file: string, maximum: number, prefix: boolean) {
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new PierError('pi_history_corrupt', `Not a file: ${file}`, 422);
    if (!prefix && before.size > maximum)
      throw new PierError('pi_history_limit', `History exceeds ${maximum} bytes: ${file}`, 413);
    const size = Math.min(before.size, maximum);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== size || after.size < before.size)
      throw new PierError('pi_history_rewritten', `File truncated during read: ${file}`, 409);
    return { buffer, stat: before };
  } finally {
    await handle.close();
  }
}

function parseHeader(record: unknown, file: string): PiHeader {
  try {
    return headerSchema.parse(record);
  } catch (error) {
    throw corruption(file, 1, error);
  }
}

/** Catalog prefix is bounded; the header, never the directory encoding, owns cwd. */
export async function readPiHeader(file: string) {
  const { buffer, stat } = await readBoundedBytes(file, piHistoryLimits.catalogBytes, true);
  const records = await parseCompleteLines(buffer, file);
  if (!records.length) throw corruption(file, 1, 'Missing complete session header');
  const header = parseHeader(records[0], file);
  let title = '';
  for (const record of records.slice(1)) {
    const object = z.record(z.string(), z.unknown()).safeParse(record);
    if (!object.success) throw corruption(file, 2, object.error);
    if (object.data.type === 'session_info' && typeof object.data.name === 'string')
      title = object.data.name;
    if (!title && object.data.type === 'message') {
      const message = z
        .object({ role: z.literal('user'), content: z.union([z.string(), z.array(z.unknown())]) })
        .safeParse(object.data.message);
      if (message.success) {
        title =
          typeof message.data.content === 'string'
            ? message.data.content
            : message.data.content
                .map((block) => {
                  const parsed = z
                    .object({ type: z.literal('text'), text: z.string() })
                    .safeParse(block);
                  return parsed.success ? parsed.data.text : '';
                })
                .join(' ');
      }
    }
  }
  return {
    header,
    title: title.slice(0, 160) || 'Pi session',
    updatedAt: stat.mtime.toISOString(),
  };
}

/** Reads native versions directly, without invoking a migration-capable Pi API. */
export async function readPiSnapshot(file: string): Promise<PiSnapshot> {
  const { buffer, stat } = await readBoundedBytes(file, piHistoryLimits.fileBytes, false);
  const records = await parseCompleteLines(buffer, file);
  if (!records.length) throw corruption(file, 1, 'Missing complete session header');
  const header = parseHeader(records[0], file);
  const entries: PiEntry[] = [];
  const ids = new Set<string>();
  for (const [index, record] of records.slice(1).entries()) {
    try {
      const input = z.record(z.string(), z.unknown()).parse(record);
      if (header.version === 1) {
        input.id = `v1-${index}`;
        input.parentId = entries.at(-1)?.id ?? null;
        if (input.type === 'compaction' && typeof input.firstKeptEntryIndex === 'number') {
          const kept = input.firstKeptEntryIndex;
          if (!Number.isSafeInteger(kept) || kept < 1 || kept > index + 1)
            throw new Error('Invalid legacy compaction firstKeptEntryIndex');
          input.firstKeptEntryId = `v1-${kept - 1}`;
        }
      }
      const entry = entrySchema.parse(input);
      if (entry.type === 'session') throw new Error('Repeated session header');
      if (ids.has(entry.id)) throw new Error(`Duplicate entry ID ${entry.id}`);
      if (entry.parentId !== null && !ids.has(entry.parentId))
        throw new Error(`Missing or forward parent ${entry.parentId}`);
      if (header.version < 3 && entry.type === 'message') {
        const message = z.record(z.string(), z.unknown()).parse(entry.message);
        if (message.role === 'hookMessage') entry.message = { ...message, role: 'custom' };
      }
      ids.add(entry.id);
      entries.push(entry);
    } catch (error) {
      throw corruption(file, index + 2, error);
    }
  }
  const completedBytes = buffer.lastIndexOf(0x0a) + 1;
  const hash = createHash('sha256').update(buffer.subarray(0, completedBytes)).digest('hex');
  return {
    header,
    entries,
    leafId: entries.at(-1)?.id ?? null,
    revision: hash,
    fingerprint: {
      device: stat.dev,
      inode: stat.ino,
      size: stat.size,
      modified: stat.mtimeMs,
      completedBytes,
      hash,
    },
  };
}

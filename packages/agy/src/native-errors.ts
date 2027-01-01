import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { LRUCache } from 'lru-cache';
import {
  nativeIdPattern,
  sanitizeFailureDetail,
  type Message,
  type TurnFailureLink,
} from '@ai-pier/core';
import {
  agyErrorTitle,
  buildAgyErrorDetail,
  extractAgyRpcDetailsMetadata,
} from './error-metadata.ts';

/**
 * Native terminal errors (quota exhausted, account verification, model failure)
 * are persisted by Agy only as ERROR_MESSAGE steps in `conversations/<id>.db`.
 * Its `transcript_full.jsonl` writer omits every user-facing error step, so the
 * transcript alone shows a delivered prompt followed by silence. This module is
 * the single reader of that fact; transcript projection merges it by step index.
 */
export const errorMessageStepType = 17;

const diagnostics = channel('ai-pier.agy.native-errors');
const maxMessageChars = 300;

export interface NativeErrorStep {
  stepIndex: number;
  at?: string;
  /** Native user-facing message (`ErrorDetails.user_error_message`). */
  message: string;
  code?: number;
  reason?: string;
  model?: string;
  resetAt?: string;
  validationMessage?: string;
  validationUrl?: string;
  appealUrl?: string;
  learnMoreUrl?: string;
  links?: readonly TurnFailureLink[];
}

export interface NativeErrorSet {
  revision: string;
  steps: readonly NativeErrorStep[];
}

const emptyErrorSet: NativeErrorSet = { revision: 'none', steps: [] };

interface ErrorDetails {
  message?: string;
  benign: boolean;
  code?: number;
  rpcDetails: string[];
}

function readTimestamp(bytes: Uint8Array): string | undefined {
  const reader = new BinaryReader(bytes);
  let seconds = 0;
  let nanos = 0;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.Varint) seconds = Number(reader.int64());
    else if (field === 2 && wireType === WireType.Varint) nanos = reader.int32();
    else reader.skip(wireType, field);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

/** Step metadata: field 1 is the creation `google.protobuf.Timestamp`. */
function readMetadataTime(bytes: Uint8Array): string | undefined {
  const reader = new BinaryReader(bytes);
  let at: string | undefined;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.LengthDelimited) at = readTimestamp(reader.bytes());
    else reader.skip(wireType, field);
  }
  return at;
}

/** `ErrorDetails`: 1 user message, 4 benign flag, 7 error code, 10 rpc detail JSON. */
function readErrorDetails(bytes: Uint8Array): ErrorDetails {
  const reader = new BinaryReader(bytes);
  const details: ErrorDetails = { benign: false, rpcDetails: [] };
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.LengthDelimited) details.message = reader.string();
    else if (field === 4 && wireType === WireType.Varint) details.benign = reader.bool();
    else if (field === 7 && wireType === WireType.Varint) details.code = reader.int32();
    else if (field === 10 && wireType === WireType.LengthDelimited)
      details.rpcDetails.push(reader.string());
    else reader.skip(wireType, field);
  }
  return details;
}

/** ERROR_MESSAGE step body: field 3 holds `ErrorDetails`. */
function readErrorStep(bytes: Uint8Array): ErrorDetails | undefined {
  const reader = new BinaryReader(bytes);
  let details: ErrorDetails | undefined;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 3 && wireType === WireType.LengthDelimited)
      details = readErrorDetails(reader.bytes());
    else reader.skip(wireType, field);
  }
  return details;
}

/**
 * Decode one persisted step. Returns `undefined` for steps the user never sees
 * (internal retries without a user message, or errors the runtime marks benign).
 */
export function decodeNativeErrorStep(
  stepIndex: number,
  payload: Uint8Array,
): NativeErrorStep | undefined {
  const reader = new BinaryReader(payload);
  let stepType: number | undefined;
  let at: string | undefined;
  let details: ErrorDetails | undefined;
  while (reader.pos < reader.len) {
    const [field, wireType] = reader.tag();
    if (field === 1 && wireType === WireType.Varint) stepType = reader.int32();
    else if (field === 5 && wireType === WireType.LengthDelimited)
      at = readMetadataTime(reader.bytes());
    else if (field === 24 && wireType === WireType.LengthDelimited)
      details = readErrorStep(reader.bytes());
    else reader.skip(wireType, field);
  }
  if (stepType !== errorMessageStepType || !details || details.benign) return undefined;
  const rawMessage = details.message?.trim();
  const firstLine = rawMessage?.split(/\r?\n/)[0];
  const message = firstLine ? sanitizeFailureDetail(firstLine, maxMessageChars).trim() : '';
  if (!message) return undefined;
  const meta = extractAgyRpcDetailsMetadata(details.rpcDetails, rawMessage);
  return {
    stepIndex,
    ...(at && { at }),
    message,
    ...(details.code !== undefined && details.code > 0 && { code: details.code }),
    ...(meta.reason && { reason: meta.reason }),
    ...(meta.model && { model: meta.model }),
    ...(meta.resetAt && { resetAt: meta.resetAt }),
    ...(meta.validationMessage && { validationMessage: meta.validationMessage }),
    ...(meta.validationUrl && { validationUrl: meta.validationUrl }),
    ...(meta.appealUrl && { appealUrl: meta.appealUrl }),
    ...(meta.learnMoreUrl && { learnMoreUrl: meta.learnMoreUrl }),
    ...(meta.links?.length && { links: meta.links }),
  };
}

export function nativeErrorTitle(step: NativeErrorStep): string {
  return agyErrorTitle(step);
}

export function nativeErrorMessage(step: NativeErrorStep, turnId: string): Message {
  const detail = buildAgyErrorDetail(step);
  return {
    id: `${turnId}/step-${step.stepIndex}/error`,
    turnId,
    sourceMessageId: `step-${step.stepIndex}`,
    nativeType: 'errorMessage',
    role: 'system',
    text: step.message,
    ...(step.at && { at: step.at }),
    presentation: {
      kind: 'notice',
      title: nativeErrorTitle(step),
      status: 'failed',
      ...(step.links?.length && { links: [...step.links] }),
      ...(detail && { detail }),
    },
  };
}

export const NATIVE_ERROR_CACHE_MAX = 2048;
export const NATIVE_ERROR_CACHE_TTL_MS = 30 * 60_000;

interface CachedNativeErrorEntry {
  fileRevision: string;
  set: NativeErrorSet;
}

const errorSets = new LRUCache<string, CachedNativeErrorEntry>({
  max: NATIVE_ERROR_CACHE_MAX,
  ttl: NATIVE_ERROR_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

function computeNativeErrorContentRevision(steps: readonly NativeErrorStep[]): string {
  if (steps.length === 0) return 'none';
  return `sha256:${createHash('sha256').update(JSON.stringify(steps)).digest('base64url')}`;
}

function buildImmutableReadonlyUri(dbPath: string): string {
  const url = pathToFileURL(resolve(dbPath));
  url.searchParams.set('immutable', '1');
  return url.href;
}

interface FileStatInfo {
  revision: string;
  size: bigint;
}

async function fileStatInfo(path: string): Promise<FileStatInfo | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return info.isFile()
      ? { revision: `${info.ino}:${info.size}:${info.mtimeNs}`, size: info.size }
      : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function queryErrorSteps(dbPath: string, immutable: boolean): NativeErrorStep[] {
  const target = immutable ? buildImmutableReadonlyUri(dbPath) : dbPath;
  const db = new DatabaseSync(target, { readOnly: true, timeout: 1000 });
  try {
    const rows = db
      .prepare('SELECT idx, step_payload FROM steps WHERE step_type = ? ORDER BY idx')
      .all(errorMessageStepType);
    const steps: NativeErrorStep[] = [];
    for (const row of rows) {
      const { idx, step_payload: payload } = row;
      if (typeof idx !== 'number' || !(payload instanceof Uint8Array)) continue;
      let step: NativeErrorStep | undefined;
      try {
        step = decodeNativeErrorStep(idx, payload);
      } catch (error) {
        // One undecodable row must not hide the remaining native errors.
        diagnostics.publish({ stage: 'decode', code: diagnosticCode(error) });
        continue;
      }
      if (step) steps.push(step);
    }
    return steps;
  } finally {
    db.close();
  }
}

function diagnosticCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'unavailable';
}

/**
 * Read user-facing native error steps for one conversation. The DB and its
 * non-empty WAL revisions key the cache, so unchanged conversations cost two
 * `stat` calls. When no non-empty `-wal` sidecar exists on disk (absent or
 * 0-byte), the DB is opened in SQLite immutable read-only URI mode so reading
 * WAL-mode DBs never creates or touches `-wal`/`-shm` sidecar files. An
 * unreadable DB publishes a diagnostic and is not cached; transcript facts stay
 * authoritative for every other projection.
 */
export async function readNativeErrorSteps(
  profile: string,
  nativeId: string,
): Promise<NativeErrorSet> {
  if (!nativeIdPattern.test(nativeId)) return emptyErrorSet;
  const dbPath = join(profile, 'conversations', `${nativeId}.db`);
  const [dbInfo, walInfo] = await Promise.all([
    fileStatInfo(dbPath),
    fileStatInfo(`${dbPath}-wal`),
  ]);
  if (!dbInfo) {
    errorSets.delete(dbPath);
    return emptyErrorSet;
  }
  // A 0-byte `-wal` holds zero WAL frames (even the WAL header is 32 bytes);
  // treat it identically to absent so pre-existing empty WAL files neither bust
  // the cache nor trigger `.db-shm` writes/unlinks via non-immutable opens.
  const hasActiveWal = walInfo !== undefined && walInfo.size > 0n;
  const fileRevision = `${dbInfo.revision}|${hasActiveWal ? walInfo.revision : '-'}`;
  const cached = errorSets.get(dbPath);
  if (cached?.fileRevision === fileRevision) return cached.set;
  let steps: NativeErrorStep[];
  try {
    steps = queryErrorSteps(dbPath, !hasActiveWal);
  } catch (error) {
    diagnostics.publish({ stage: 'read', code: diagnosticCode(error) });
    return { revision: `unavailable:${fileRevision}`, steps: [] };
  }
  // Key downstream transcript caches by decoded error CONTENT rather than raw
  // DB/WAL mtime so normal tool/planner WAL writes never invalidate warm
  // transcript snapshots, build states, tail windows, or observed inventories.
  const contentRevision = computeNativeErrorContentRevision(steps);
  if (cached && cached.set.revision === contentRevision) {
    cached.fileRevision = fileRevision;
    return cached.set;
  }
  const set: NativeErrorSet = { revision: contentRevision, steps };
  errorSets.set(dbPath, { fileRevision, set });
  return set;
}

export function clearNativeErrorCache(): void {
  errorSets.clear();
}

export function getNativeErrorCacheSize(): number {
  return errorSets.size;
}

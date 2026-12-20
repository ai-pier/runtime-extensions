import { channel } from 'node:diagnostics_channel';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import { nativeIdPattern, type Message } from '@ai-pier/core';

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
}

export interface NativeErrorSet {
  revision: string;
  steps: readonly NativeErrorStep[];
}

const emptyErrorSet: NativeErrorSet = { revision: 'none', steps: [] };

const errorInfoSchema = z.object({
  '@type': z.string(),
  reason: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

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

function readErrorInfo(rpcDetails: readonly string[]) {
  for (const raw of rpcDetails) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const info = errorInfoSchema.safeParse(parsed);
    if (info.success && info.data['@type'].endsWith('google.rpc.ErrorInfo')) return info.data;
  }
  return undefined;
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
  const message = details.message?.trim().split(/\r?\n/)[0]?.slice(0, maxMessageChars);
  if (!message) return undefined;
  const info = readErrorInfo(details.rpcDetails);
  const model = info?.metadata?.model?.trim();
  const reset = info?.metadata?.quotaResetTimeStamp;
  const resetMs = reset ? Date.parse(reset) : Number.NaN;
  return {
    stepIndex,
    ...(at && { at }),
    message,
    ...(details.code !== undefined && details.code > 0 && { code: details.code }),
    ...(info?.reason && { reason: info.reason }),
    ...(model && { model }),
    ...(Number.isFinite(resetMs) && { resetAt: new Date(resetMs).toISOString() }),
  };
}

export function nativeErrorTitle(step: NativeErrorStep): string {
  const model = step.model ? `（${step.model}）` : '';
  if (step.reason === 'QUOTA_EXHAUSTED' || (step.code === 429 && /quota/i.test(step.message))) {
    return `模型额度已用尽${model}，可切换其他模型或通道后重发`;
  }
  if (step.code === 429 || step.reason === 'RATE_LIMIT_EXCEEDED') {
    return `模型请求被限流${model}，请稍后重发或切换模型`;
  }
  if (step.reason === 'VALIDATION_REQUIRED' || step.code === 403) {
    return '账号需要验证，请在 Antigravity 中完成验证后重发';
  }
  return 'Antigravity 运行失败，本轮未完成';
}

export function nativeErrorMessage(step: NativeErrorStep, turnId: string): Message {
  const detail = {
    ...(step.code !== undefined && { code: step.code }),
    ...(step.reason && { reason: step.reason }),
    ...(step.model && { model: step.model }),
    ...(step.resetAt && { resetAt: step.resetAt }),
  };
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
      ...(Object.keys(detail).length > 0 && { detail }),
    },
  };
}

const errorSets = new LRUCache<string, NativeErrorSet>({ max: 64 });

async function fileRevision(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return info.isFile() ? `${info.ino}:${info.size}:${info.mtimeNs}` : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function queryErrorSteps(dbPath: string): NativeErrorStep[] {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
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
 * Read user-facing native error steps for one conversation. The DB and its WAL
 * revisions key the cache, so unchanged conversations cost two `stat` calls.
 * An unreadable DB publishes a diagnostic and is not cached; transcript facts
 * stay authoritative for every other projection.
 */
export async function readNativeErrorSteps(
  profile: string,
  nativeId: string,
): Promise<NativeErrorSet> {
  if (!nativeIdPattern.test(nativeId)) return emptyErrorSet;
  const dbPath = join(profile, 'conversations', `${nativeId}.db`);
  const [dbRevision, walRevision] = await Promise.all([
    fileRevision(dbPath),
    fileRevision(`${dbPath}-wal`),
  ]);
  if (!dbRevision) {
    errorSets.delete(dbPath);
    return emptyErrorSet;
  }
  const revision = `${dbRevision}|${walRevision ?? '-'}`;
  const cached = errorSets.get(dbPath);
  if (cached?.revision === revision) return cached;
  let steps: NativeErrorStep[];
  try {
    steps = queryErrorSteps(dbPath);
  } catch (error) {
    diagnostics.publish({ stage: 'read', code: diagnosticCode(error) });
    return { revision: `unavailable:${revision}`, steps: [] };
  }
  const set: NativeErrorSet = { revision, steps };
  errorSets.set(dbPath, set);
  return set;
}

export function clearNativeErrorCache(): void {
  errorSets.clear();
}

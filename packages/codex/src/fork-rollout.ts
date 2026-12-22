import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { rolloutFile } from './activity.ts';
import type { Thread } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

/** Bounded ceiling for reading a source rollout into memory during cross-provider fork. */
export const MAX_FORK_ROLLOUT_BYTES = 64 * 1024 * 1024;
const SESSION_META_PEEK_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 2 * 1024 * 1024;

const STRIPPED_RESPONSE_ITEM_FIELDS = [
  'id',
  'encrypted_content',
  'encrypted_function_args',
  'internal_chat_message_metadata_passthrough',
] as const;

const DROPPED_RESPONSE_ITEM_TYPES = new Set(['reasoning', 'compaction', 'context_compaction']);

type ToolPairFamily = 'function' | 'custom' | 'tool_search';

const targetProviderConfigSchema = z.object({
  config: z.object({
    model_provider: z.string().nullish(),
  }),
});

export interface ForkRolloutContext {
  home: string;
  sourceThread: Thread;
  sourceProviderId: string;
  target: {
    rpc: CodexRpc;
    providerId: string;
    isProxy: boolean;
  };
  /** Optional byte ceiling override (defaults to `MAX_FORK_ROLLOUT_BYTES`). */
  maxBytes?: number;
}

export interface PreparedForkRollout {
  /** Temporary sanitized rollout path to pass to `thread/fork`, if cross-provider sanitization ran. */
  path?: string;
  /** Must be invoked in a `finally` block right after `thread/fork` finishes. */
  cleanup: () => Promise<void>;
}

export interface SanitizeRolloutOptions {
  threadId: string;
  targetModelProvider: string;
}

const noopCleanup = async (): Promise<void> => {};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toolCallFamily(type: unknown): ToolPairFamily | undefined {
  if (type === 'function_call' || type === 'local_shell_call') return 'function';
  if (type === 'custom_tool_call') return 'custom';
  if (type === 'tool_search_call') return 'tool_search';
  return undefined;
}

function toolOutputFamily(type: unknown): ToolPairFamily | undefined {
  if (type === 'function_call_output') return 'function';
  if (type === 'custom_tool_call_output') return 'custom';
  if (type === 'tool_search_output') return 'tool_search';
  return undefined;
}

function stripUpstreamResponseFields(payload: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...payload };
  for (const field of STRIPPED_RESPONSE_ITEM_FIELDS) {
    delete cleaned[field];
  }
  return cleaned;
}

/**
 * Sanitizes an ordered sequence of Codex `ResponseItem` payloads for cross-provider replay:
 * - Drops upstream-encrypted / non-portable items (`reasoning`, `compaction`, `context_compaction`).
 * - Matches tool calls and tool outputs 1:1 in order by family and `call_id`, dropping dangling
 *   unpaired calls (e.g. from stalled approval waits) and orphan outputs.
 * - Strips foreign item `id`, `encrypted_content`, `encrypted_function_args`, and
 *   `internal_chat_message_metadata_passthrough`.
 */
function sanitizeResponseItemSequence(items: ReadonlyArray<Record<string, unknown>>): {
  keptIndices: number[];
  sanitized: Record<string, unknown>[];
} {
  const pendingCalls: Record<ToolPairFamily, Map<string, number[]>> = {
    function: new Map(),
    custom: new Map(),
    tool_search: new Map(),
  };
  const pairedIndices = new Set<number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const callFamily = toolCallFamily(item.type);
    if (callFamily) {
      const callId = nonEmptyString(item.call_id);
      if (callId) {
        const queue = pendingCalls[callFamily].get(callId);
        if (queue) queue.push(i);
        else pendingCalls[callFamily].set(callId, [i]);
      }
      continue;
    }
    const outputFamily = toolOutputFamily(item.type);
    if (outputFamily) {
      const callId = nonEmptyString(item.call_id);
      if (!callId) continue;
      const queue = pendingCalls[outputFamily].get(callId);
      const callIndex = queue?.shift();
      if (callIndex !== undefined) {
        pairedIndices.add(callIndex);
        pairedIndices.add(i);
        if (queue && queue.length === 0) pendingCalls[outputFamily].delete(callId);
      }
    }
  }

  const keptIndices: number[] = [];
  const sanitized: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemType = nonEmptyString(item.type);
    if (itemType && DROPPED_RESPONSE_ITEM_TYPES.has(itemType)) continue;
    if (toolCallFamily(item.type) || toolOutputFamily(item.type)) {
      if (!pairedIndices.has(i)) continue;
    }
    keptIndices.push(i);
    sanitized.push(stripUpstreamResponseFields(item));
  }
  return { keptIndices, sanitized };
}

function sanitizeCompactedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...payload };
  delete next.compaction_response_id;
  if (!Array.isArray(next.replacement_history)) return next;

  const rawHistory = next.replacement_history;
  const parsedHistory: Record<string, unknown>[] = [];
  for (const entry of rawHistory) {
    if (!isPlainObject(entry)) {
      throw new PierError(
        'codex_protocol',
        'Codex rollout 的 compacted.replacement_history 包含无效记录，无法执行跨通道 Fork。',
        502,
      );
    }
    parsedHistory.push(entry);
  }

  const { keptIndices, sanitized } = sanitizeResponseItemSequence(parsedHistory);
  const rawMetadata = Array.isArray(next.replacement_history_metadata)
    ? next.replacement_history_metadata
    : undefined;

  if (sanitized.length === 0 && nonEmptyString(next.message)) {
    delete next.replacement_history;
    delete next.replacement_history_metadata;
    return next;
  }

  next.replacement_history = sanitized;
  if (rawMetadata && rawMetadata.length === parsedHistory.length) {
    next.replacement_history_metadata = keptIndices.map((idx) => rawMetadata[idx]);
  }
  return next;
}

function parseJsonlLine(rawLine: string, lineNumber: number): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine) as unknown;
  } catch {
    throw new PierError(
      'codex_protocol',
      `Codex rollout 第 ${lineNumber} 行不是有效 JSON，无法安全执行跨通道 Fork。`,
      502,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new PierError(
      'codex_protocol',
      `Codex rollout 第 ${lineNumber} 行不是有效 JSON 对象，无法安全执行跨通道 Fork。`,
      502,
    );
  }
  return parsed;
}

/**
 * Pure JSONL sanitizer for cross-provider Codex forks.
 * Strictly validates `session_meta` identity and every JSONL record, rewrites provider metadata
 * for the target provider, sanitizes all `response_item` and `compacted.replacement_history`
 * entries, and drops unpaired tool calls / orphan outputs.
 */
export function sanitizeCrossProviderRollout(
  rawJsonl: string,
  options: SanitizeRolloutOptions,
): string {
  const lines = rawJsonl.split(/\r?\n/);
  const records: Array<{ lineNumber: number; record: Record<string, unknown> }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    records.push({ lineNumber: i + 1, record: parseJsonlLine(trimmed, i + 1) });
  }
  if (records.length === 0) {
    throw new PierError('codex_protocol', 'Codex rollout 为空，无法执行跨通道 Fork。', 502);
  }

  const first = records[0].record;
  if (
    first.type !== 'session_meta' ||
    !isPlainObject(first.payload) ||
    first.payload.id !== options.threadId
  ) {
    throw new PierError('codex_identity', 'Codex rollout 首行会话标识与原会话不一致。', 502);
  }

  // Collect all top-level response_item payloads in order for cross-line tool call/output pairing.
  const responseItemRecordIndices: number[] = [];
  const responseItemPayloads: Record<string, unknown>[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i].record;
    if (rec.type !== 'response_item') continue;
    if (!isPlainObject(rec.payload)) {
      throw new PierError(
        'codex_protocol',
        `Codex rollout 第 ${records[i].lineNumber} 行 response_item 缺少有效 payload。`,
        502,
      );
    }
    responseItemRecordIndices.push(i);
    responseItemPayloads.push(rec.payload);
  }

  const { keptIndices, sanitized } = sanitizeResponseItemSequence(responseItemPayloads);
  const sanitizedByRecordIndex = new Map<number, Record<string, unknown>>();
  for (let k = 0; k < keptIndices.length; k++) {
    const recordIndex = responseItemRecordIndices[keptIndices[k]];
    sanitizedByRecordIndex.set(recordIndex, sanitized[k]);
  }

  const outputLines: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i].record;
    if (i === 0) {
      const metaPayload: Record<string, unknown> = {
        ...(rec.payload as Record<string, unknown>),
        model_provider: options.targetModelProvider,
      };
      delete metaPayload.creator_account_id;
      delete metaPayload.creator_user_id;
      outputLines.push(JSON.stringify({ ...rec, payload: metaPayload }));
      continue;
    }
    if (rec.type === 'response_item') {
      const cleanedPayload = sanitizedByRecordIndex.get(i);
      if (!cleanedPayload) continue;
      outputLines.push(JSON.stringify({ ...rec, payload: cleanedPayload }));
      continue;
    }
    if (rec.type === 'compacted' && isPlainObject(rec.payload)) {
      outputLines.push(JSON.stringify({ ...rec, payload: sanitizeCompactedPayload(rec.payload) }));
      continue;
    }
    outputLines.push(JSON.stringify(rec));
  }

  return outputLines.join('\n') + '\n';
}

function formatByteLimit(maxBytes: number): string {
  return maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${maxBytes} B`;
}

async function openValidatedRollout(
  canonicalPath: string,
): Promise<{ handle: FileHandle; size: number }> {
  const named = await lstat(canonicalPath);
  if (!named.isFile()) {
    throw new PierError('rollout_unavailable', 'Codex 原会话 rollout 不是普通文件。', 409);
  }
  const handle = await open(
    canonicalPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino) {
      throw new PierError('rollout_unavailable', 'Codex 原会话 rollout 文件状态异常。', 409);
    }
    if (process.platform === 'linux') {
      const fdPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (fdPath !== canonicalPath) {
        throw new PierError('codex_identity', 'Codex 原会话 rollout 路径校验失败。', 502);
      }
    }
    return { handle, size: st.size };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function peekSessionMetaProvider(
  handle: FileHandle,
  fileSize: number,
  threadId: string,
): Promise<string | undefined> {
  if (fileSize <= 0) return undefined;
  const peekLen = Math.min(SESSION_META_PEEK_BYTES, fileSize);
  const buf = Buffer.allocUnsafe(peekLen);
  let filled = 0;
  while (filled < peekLen) {
    const { bytesRead } = await handle.read(buf, filled, peekLen - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  const text = buf.subarray(0, filled).toString('utf8');
  const newlineIndex = text.indexOf('\n');
  if (newlineIndex < 0 && fileSize > filled) {
    throw new PierError('codex_protocol', 'Codex rollout 首行元数据超过读取上限。', 502);
  }
  const firstLine = (newlineIndex < 0 ? text : text.slice(0, newlineIndex)).trim();
  if (!firstLine) return undefined;
  const record = parseJsonlLine(firstLine, 1);
  if (
    record.type !== 'session_meta' ||
    !isPlainObject(record.payload) ||
    record.payload.id !== threadId
  ) {
    throw new PierError('codex_identity', 'Codex rollout 首行会话标识与原会话不一致。', 502);
  }
  return nonEmptyString(record.payload.model_provider);
}

async function readBoundedUtf8(handle: FileHandle, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  let offset = 0;
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
  while (true) {
    const remainingBudget = maxBytes + 1 - total;
    const toRead = Math.min(chunk.length, remainingBudget);
    const { bytesRead } = await handle.read(chunk, 0, toRead, offset);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new PierError(
        'rollout_too_large',
        `Codex 原会话 rollout 体积超过跨通道 Fork 上限（${formatByteLimit(maxBytes)}）。`,
        413,
      );
    }
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    offset += bytesRead;
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function resolveTargetCodexProvider(target: ForkRolloutContext['target']): Promise<string> {
  if (target.isProxy) return target.providerId;
  const response = await target.rpc.request('config/read', {});
  const parsed = targetProviderConfigSchema.safeParse(response);
  if (!parsed.success) {
    throw new PierError('codex_protocol', 'Invalid Codex config/read response.', 502);
  }
  return nonEmptyString(parsed.data.config.model_provider) ?? 'openai';
}

async function writeSanitizedTempFile(content: string): Promise<PreparedForkRollout> {
  const tempDir = await mkdtemp(join(tmpdir(), 'pier-codex-fork-'));
  let handle: FileHandle | undefined;
  try {
    await chmod(tempDir, 0o700);
    const tempFile = join(tempDir, `rollout-${randomUUID()}.jsonl`);
    handle = await open(
      tempFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content, 'utf8');
    await handle.close();
    handle = undefined;
    return {
      path: tempFile,
      cleanup: async () => {
        await rm(tempDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function isMissingOrAccessErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENXIO'].includes(code);
}

/**
 * Determines whether a Codex fork crosses model providers using two authoritative sources:
 * 1. Pier provider binding (`sourceProviderId !== target.providerId`).
 * 2. The source rollout's `session_meta.payload.model_provider` (or thread header `modelProvider`)
 *    compared against the target Codex runtime's active `model_provider`.
 *
 * Same-provider forks return `{ cleanup: noop }` with zero temporary files and zero full rollout
 * reads. Cross-provider forks read the validated source rollout strictly read-only, sanitize it
 * into a `0600` temporary file inside a `0700` isolated directory, and return a cleanup callback.
 */
export async function prepareForkRollout(ctx: ForkRolloutContext): Promise<PreparedForkRollout> {
  const maxBytes = ctx.maxBytes ?? MAX_FORK_ROLLOUT_BYTES;
  const sameProvider = ctx.sourceProviderId === ctx.target.providerId;
  const headerProvider = nonEmptyString(ctx.sourceThread.modelProvider);

  if (!ctx.sourceThread.path) {
    return { cleanup: noopCleanup };
  }

  let validatedPath: string | undefined;
  try {
    validatedPath = await rolloutFile(ctx.home, ctx.sourceThread);
  } catch (error) {
    if (!isMissingOrAccessErrno(error)) throw error;
    validatedPath = undefined;
  }

  if (!validatedPath) {
    if (!sameProvider) {
      throw new PierError(
        'rollout_unavailable',
        '跨通道 Fork 需要清洗原会话历史，但原 rollout 文件不存在或不在受控会话目录内。',
        409,
      );
    }
    if (headerProvider) {
      const targetCodexProvider = await resolveTargetCodexProvider(ctx.target);
      if (headerProvider !== targetCodexProvider) {
        throw new PierError(
          'rollout_unavailable',
          '原会话模型通道与目标不一致，且无法访问原 rollout 文件完成跨通道清洗。',
          409,
        );
      }
    }
    return { cleanup: noopCleanup };
  }

  let opened: { handle: FileHandle; size: number };
  try {
    opened = await openValidatedRollout(validatedPath);
  } catch (error) {
    if (error instanceof PierError) throw error;
    if (isMissingOrAccessErrno(error)) {
      throw new PierError('rollout_unavailable', '跨通道 Fork 无法读取原会话 rollout 文件。', 409);
    }
    throw error;
  }

  try {
    const rolloutProvider =
      (await peekSessionMetaProvider(opened.handle, opened.size, ctx.sourceThread.id)) ??
      headerProvider;

    let targetCodexProvider: string | undefined;
    let needsSanitize = !sameProvider;
    if (!needsSanitize && rolloutProvider) {
      targetCodexProvider = await resolveTargetCodexProvider(ctx.target);
      if (rolloutProvider !== targetCodexProvider) {
        needsSanitize = true;
      }
    }

    if (!needsSanitize) {
      return { cleanup: noopCleanup };
    }

    if (opened.size > maxBytes) {
      throw new PierError(
        'rollout_too_large',
        `Codex 原会话 rollout 体积超过跨通道 Fork 上限（${formatByteLimit(maxBytes)}）。`,
        413,
      );
    }

    targetCodexProvider ??= await resolveTargetCodexProvider(ctx.target);
    const rawJsonl = await readBoundedUtf8(opened.handle, maxBytes);
    const sanitized = sanitizeCrossProviderRollout(rawJsonl, {
      threadId: ctx.sourceThread.id,
      targetModelProvider: targetCodexProvider,
    });
    return await writeSanitizedTempFile(sanitized);
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

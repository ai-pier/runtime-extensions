import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { rolloutFile } from './activity.ts';
import {
  isPlainObject,
  nonEmptyString,
  parseRolloutJsonlLine,
  sanitizeCrossProviderRollout,
  type SanitizeRolloutOptions,
} from './fork-rollout-sanitize.ts';
import type { Thread } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

export { sanitizeCrossProviderRollout, type SanitizeRolloutOptions };

/** Bounded ceiling for reading a source rollout into memory during cross-provider fork. */
export const MAX_FORK_ROLLOUT_BYTES = 64 * 1024 * 1024;
export const FORK_ROLLOUT_DIAGNOSTICS_CHANNEL = 'ai-pier.codex.fork-rollout';

const SESSION_META_PEEK_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 2 * 1024 * 1024;
const diagnostics = channel(FORK_ROLLOUT_DIAGNOSTICS_CHANNEL);

const targetProviderConfigSchema = z.object({
  config: z.object({
    model_provider: z.string().nullish(),
  }),
});

const threadTurnsProbeSchema = z.object({
  thread: z.object({
    id: z.string(),
    turns: z.array(z.unknown()),
  }),
});

export interface ForkRolloutFsOps {
  mkdtemp?: typeof mkdtemp;
  chmod?: typeof chmod;
  open?: typeof open;
  rm?: typeof rm;
}

export interface ForkRolloutContext {
  home: string;
  sourceThread: Thread & { turns?: ReadonlyArray<unknown> };
  sourceRpc?: CodexRpc;
  sourceProviderId: string;
  /** Whether the host explicitly recorded a provider binding for the source thread. */
  sourceHasExplicitProviderBinding?: boolean;
  target: {
    rpc: CodexRpc;
    providerId: string;
    isProxy: boolean;
  };
  /** Optional byte ceiling override (defaults to `MAX_FORK_ROLLOUT_BYTES`). */
  maxBytes?: number;
  /** Optional filesystem hooks for deterministic failure testing. */
  fsOps?: ForkRolloutFsOps;
}

export interface PreparedForkRollout {
  /** Temporary sanitized rollout path to pass to `thread/fork`, if cross-provider sanitization ran. */
  path?: string;
  /** Must be invoked in a `finally` block after `thread/fork` and persistence finish. */
  cleanup: () => Promise<void>;
}

const noopCleanup = async (): Promise<void> => {};

function errorCode(error: unknown): string {
  if (error instanceof PierError) return error.code;
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof errno === 'string' && errno) return errno;
  return error instanceof Error ? error.name : 'unknown';
}

function reportCleanupFailure(stage: string, error: unknown, threadId?: string): void {
  diagnostics.publish({
    stage,
    outcome: 'cleanup_failed',
    ...(threadId && { threadId }),
    code: errorCode(error),
  });
}

function combineErrors(primary: unknown, secondary: readonly unknown[], message: string): unknown {
  return secondary.length ? new AggregateError([primary, ...secondary], message) : primary;
}

function formatByteLimit(maxBytes: number): string {
  return maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${maxBytes} B`;
}

function isMissingOrAccessErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENXIO'].includes(code);
}

async function openValidatedRollout(
  canonicalPath: string,
  openFn: typeof open,
  threadId: string,
): Promise<{ handle: FileHandle; size: number }> {
  const named = await lstat(canonicalPath);
  if (!named.isFile()) {
    throw new PierError(
      'codex_fork_rollout_unavailable',
      'Codex 原会话 rollout 不是普通文件。',
      409,
    );
  }
  const handle = await openFn(
    canonicalPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino) {
      throw new PierError(
        'codex_fork_rollout_unavailable',
        'Codex 原会话 rollout 文件状态异常。',
        409,
      );
    }
    if (process.platform === 'linux') {
      const fdPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (fdPath !== canonicalPath) {
        throw new PierError('codex_identity', 'Codex 原会话 rollout 路径校验失败。', 502);
      }
    }
    return { handle, size: st.size };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await handle.close();
    } catch (closeError) {
      reportCleanupFailure('close-source', closeError, threadId);
      cleanupErrors.push(closeError);
    }
    throw combineErrors(
      error,
      cleanupErrors,
      'Failed to validate Codex rollout and close source handle.',
    );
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
  const record = parseRolloutJsonlLine(firstLine, 1);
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

async function confirmEmptyTurnsWhenPathMissing(ctx: ForkRolloutContext): Promise<boolean> {
  if (Array.isArray(ctx.sourceThread.turns)) {
    return ctx.sourceThread.turns.length === 0;
  }
  if (!ctx.sourceRpc) return false;
  const raw = await ctx.sourceRpc.request('thread/read', {
    threadId: ctx.sourceThread.id,
    includeTurns: true,
  });
  const parsed = threadTurnsProbeSchema.safeParse(raw);
  if (!parsed.success || parsed.data.thread.id !== ctx.sourceThread.id) {
    return false;
  }
  return parsed.data.thread.turns.length === 0;
}

async function writeSanitizedTempFile(
  content: string,
  threadId: string,
  fsOps?: ForkRolloutFsOps,
): Promise<PreparedForkRollout> {
  const mkdtempFn = fsOps?.mkdtemp ?? mkdtemp;
  const chmodFn = fsOps?.chmod ?? chmod;
  const openFn = fsOps?.open ?? open;
  const rmFn = fsOps?.rm ?? rm;

  const tempDir = await mkdtempFn(join(tmpdir(), 'pier-codex-fork-'));
  let handle: FileHandle | undefined;
  try {
    await chmodFn(tempDir, 0o700);
    const tempFile = join(tempDir, `rollout-${randomUUID()}.jsonl`);
    handle = await openFn(
      tempFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content, 'utf8');
    const toClose = handle;
    handle = undefined;
    await toClose.close();
    return {
      path: tempFile,
      cleanup: async () => {
        await rmFn(tempDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        reportCleanupFailure('close-temp', closeError, threadId);
        cleanupErrors.push(closeError);
      }
    }
    try {
      await rmFn(tempDir, { recursive: true, force: true });
    } catch (rmError) {
      reportCleanupFailure('remove-temp', rmError, threadId);
      cleanupErrors.push(rmError);
    }
    throw combineErrors(
      error,
      cleanupErrors,
      'Failed to write sanitized Codex fork rollout and clean up temporary files.',
    );
  }
}

/**
 * Runs a fork + persistence action and guarantees temporary rollout cleanup in `finally`.
 * - If `action` succeeds and `cleanup` fails: reports a structured diagnostic without discarding
 *   the persisted fork state or turning a committed fork into a false failure.
 * - If `action` fails and `cleanup` also fails: reports a diagnostic and throws `AggregateError`
 *   so both errors remain observable.
 */
export async function runWithForkRolloutCleanup<T>(
  prepared: PreparedForkRollout,
  threadId: string,
  action: () => Promise<T>,
): Promise<T> {
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    return await action();
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
    throw error;
  } finally {
    try {
      await prepared.cleanup();
    } catch (cleanupError) {
      reportCleanupFailure('cleanup-temp', cleanupError, threadId);
      if (hasPrimaryError) {
        throw new AggregateError(
          [primaryError, cleanupError],
          'Codex fork failed and temporary rollout cleanup also failed.',
        );
      }
    }
  }
}

/**
 * Determines whether a Codex fork crosses model providers using Pier provider bindings and
 * the source rollout's `session_meta.payload.model_provider`. Fails closed whenever cross-provider
 * sanitization is required or provider provenance cannot be safely established.
 */
export async function prepareForkRollout(ctx: ForkRolloutContext): Promise<PreparedForkRollout> {
  const maxBytes = ctx.maxBytes ?? MAX_FORK_ROLLOUT_BYTES;
  const openFn = ctx.fsOps?.open ?? open;
  const sameProvider = ctx.sourceProviderId === ctx.target.providerId;
  const explicitBinding = ctx.sourceHasExplicitProviderBinding ?? false;
  const headerProvider = nonEmptyString(ctx.sourceThread.modelProvider);

  if (!ctx.sourceThread.path) {
    if (!sameProvider) {
      const emptyHistory = await confirmEmptyTurnsWhenPathMissing(ctx);
      if (!emptyHistory) {
        throw new PierError(
          'codex_fork_rollout_unavailable',
          '跨通道 Fork 需要清洗历史 rollout，但原会话缺少可访问的 rollout 路径。',
          409,
        );
      }
    }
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
    if (!sameProvider || !explicitBinding) {
      throw new PierError(
        'codex_fork_rollout_unavailable',
        '跨通道 Fork 需要核验并清洗原会话历史，但原 rollout 文件不存在或不在受控会话目录内。',
        409,
      );
    }
    if (headerProvider) {
      const targetCodexProvider = await resolveTargetCodexProvider(ctx.target);
      if (headerProvider !== targetCodexProvider) {
        throw new PierError(
          'codex_fork_rollout_unavailable',
          '原会话模型通道与目标不一致，且无法访问原 rollout 文件完成跨通道清洗。',
          409,
        );
      }
    }
    return { cleanup: noopCleanup };
  }

  let opened: { handle: FileHandle; size: number };
  try {
    opened = await openValidatedRollout(validatedPath, openFn, ctx.sourceThread.id);
  } catch (error) {
    if (error instanceof PierError || error instanceof AggregateError) throw error;
    if (isMissingOrAccessErrno(error)) {
      throw new PierError(
        'codex_fork_rollout_unavailable',
        '跨通道 Fork 无法读取原会话 rollout 文件。',
        409,
      );
    }
    throw error;
  }

  let sanitized: string | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    const metaProvider = await peekSessionMetaProvider(
      opened.handle,
      opened.size,
      ctx.sourceThread.id,
    );

    let targetCodexProvider: string | undefined;
    let needsSanitize = !sameProvider;
    if (!needsSanitize) {
      if (!explicitBinding && !metaProvider) {
        throw new PierError(
          'codex_fork_rollout_unavailable',
          '原会话缺少显式通道绑定且 rollout 首行未声明有效 model_provider，无法确认是否同通道。',
          409,
        );
      }
      if (metaProvider && headerProvider && metaProvider !== headerProvider) {
        needsSanitize = true;
      } else {
        const declaredProvider = metaProvider ?? headerProvider;
        if (declaredProvider) {
          targetCodexProvider = await resolveTargetCodexProvider(ctx.target);
          if (declaredProvider !== targetCodexProvider) needsSanitize = true;
        }
      }
    }

    if (needsSanitize) {
      if (opened.size > maxBytes) {
        throw new PierError(
          'rollout_too_large',
          `Codex 原会话 rollout 体积超过跨通道 Fork 上限（${formatByteLimit(maxBytes)}）。`,
          413,
        );
      }
      targetCodexProvider ??= await resolveTargetCodexProvider(ctx.target);
      const rawJsonl = await readBoundedUtf8(opened.handle, maxBytes);
      sanitized = sanitizeCrossProviderRollout(rawJsonl, {
        threadId: ctx.sourceThread.id,
        targetModelProvider: targetCodexProvider,
        ...(ctx.sourceThread.historyMode && {
          sourceHistoryMode: ctx.sourceThread.historyMode,
        }),
      });
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
    throw error;
  } finally {
    try {
      await opened.handle.close();
    } catch (closeError) {
      reportCleanupFailure('close-source', closeError, ctx.sourceThread.id);
      if (hasPrimaryError) {
        throw new AggregateError(
          [primaryError, closeError],
          'Failed to prepare Codex fork rollout and close source rollout handle.',
        );
      }
      throw closeError;
    }
  }

  return sanitized
    ? await writeSanitizedTempFile(sanitized, ctx.sourceThread.id, ctx.fsOps)
    : { cleanup: noopCleanup };
}

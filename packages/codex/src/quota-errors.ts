import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { LocalQuotaReadResult } from '@ai-pier/core';
import { isRateLimitedQuotaError, isTimeoutRpcError } from './transport.ts';

const SAFE_CAUSE_CODE = /^[A-Za-z0-9._:-]{1,64}$/;
const NODE_ERRNO_CODE = /^(?:E[A-Z0-9_]+|ERR_[A-Z0-9_]+)$/;

export type QuotaDiagnosticStage = 'open' | 'config' | 'account' | 'rateLimits' | 'scope' | 'event';

export function safeCauseCode(candidate: string | undefined): string {
  return candidate && SAFE_CAUSE_CODE.test(candidate) ? candidate : 'unknown';
}

export function publishQuotaDiagnostic(
  code: string,
  stage: QuotaDiagnosticStage,
  causeCode: string,
): void {
  channel('ai-pier.codex.quota').publish({
    operationId: randomUUID(),
    code,
    stage,
    causeCode: safeCauseCode(causeCode),
  });
}

function extractRpcCode(error: unknown): number | undefined {
  if (error instanceof PierError && error.details && typeof error.details === 'object') {
    const rpcCode = (error.details as { rpcCode?: unknown }).rpcCode;
    if (typeof rpcCode === 'number' && Number.isInteger(rpcCode)) return rpcCode;
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) return code;
  }
  return undefined;
}

function errorDetail(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return undefined;
}

export function classifyCauseCode(error: unknown): string {
  const rpcCode = extractRpcCode(error);
  if (error instanceof PierError) {
    if (error.code === 'codex_rpc' && rpcCode !== undefined) return `rpc-${rpcCode}`;
    return safeCauseCode(error.code);
  }
  if (rpcCode !== undefined) return `rpc-${rpcCode}`;
  if (error instanceof Error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === 'string' && NODE_ERRNO_CODE.test(errno)) return errno;
    return safeCauseCode(error.name);
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return safeCauseCode(code);
  }
  return 'unknown';
}

export function isDisconnectedError(error: unknown): boolean {
  return error instanceof PierError && error.code === 'codex_disconnected';
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof PierError && error.code === 'codex_timeout') return true;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return true;
  const meta = z
    .object({
      name: z.string().optional(),
      status: z.number().optional(),
      code: z.union([z.number(), z.string()]).optional(),
    })
    .safeParse(error);
  if (meta.success) {
    const { name, status, code } = meta.data;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    if (status === 408 || status === 504 || code === 408 || code === 504) return true;
    if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || code === 'codex_timeout') return true;
  }
  const detail = errorDetail(error);
  return (
    detail !== undefined &&
    isTimeoutRpcError(extractRpcCode(error) ?? (meta.success ? meta.data.code : undefined), detail)
  );
}

export function classifyQuotaFailure(
  error: unknown,
  stage: QuotaDiagnosticStage,
  signalAborted: boolean,
): LocalQuotaReadResult {
  if (signalAborted) {
    publishQuotaDiagnostic('timeout', stage, 'TimeoutError');
    return { kind: 'failed', code: 'timeout' };
  }
  if (error instanceof PierError && error.code === 'quota_unsupported')
    return { kind: 'unavailable', reason: 'unsupported' };
  if (error instanceof z.ZodError) {
    publishQuotaDiagnostic('protocol-error', stage, 'ZodError');
    return { kind: 'failed', code: 'protocol-error' };
  }
  const status = z
    .object({
      status: z.number().optional(),
      code: z.union([z.number(), z.string()]).optional(),
      retryAt: z.iso.datetime().optional(),
    })
    .safeParse(error);
  const detail = errorDetail(error);
  const rpcCode = extractRpcCode(error) ?? (status.success ? status.data.code : undefined);
  if (
    (status.success &&
      (status.data.status === 429 ||
        status.data.code === 429 ||
        status.data.code === 'quota_rate_limited')) ||
    (detail !== undefined && isRateLimitedQuotaError(rpcCode, detail))
  ) {
    publishQuotaDiagnostic('rate-limited', stage, classifyCauseCode(error));
    const retryAt = status.success ? status.data.retryAt : undefined;
    return { kind: 'failed', code: 'rate-limited', ...(retryAt ? { retryAt } : {}) };
  }
  if (isTimeoutError(error)) {
    publishQuotaDiagnostic('timeout', stage, classifyCauseCode(error));
    return { kind: 'failed', code: 'timeout' };
  }
  publishQuotaDiagnostic('upstream-error', stage, classifyCauseCode(error));
  return { kind: 'failed', code: 'upstream-error' };
}

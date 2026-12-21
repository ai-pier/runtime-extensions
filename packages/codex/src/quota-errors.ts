import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { LocalQuotaReadResult } from '@ai-pier/core';
import { isRateLimitedQuotaError, isTimeoutRpcError } from './transport.ts';

export const QUOTA_CAUSE_CODES = [
  'codex_disconnected',
  'codex_timeout',
  'codex_rpc',
  'codex_protocol',
  'codex_unavailable',
  'codex_home_mismatch',
  'quota_rate_limited',
  'quota_unsupported',
  'timeout',
  'zod_error',
  'rpc_error',
  'close_error',
  'missing_account_id',
  'missing_scope_resolver',
  'account_changed',
  'window_limit_exceeded',
  'unknown',
] as const;

export type QuotaCauseCode = (typeof QUOTA_CAUSE_CODES)[number];

const ALLOWED_CAUSE_CODES: ReadonlySet<string> = new Set(QUOTA_CAUSE_CODES);

export type QuotaDiagnosticStage =
  | 'open'
  | 'config'
  | 'account'
  | 'rateLimits'
  | 'scope'
  | 'event'
  | 'close';

export function safeCauseCode(candidate: string | undefined): QuotaCauseCode {
  return candidate !== undefined && ALLOWED_CAUSE_CODES.has(candidate)
    ? (candidate as QuotaCauseCode)
    : 'unknown';
}

export function publishQuotaDiagnostic(
  code: string,
  stage: QuotaDiagnosticStage,
  causeCode: QuotaCauseCode,
): void {
  channel('ai-pier.codex.quota').publish({
    operationId: randomUUID(),
    code,
    stage,
    causeCode: safeCauseCode(causeCode),
  });
}

const statusSchema = z.number().int();
const codeSchema = z.union([z.number(), z.string()]);
const nameSchema = z.string();
const retryAtSchema = z.iso.datetime({ offset: true });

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

function extractErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
  const parsed = statusSchema.safeParse((error as { status?: unknown }).status);
  return parsed.success ? parsed.data : undefined;
}

function extractErrorCode(error: unknown): number | string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const parsed = codeSchema.safeParse((error as { code?: unknown }).code);
  return parsed.success ? parsed.data : undefined;
}

function extractErrorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  if (!error || typeof error !== 'object' || !('name' in error)) return undefined;
  const parsed = nameSchema.safeParse((error as { name?: unknown }).name);
  return parsed.success ? parsed.data : undefined;
}

function extractRetryAt(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('retryAt' in error)) return undefined;
  const parsed = retryAtSchema.safeParse((error as { retryAt?: unknown }).retryAt);
  return parsed.success ? parsed.data : undefined;
}

function errorDetail(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return undefined;
}

export function classifyCauseCode(error: unknown): QuotaCauseCode {
  if (error instanceof z.ZodError) return 'zod_error';
  if (error instanceof PierError) {
    return safeCauseCode(error.code);
  }
  const rpcCode = extractRpcCode(error);
  const status = extractErrorStatus(error);
  const code = extractErrorCode(error);
  const name = extractErrorName(error);
  if (
    status === 408 ||
    status === 504 ||
    code === 408 ||
    code === 504 ||
    code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    code === 'codex_timeout' ||
    name === 'TimeoutError' ||
    name === 'AbortError'
  ) {
    return 'timeout';
  }
  if (status === 429 || code === 429 || rpcCode === 429 || code === 'quota_rate_limited') {
    return 'quota_rate_limited';
  }
  if (typeof code === 'string' && ALLOWED_CAUSE_CODES.has(code)) {
    return code as QuotaCauseCode;
  }
  if (rpcCode !== undefined) {
    return 'rpc_error';
  }
  return 'unknown';
}

export function isDisconnectedError(error: unknown): boolean {
  return error instanceof PierError && error.code === 'codex_disconnected';
}

function isStructuredTimeoutError(error: unknown): boolean {
  if (error instanceof PierError && error.code === 'codex_timeout') return true;
  const name = extractErrorName(error);
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const status = extractErrorStatus(error);
  const code = extractErrorCode(error);
  if (status === 408 || status === 504 || code === 408 || code === 504) return true;
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || code === 'codex_timeout') return true;
  return false;
}

export function classifyQuotaFailure(
  error: unknown,
  stage: QuotaDiagnosticStage,
  timedOut: boolean,
): LocalQuotaReadResult {
  if (timedOut) {
    publishQuotaDiagnostic('timeout', stage, 'timeout');
    return { kind: 'failed', code: 'timeout' };
  }
  if (error instanceof PierError && error.code === 'quota_unsupported')
    return { kind: 'unavailable', reason: 'unsupported' };
  if (error instanceof PierError && error.code === 'codex_protocol') {
    publishQuotaDiagnostic('protocol-error', stage, 'codex_protocol');
    return { kind: 'failed', code: 'protocol-error' };
  }
  if (error instanceof z.ZodError) {
    publishQuotaDiagnostic('protocol-error', stage, 'zod_error');
    return { kind: 'failed', code: 'protocol-error' };
  }
  const status = extractErrorStatus(error);
  const code = extractErrorCode(error);
  const detail = errorDetail(error);
  const rpcCode = extractRpcCode(error) ?? code;
  if (status === 429 || code === 429 || rpcCode === 429 || code === 'quota_rate_limited') {
    publishQuotaDiagnostic('rate-limited', stage, classifyCauseCode(error));
    const retryAt = extractRetryAt(error);
    return { kind: 'failed', code: 'rate-limited', ...(retryAt ? { retryAt } : {}) };
  }
  if (
    isStructuredTimeoutError(error) ||
    (detail !== undefined && isTimeoutRpcError(rpcCode, detail))
  ) {
    publishQuotaDiagnostic('timeout', stage, classifyCauseCode(error));
    return { kind: 'failed', code: 'timeout' };
  }
  if (detail !== undefined && isRateLimitedQuotaError(rpcCode, detail)) {
    publishQuotaDiagnostic('rate-limited', stage, classifyCauseCode(error));
    const retryAt = extractRetryAt(error);
    return { kind: 'failed', code: 'rate-limited', ...(retryAt ? { retryAt } : {}) };
  }
  publishQuotaDiagnostic('upstream-error', stage, classifyCauseCode(error));
  return { kind: 'failed', code: 'upstream-error' };
}

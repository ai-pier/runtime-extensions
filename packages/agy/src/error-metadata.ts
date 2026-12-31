import { z } from 'zod';
import {
  PierError,
  extractTurnFailureLinks,
  sanitizeActionUrl,
  sanitizeFailureDetail,
  type Message,
  type TurnFailureLink,
} from '@ai-pier/core';

export interface AgyRpcErrorLike {
  code?: number;
  message?: string;
  data?: unknown;
}

const maxValidationMessageChars = 240;

const errorInfoSchema = z.object({
  '@type': z.string(),
  reason: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const helpDetailSchema = z.object({
  '@type': z.string(),
  links: z
    .array(
      z.object({
        description: z.string().optional(),
        url: z.string().optional(),
      }),
    )
    .optional(),
});

const localizedMessageSchema = z.object({
  '@type': z.string(),
  message: z.string().optional(),
});

export interface ExtractedAgyErrorMetadata {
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

export interface AgyRpcFailureDetail extends ExtractedAgyErrorMetadata {
  message: string;
  at: string;
}

export class AgyRpcFailureError extends PierError {
  readonly failure: AgyRpcFailureDetail;

  constructor(code: string, message: string, status: number, failure: AgyRpcFailureDetail) {
    super(code, message, status);
    this.name = 'AgyRpcFailureError';
    this.failure = failure;
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    parsed = undefined;
  }
  return asObject(parsed);
}

function cleanShortText(raw: unknown, maxChars = maxValidationMessageChars): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeFailureDetail(raw, maxChars).trim();
  return cleaned || undefined;
}

function firstSanitizedUrl(values: ReadonlyArray<unknown>): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const safe = sanitizeActionUrl(value);
    if (safe) return safe;
  }
  return undefined;
}

/**
 * Extract structured user-safe error metadata and actionable `http(s)` links from
 * Google RPC detail payloads (`google.rpc.ErrorInfo`, `google.rpc.Help`,
 * `google.rpc.LocalizedMessage`) and optional user-facing message text.
 */
export function extractAgyRpcDetailsMetadata(
  rpcDetails: ReadonlyArray<string | Record<string, unknown>>,
  userMessage?: string,
): ExtractedAgyErrorMetadata {
  let reason: string | undefined;
  let model: string | undefined;
  let resetAt: string | undefined;
  let validationMessage: string | undefined;
  let validationUrl: string | undefined;
  let appealUrl: string | undefined;
  let learnMoreUrl: string | undefined;
  const linkSources: unknown[] = [];

  for (const entry of rpcDetails) {
    const obj = typeof entry === 'string' ? parseJsonObject(entry) : asObject(entry);
    if (!obj) continue;

    const info = errorInfoSchema.safeParse(obj);
    if (info.success && info.data['@type'].endsWith('google.rpc.ErrorInfo')) {
      if (!reason && info.data.reason?.trim()) reason = info.data.reason.trim();
      const metadata = info.data.metadata;
      if (metadata) {
        if (!model && metadata.model?.trim()) model = metadata.model.trim();
        if (!resetAt && metadata.quotaResetTimeStamp) {
          const resetMs = Date.parse(metadata.quotaResetTimeStamp);
          if (Number.isFinite(resetMs)) resetAt = new Date(resetMs).toISOString();
        }
        if (!validationMessage) {
          validationMessage = cleanShortText(metadata.validation_error_message);
        }
        validationUrl ??= firstSanitizedUrl([
          metadata.validation_url,
          metadata.validationUrl,
          metadata.verification_url,
          metadata.verificationUrl,
        ]);
        appealUrl ??= firstSanitizedUrl([metadata.appeal_url, metadata.appealUrl]);
        learnMoreUrl ??= firstSanitizedUrl([
          metadata.validation_learn_more_url,
          metadata.validationLearnMoreUrl,
          metadata.learn_more_url,
          metadata.learnMoreUrl,
        ]);
        linkSources.push(metadata);
      }
      continue;
    }

    const help = helpDetailSchema.safeParse(obj);
    if (help.success && help.data['@type'].endsWith('google.rpc.Help') && help.data.links?.length) {
      linkSources.push({ links: help.data.links });
      continue;
    }

    const localized = localizedMessageSchema.safeParse(obj);
    if (
      localized.success &&
      localized.data['@type'].endsWith('google.rpc.LocalizedMessage') &&
      localized.data.message
    ) {
      if (!validationMessage) validationMessage = cleanShortText(localized.data.message);
      linkSources.push(localized.data.message);
    }
  }

  const links = extractTurnFailureLinks({
    detail: linkSources.length > 0 ? linkSources : undefined,
    text: [userMessage, validationMessage].filter(Boolean).join('\n') || undefined,
  });

  return {
    ...(reason && { reason }),
    ...(model && { model }),
    ...(resetAt && { resetAt }),
    ...(validationMessage && { validationMessage }),
    ...(validationUrl && { validationUrl }),
    ...(appealUrl && { appealUrl }),
    ...(learnMoreUrl && { learnMoreUrl }),
    ...(links.length > 0 && { links }),
  };
}

export function buildAgyErrorDetail(
  meta: ExtractedAgyErrorMetadata,
): Record<string, unknown> | undefined {
  const detail: Record<string, unknown> = {
    ...(meta.code !== undefined && { code: meta.code }),
    ...(meta.reason && { reason: meta.reason }),
    ...(meta.model && { model: meta.model }),
    ...(meta.resetAt && { resetAt: meta.resetAt }),
    ...(meta.validationMessage && { validation_error_message: meta.validationMessage }),
    ...(meta.validationUrl && { validation_url: meta.validationUrl }),
    ...(meta.appealUrl && { appeal_url: meta.appealUrl }),
    ...(meta.learnMoreUrl && { learn_more_url: meta.learnMoreUrl }),
  };
  return Object.keys(detail).length > 0 ? detail : undefined;
}

export function agyErrorTitle(input: {
  reason?: string;
  code?: number;
  model?: string;
  message?: string;
}): string {
  const model = input.model ? `（${input.model}）` : '';
  if (
    input.reason === 'QUOTA_EXHAUSTED' ||
    (input.code === 429 && /quota/i.test(input.message ?? ''))
  ) {
    return `模型额度已用尽${model}，可切换其他模型或通道后重发`;
  }
  if (input.code === 429 || input.reason === 'RATE_LIMIT_EXCEEDED') {
    return `模型请求被限流${model}，请稍后重发或切换模型`;
  }
  if (input.reason === 'VALIDATION_REQUIRED' || input.code === 403) {
    return '账号需要验证，请在 Antigravity 中完成验证后重发';
  }
  return 'Antigravity 运行失败，本轮未完成';
}

function collectRpcDetailEntries(
  value: unknown,
  out: Array<string | Record<string, unknown>>,
  depth = 0,
): void {
  if (value == null || depth > 4) return;
  if (typeof value === 'string') {
    const obj = parseJsonObject(value);
    if (obj) collectRpcDetailEntries(obj, out, depth + 1);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 16)) collectRpcDetailEntries(item, out, depth + 1);
    return;
  }
  const obj = asObject(value);
  if (!obj) return;
  if (typeof obj['@type'] === 'string') {
    out.push(obj);
  }
  for (const key of ['details', 'rpcDetails', 'error', 'data']) {
    if (key in obj) collectRpcDetailEntries(obj[key], out, depth + 1);
  }
}

function extractHttpStatus(
  error: AgyRpcErrorLike,
  dataObj: Record<string, unknown> | undefined,
): number | undefined {
  const candidates: unknown[] = [
    dataObj?.httpStatus,
    dataObj?.http_status,
    dataObj?.statusCode,
    dataObj?.status_code,
    dataObj?.status,
    dataObj?.code,
    asObject(dataObj?.error)?.code,
    asObject(dataObj?.error)?.status,
    error.code,
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  const match = /\b(401|403|429)\b/.exec(error.message ?? '');
  return match ? Number(match[1]) : undefined;
}

function extractExplicitReason(
  error: AgyRpcErrorLike,
  dataObj: Record<string, unknown> | undefined,
): string | undefined {
  for (const candidate of [
    dataObj?.reason,
    asObject(dataObj?.error)?.reason,
    asObject(dataObj?.metadata)?.reason,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const msg = error.message ?? '';
  if (/\bVALIDATION_REQUIRED\b/i.test(msg)) return 'VALIDATION_REQUIRED';
  if (/\bQUOTA_EXHAUSTED\b/i.test(msg)) return 'QUOTA_EXHAUSTED';
  if (/\bRATE_LIMIT_EXCEEDED\b/i.test(msg)) return 'RATE_LIMIT_EXCEEDED';
  return undefined;
}

/**
 * Parse an Agy CLI ACP JSON-RPC error into a structured user-safe failure object
 * when it carries Google RPC error metadata, actionable `http(s)` links, or a
 * recognized Agy failure reason (`VALIDATION_REQUIRED`, `QUOTA_EXHAUSTED`, etc.).
 */
export function parseAgyAcpRpcFailure(error: AgyRpcErrorLike): AgyRpcFailureDetail | undefined {
  const rawMessage = typeof error.message === 'string' ? error.message.trim() : '';
  const dataObj = asObject(error.data);
  const rpcEntries: Array<string | Record<string, unknown>> = [];
  collectRpcDetailEntries(error.data, rpcEntries);
  if (rawMessage) collectRpcDetailEntries(rawMessage, rpcEntries);

  const extracted = extractAgyRpcDetailsMetadata(rpcEntries, rawMessage || undefined);
  const dataLinks = extractTurnFailureLinks({
    links: dataObj?.links,
    detail: error.data,
    text: rawMessage || undefined,
  });
  const links = extractTurnFailureLinks({
    links: [...(extracted.links ?? []), ...dataLinks],
  });

  const code = extractHttpStatus(error, dataObj);
  const reason = extracted.reason ?? extractExplicitReason(error, dataObj);
  const validationUrl =
    extracted.validationUrl ??
    firstSanitizedUrl([
      dataObj?.validation_url,
      dataObj?.validationUrl,
      asObject(dataObj?.metadata)?.validation_url,
    ]);
  const appealUrl =
    extracted.appealUrl ??
    firstSanitizedUrl([
      dataObj?.appeal_url,
      dataObj?.appealUrl,
      asObject(dataObj?.metadata)?.appeal_url,
    ]);
  const learnMoreUrl =
    extracted.learnMoreUrl ??
    firstSanitizedUrl([
      dataObj?.validation_learn_more_url,
      dataObj?.learn_more_url,
      dataObj?.learnMoreUrl,
      asObject(dataObj?.metadata)?.validation_learn_more_url,
      asObject(dataObj?.metadata)?.learn_more_url,
    ]);

  const recognized =
    reason === 'VALIDATION_REQUIRED' ||
    reason === 'QUOTA_EXHAUSTED' ||
    reason === 'RATE_LIMIT_EXCEEDED' ||
    code === 403 ||
    code === 429 ||
    links.length > 0;
  if (!recognized) return undefined;

  const firstLine = cleanShortText(
    rawMessage.split(/\r?\n/)[0] ||
      extracted.validationMessage ||
      (reason === 'VALIDATION_REQUIRED' ? 'Verification Required' : 'Antigravity RPC failure'),
    300,
  );

  return {
    message: firstLine ?? 'Antigravity RPC failure',
    at: new Date().toISOString(),
    ...(code !== undefined && { code }),
    ...(reason && { reason }),
    ...(extracted.model && { model: extracted.model }),
    ...(extracted.resetAt && { resetAt: extracted.resetAt }),
    ...(extracted.validationMessage && { validationMessage: extracted.validationMessage }),
    ...(validationUrl && { validationUrl }),
    ...(appealUrl && { appealUrl }),
    ...(learnMoreUrl && { learnMoreUrl }),
    ...(links.length > 0 && { links }),
  };
}

export function buildAgyRpcFailureError(failure: AgyRpcFailureDetail): AgyRpcFailureError {
  const title = agyErrorTitle(failure);
  const primaryUrl = failure.links?.[0]?.url;
  const message = primaryUrl ? `${title}（${primaryUrl}）` : title;
  if (failure.reason === 'VALIDATION_REQUIRED' || failure.code === 403) {
    return new AgyRpcFailureError('agy_validation_required', message, 403, failure);
  }
  if (failure.reason === 'QUOTA_EXHAUSTED') {
    return new AgyRpcFailureError('agy_quota_exhausted', message, 429, failure);
  }
  if (failure.reason === 'RATE_LIMIT_EXCEEDED' || failure.code === 429) {
    return new AgyRpcFailureError('agy_rate_limited', message, 429, failure);
  }
  return new AgyRpcFailureError('agy_protocol', message, failure.code ?? 502, failure);
}

export function buildAgyRpcFailureNotice(failure: AgyRpcFailureDetail, turnId: string): Message {
  const detail = buildAgyErrorDetail(failure);
  return {
    id: `${turnId}/rpc-error`,
    turnId,
    sourceMessageId: `${turnId}-rpc-error`,
    nativeType: 'errorMessage',
    role: 'system',
    text: failure.message,
    at: failure.at,
    presentation: {
      kind: 'notice',
      title: agyErrorTitle(failure),
      status: 'failed',
      ...(failure.links?.length && { links: [...failure.links] }),
      ...(detail && { detail }),
    },
  };
}

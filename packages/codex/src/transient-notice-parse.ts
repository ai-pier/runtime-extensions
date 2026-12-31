import { sanitizeFailureDetail, type Activity } from '@ai-pier/core';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { APPROVAL_METHODS } from './approval-cards.ts';
import { isRateLimitedQuotaError, isTimeoutRpcError } from './transport.ts';

export type TransientActivityNoticeKind =
  | 'retrying'
  | 'upstream_error'
  | 'rate_limited'
  | 'auth_issue'
  | 'warning';

export interface TransientActivityNotice {
  kind: TransientActivityNoticeKind;
  message: string;
  attempt?: number;
  at?: string;
}

export type ActivityWithTransientNotice = Activity & {
  transientNotice?: TransientActivityNotice;
};

export interface ParsedTransientEvent {
  kind: TransientActivityNoticeKind;
  message: string;
  reportedAttempt?: number;
  countAttempt: boolean;
  at?: string;
}

export type TransientFrameAction =
  | {
      type: 'set';
      threadId: string;
      turnId?: string;
      event: ParsedTransientEvent;
    }
  | {
      type: 'clear';
      threadId: string;
      turnId?: string;
    };

const MAX_TRANSIENT_MESSAGE_CHARS = 160;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const RAW_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const GENERIC_RECONNECT_RE = /^reconnecting(?:\.\.\.|…)?(?:\s+\d+\s*\/\s*\d+)?\s*$/i;
const RECONNECT_ATTEMPT_RE = /\breconnecting(?:\.\.\.|…)?\s+(\d+)\s*\/\s*\d+/i;

const AUTH_HTTP_STATUS_RE =
  /(?:http(?:\/\d(?:\.\d)?)?|status|code|error)(?:\s+(?:status|code))?[\s:=(\[#-]{1,4}(?:401|403)\b/i;
const AUTH_ERROR_RE =
  /\b(?:missing\s+(?:bearer|basic|api[\s_-]*key|auth(?:orization)?)|unauthori[sz]ed|invalid[\s_-]+(?:api[\s_-]*key|token|auth(?:entication)?|credentials?)|auth(?:entication|orization)?\s+(?:failed|required|error|expired|missing)|forbidden|permission\s+denied|token\s+expired|access\s+denied)\b/i;
const RATE_LIMIT_TEXT_RE =
  /\b(?:rate[\s_-]?limit(?:ed|\s+exceeded)?|too\s+many\s+requests|quota\s+exceeded|throttl(?:ed|ing))\b/i;
const UPSTREAM_HTTP_STATUS_RE =
  /(?:http(?:\/\d(?:\.\d)?)?|status|code|error)(?:\s+(?:status|code))?[\s:=(\[#-]{1,4}5(?:0[023]|2\d)\b/i;
const UPSTREAM_ERROR_TEXT_RE =
  /\b(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|server\s+overloaded|overloaded|upstream\s+(?:error|failure|unavailable)|model\s+not\s+found)\b/i;

const RATE_LIMIT_CODES = new Set([
  'ratelimitexceeded',
  'usagelimitexceeded',
  'apikeyspendlimitexceeded',
  'projectspendlimitexceeded',
  'organizationspendlimitexceeded',
  'sessionbudgetexceeded',
]);

const UPSTREAM_ERROR_CODES = new Set([
  'internalservererror',
  'serveroverloaded',
  'flexunavailable',
  'policycapacityunavailable',
  'modelnotfound',
]);

const STREAM_RETRY_CODES = new Set([
  'httpconnectionfailed',
  'responsestreamconnectionfailed',
  'responsestreamdisconnected',
  'responsetoomanyfailedattempts',
]);

const PROGRESS_ITEM_METHODS = new Set([
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'item/tool/requestUserInput',
]);

const CLEAR_NON_ITEM_METHODS = new Set([
  'turn/started',
  'turn/diff/updated',
  'turn/plan/updated',
  'thread/closed',
  'thread/reverted',
  'thread/unloaded',
  'thread/archived',
  'thread/deleted',
  'rawResponseItem/completed',
  'rawResponse/completed',
  'thread/sample/textDelta',
  'modelProvider/authRecoveryCompleted',
]);

const ROLLOUT_RECOVERY_EVENTS = new Set([
  'agent_message',
  'agent_reasoning',
  'item_completed',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
  'exec_command_begin',
  'exec_command_end',
  'patch_apply_begin',
  'patch_apply_end',
  'web_search_begin',
  'web_search_end',
  'plan_update',
  'auth_recovery_completed',
  'request_user_input',
  'exec_approval_request',
  'apply_patch_approval_request',
]);

const ROLLOUT_RECOVERY_RESPONSE_ITEMS = new Set([
  'function_call',
  'custom_tool_call',
  'reasoning',
  'local_shell_call',
  'web_search_call',
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function normalizeErrorCode(raw: string): string {
  return raw.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function extractHttpStatus(record: Record<string, unknown>): number | undefined {
  for (const key of ['httpStatusCode', 'http_status_code', 'statusCode', 'status_code', 'status']) {
    const candidate = record[key];
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

function extractCodexErrorMeta(info: unknown): { code?: string; httpStatusCode?: number } {
  if (typeof info === 'string') {
    const trimmed = info.trim();
    return trimmed ? { code: normalizeErrorCode(trimmed) } : {};
  }
  const record = asRecord(info);
  if (!record) return {};
  const directStatus = extractHttpStatus(record);
  const explicitType = nonEmptyString(record.type) ?? nonEmptyString(record.code);
  if (explicitType) {
    return { code: normalizeErrorCode(explicitType), httpStatusCode: directStatus };
  }
  for (const [key, value] of Object.entries(record)) {
    const nested = asRecord(value);
    if (nested) {
      return {
        code: normalizeErrorCode(key),
        httpStatusCode: extractHttpStatus(nested) ?? directStatus,
      };
    }
    if (value === null || typeof value === 'string' || typeof value === 'number') {
      return { code: normalizeErrorCode(key), httpStatusCode: directStatus };
    }
  }
  return { httpStatusCode: directStatus };
}

function extractReportedAttempt(
  rawMessage: string | undefined,
  explicit: unknown,
): number | undefined {
  const fromField = positiveInteger(explicit);
  if (fromField !== undefined) return fromField;
  if (!rawMessage) return undefined;
  const match = RECONNECT_ATTEMPT_RE.exec(rawMessage);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function defaultTransientMessage(kind: TransientActivityNoticeKind): string {
  switch (kind) {
    case 'auth_issue':
      return '鉴权异常，正在恢复';
    case 'rate_limited':
      return '请求触发限流，正在重试';
    case 'upstream_error':
      return '上游服务异常，正在重试';
    case 'warning':
      return '会话运行告警';
    case 'retrying':
      return '上游连接异常，正在重试';
  }
}

export function sanitizeTransientNoticeText(
  raw: string,
  maxChars = MAX_TRANSIENT_MESSAGE_CHARS,
): string {
  const preRedacted = raw
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(RAW_JWT_RE, '[REDACTED]');
  return sanitizeFailureDetail(preRedacted, maxChars).trim();
}

function formatTransientMessage(
  kind: TransientActivityNoticeKind,
  rawMessage: string | undefined,
  rawDetails: string | undefined,
): string {
  const cleanMessage = rawMessage ? sanitizeTransientNoticeText(rawMessage) : '';
  const cleanDetails = rawDetails ? sanitizeTransientNoticeText(rawDetails) : '';
  if (cleanMessage && GENERIC_RECONNECT_RE.test(cleanMessage) && cleanDetails) {
    return cleanDetails;
  }
  if (cleanMessage && cleanDetails) {
    if (cleanMessage.toLowerCase().includes(cleanDetails.toLowerCase())) {
      return cleanMessage;
    }
    if (cleanMessage.length < 72) {
      return sanitizeTransientNoticeText(`${cleanMessage}: ${cleanDetails}`);
    }
    return cleanMessage;
  }
  return cleanMessage || cleanDetails || defaultTransientMessage(kind);
}

function classifyErrorKind(
  errorInfo: unknown,
  rawMessage: string | undefined,
  rawDetails: string | undefined,
): TransientActivityNoticeKind {
  const { code, httpStatusCode } = extractCodexErrorMeta(errorInfo);
  const combined = [rawMessage ?? '', rawDetails ?? ''].filter(Boolean).join(' ');

  if (
    code === 'unauthorized' ||
    httpStatusCode === 401 ||
    httpStatusCode === 403 ||
    AUTH_HTTP_STATUS_RE.test(combined) ||
    AUTH_ERROR_RE.test(combined)
  ) {
    return 'auth_issue';
  }

  if (
    (code !== undefined && RATE_LIMIT_CODES.has(code)) ||
    httpStatusCode === 429 ||
    isRateLimitedQuotaError(httpStatusCode, combined) ||
    RATE_LIMIT_TEXT_RE.test(combined)
  ) {
    return 'rate_limited';
  }

  if (httpStatusCode === 408 || httpStatusCode === 504) {
    return 'retrying';
  }

  if (httpStatusCode !== undefined && httpStatusCode >= 500 && httpStatusCode <= 599) {
    return 'upstream_error';
  }

  if (code !== undefined && UPSTREAM_ERROR_CODES.has(code)) {
    return 'upstream_error';
  }

  if (isTimeoutRpcError(httpStatusCode, combined)) {
    return 'retrying';
  }

  if (UPSTREAM_HTTP_STATUS_RE.test(combined) || UPSTREAM_ERROR_TEXT_RE.test(combined)) {
    return 'upstream_error';
  }

  if (code !== undefined && STREAM_RETRY_CODES.has(code)) {
    return 'retrying';
  }

  return 'retrying';
}

function buildErrorEvent(input: {
  rawMessage?: string;
  rawDetails?: string;
  errorInfo?: unknown;
  explicitAttempt?: unknown;
  at?: string;
}): ParsedTransientEvent {
  const kind = classifyErrorKind(input.errorInfo, input.rawMessage, input.rawDetails);
  const message = formatTransientMessage(kind, input.rawMessage, input.rawDetails);
  const reportedAttempt = extractReportedAttempt(input.rawMessage, input.explicitAttempt);
  return {
    kind,
    message,
    ...(reportedAttempt !== undefined && { reportedAttempt }),
    countAttempt: true,
    ...(input.at && { at: input.at }),
  };
}

function extractThreadId(params: Record<string, unknown>): string | undefined {
  const direct = nonEmptyString(params.threadId) ?? nonEmptyString(params.conversationId);
  if (direct) return direct;
  const threadObj = asRecord(params.thread);
  return nonEmptyString(threadObj?.id);
}

function extractTurnId(params: Record<string, unknown>): string | undefined {
  const direct = nonEmptyString(params.turnId);
  if (direct) return direct;
  const turnObj = asRecord(params.turn);
  return nonEmptyString(turnObj?.id);
}

function buildErrorEventFromPayload(
  payload: Record<string, unknown>,
  at?: string,
): ParsedTransientEvent {
  return buildErrorEvent({
    rawMessage: nonEmptyString(payload.message),
    rawDetails:
      nonEmptyString(payload.additional_details) ?? nonEmptyString(payload.additionalDetails),
    errorInfo: payload.codex_error_info ?? payload.codexErrorInfo,
    explicitAttempt: payload.attempt ?? payload.retry_attempt ?? payload.retryAttempt,
    at,
  });
}

function parseLegacyCodexEvent(
  method: string,
  params: Record<string, unknown>,
): TransientFrameAction | undefined {
  const threadId = extractThreadId(params);
  if (!threadId) return undefined;
  const msg = asRecord(params.msg) ?? params;
  const eventType = nonEmptyString(msg.type);
  const turnId = nonEmptyString(msg.turn_id) ?? nonEmptyString(msg.turnId) ?? extractTurnId(params);
  const isStreamError = method === 'codex/event/stream_error' || eventType === 'stream_error';
  const isLegacyError = method === 'codex/event/error' || eventType === 'error';
  if (!isStreamError && !isLegacyError) return undefined;
  if (isLegacyError && msg.will_retry !== true && msg.willRetry !== true) {
    return { type: 'clear', threadId, turnId };
  }
  return { type: 'set', threadId, turnId, event: buildErrorEventFromPayload(msg) };
}

/** Interpret a Codex app-server notification frame for transient-notice updates or clearance. */
export function parseCodexTransientFrame(frame: unknown): TransientFrameAction | undefined {
  const rec = asRecord(frame);
  if (!rec || typeof rec.method !== 'string') return undefined;
  const method = rec.method;
  const params = asRecord(rec.params);
  if (!params) return undefined;

  if (method === 'error') {
    const threadId = extractThreadId(params);
    if (!threadId) return undefined;
    const turnId = extractTurnId(params);
    if (params.willRetry !== true) {
      return { type: 'clear', threadId, turnId };
    }
    const errObj = asRecord(params.error);
    return {
      type: 'set',
      threadId,
      turnId,
      event: buildErrorEvent({
        rawMessage:
          nonEmptyString(errObj?.message) ??
          nonEmptyString(params.error) ??
          nonEmptyString(params.message),
        rawDetails:
          nonEmptyString(errObj?.additionalDetails) ??
          nonEmptyString(errObj?.additional_details) ??
          nonEmptyString(params.additionalDetails),
        errorInfo: errObj?.codexErrorInfo ?? errObj?.codex_error_info ?? params.codexErrorInfo,
        explicitAttempt: params.attempt ?? errObj?.attempt,
      }),
    };
  }

  if (method === 'modelProvider/authRecoveryStarted') {
    const threadId = extractThreadId(params);
    if (!threadId) return undefined;
    return {
      type: 'set',
      threadId,
      turnId: extractTurnId(params),
      event: {
        kind: 'auth_issue',
        message: formatTransientMessage('auth_issue', nonEmptyString(params.message), undefined),
        countAttempt: true,
      },
    };
  }

  if (method === 'warning') {
    const threadId = extractThreadId(params);
    const rawMessage = nonEmptyString(params.message);
    if (!threadId || !rawMessage) return undefined;
    return {
      type: 'set',
      threadId,
      turnId: extractTurnId(params),
      event: {
        kind: 'warning',
        message: formatTransientMessage('warning', rawMessage, undefined),
        countAttempt: false,
      },
    };
  }

  if (method.startsWith('codex/event/')) {
    return parseLegacyCodexEvent(method, params);
  }

  const threadId = extractThreadId(params);
  if (!threadId) return undefined;

  const terminal = codexTurnEnd(method, params);
  if (terminal) {
    return { type: 'clear', threadId, turnId: terminal.turnId };
  }

  if (APPROVAL_METHODS.has(method) || PROGRESS_ITEM_METHODS.has(method)) {
    return { type: 'clear', threadId, turnId: extractTurnId(params) };
  }

  if (method === 'item/started' || method === 'item/completed') {
    const item = asRecord(params.item);
    if (item?.type === 'userMessage') return undefined;
    return { type: 'clear', threadId, turnId: extractTurnId(params) };
  }

  if (CLEAR_NON_ITEM_METHODS.has(method)) {
    const turnId = method === 'turn/started' ? undefined : extractTurnId(params);
    return { type: 'clear', threadId, turnId };
  }

  if (method === 'thread/status/changed') {
    const statusObj = asRecord(params.status);
    const statusType = nonEmptyString(statusObj?.type);
    const activeFlags = Array.isArray(statusObj?.activeFlags)
      ? statusObj.activeFlags.filter((flag): flag is string => typeof flag === 'string')
      : [];
    if (
      statusType !== 'active' ||
      activeFlags.includes('waitingOnApproval') ||
      activeFlags.includes('waitingOnUserInput')
    ) {
      return { type: 'clear', threadId };
    }
  }

  return undefined;
}

/** Parse a rollout JSONL frame for a transient error/retry/warning event. */
export function parseRolloutTransientEvent(frame: unknown): ParsedTransientEvent | undefined {
  const rec = asRecord(frame);
  if (rec?.type !== 'event_msg') return undefined;
  const payload = asRecord(rec.payload);
  if (!payload) return undefined;
  const type = nonEmptyString(payload.type);
  const at = nonEmptyString(rec.timestamp);

  if (
    type === 'stream_error' ||
    (type === 'error' && (payload.will_retry === true || payload.willRetry === true))
  ) {
    return buildErrorEventFromPayload(payload, at);
  }

  if (type === 'auth_recovery_started') {
    return {
      kind: 'auth_issue',
      message: formatTransientMessage('auth_issue', nonEmptyString(payload.message), undefined),
      countAttempt: true,
      ...(at && { at }),
    };
  }

  if (type === 'warning') {
    const rawMessage = nonEmptyString(payload.message);
    if (!rawMessage) return undefined;
    return {
      kind: 'warning',
      message: formatTransientMessage('warning', rawMessage, undefined),
      countAttempt: false,
      ...(at && { at }),
    };
  }

  return undefined;
}

/** True when a rollout JSONL frame indicates the active turn resumed normal output or waits on user action. */
export function isRolloutTransientRecoveryFrame(frame: unknown): boolean {
  const rec = asRecord(frame);
  if (!rec) return false;
  const payload = asRecord(rec.payload);
  if (!payload) return false;
  const type = nonEmptyString(payload.type);
  if (!type) return false;
  if (rec.type === 'event_msg') {
    return ROLLOUT_RECOVERY_EVENTS.has(type);
  }
  if (rec.type === 'response_item') {
    if (type === 'message') return payload.role === 'assistant';
    return ROLLOUT_RECOVERY_RESPONSE_ITEMS.has(type);
  }
  return false;
}

/** Attach `transientNotice` onto `Activity` only while `state === 'running'`. */
export function withTransientNotice(
  activity: Activity,
  notice: TransientActivityNotice | undefined,
): Activity {
  if (!notice || activity.state !== 'running') return activity;
  const enriched: ActivityWithTransientNotice = {
    ...activity,
    transientNotice: notice,
  };
  return enriched;
}

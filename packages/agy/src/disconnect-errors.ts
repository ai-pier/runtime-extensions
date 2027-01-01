import { PierError } from '@ai-pier/core';

const TRANSPORT_DISCONNECT_CODES = new Set([
  'agy_disconnected',
  'agy_unavailable',
  'runtime_unavailable',
]);

/**
 * Recognizes transport-level disconnect / unavailable errors produced by ACP
 * stdio (`connectAcp`) or slot lifecycle checks.
 */
export function isAgyTransportDisconnectError(error: unknown): error is PierError {
  return error instanceof PierError && TRANSPORT_DISCONNECT_CODES.has(error.code);
}

/**
 * Canonical pre-write transient error (`503 runtime_unavailable`).
 * Used exclusively when failure is guaranteed to happen before `session/prompt`
 * bytes are written to ACP stdin.
 */
export function preWriteRuntimeUnavailable(message = 'Agy CLI 连接已断开。'): PierError {
  return new PierError('runtime_unavailable', message, 503);
}

/**
 * Normalizes a definite pre-write transport disconnect / close / process-exit
 * error into the canonical transient `503 runtime_unavailable` code while
 * preserving non-disconnect errors (e.g., `cli_not_installed`, `agy_timeout`,
 * `agy_auth_required`, validation, or explicit RPC errors).
 */
export function toPreWriteRuntimeUnavailable(error: unknown): unknown {
  if (!isAgyTransportDisconnectError(error)) return error;
  if (error.code === 'runtime_unavailable' && error.status === 503) return error;
  return new PierError('runtime_unavailable', error.message || 'Agy CLI 连接已断开。', 503);
}

/**
 * Canonical post-write uncertainty error (`502 delivery_unknown`).
 * Used whenever the ACP transport disconnects or the adapter closes after
 * `session/prompt` has been written to stdin and before admission confirms
 * delivery.
 */
export function postWriteDeliveryUnknown(
  message = 'Agy CLI 连接已断开，未确认消息是否送达，请核对原会话。',
): PierError {
  return new PierError('delivery_unknown', message, 502);
}

/**
 * Normalizes errors thrown during the post-write `session/prompt` admission
 * window: transport disconnects become `502 delivery_unknown`, while explicit
 * JSON-RPC rejections from a live transport are preserved untouched.
 */
export function normalizePostWriteAdmissionError(error: unknown): unknown {
  if (error instanceof PierError && error.code === 'delivery_unknown') return error;
  if (isAgyTransportDisconnectError(error)) return postWriteDeliveryUnknown();
  return error;
}

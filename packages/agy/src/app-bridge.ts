import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  classifyBridgeHealthError,
  isUnavailableSocketError,
  type BridgeHealthProbeResult,
} from './app-bridge-health.ts';

export {
  DEFAULT_SWR_HEALTH_WINDOW_MS,
  DEFAULT_TRANSIENT_FAILURE_THRESHOLD,
  DEFAULT_TRANSIENT_GRACE_MS,
  DEFAULT_WARM_REVALIDATE_WAIT_MS,
  classifyBridgeHealthError,
  createBridgeHealthTracker,
  isUnavailableSocketError,
  settleHealthWithin,
  type BridgeHealthFailureKind,
  type BridgeHealthProbeResult,
  type BridgeHealthReadResolution,
  type BridgeHealthTracker,
  type BridgeHealthTrackerOptions,
  type SidecarHealthState,
} from './app-bridge-health.ts';

export const defaultSidecarId = 'ai-pier';
export const bridgeProtocolVersion = 1;
export const APP_INTERRUPT_UNAVAILABLE_REASON =
  'Antigravity App 原生 Sidecar（agentapi）协议不支持从外部中断正在运行的轮次，请在 Antigravity App 窗口中手动停止。';

export interface BridgeHealth {
  ok: true;
  protocolVersion: number;
  canSend: boolean;
  canCreate: boolean;
  /** Explicit external turn-cancel capability; always `false` for native `agentapi` Sidecar. */
  canInterrupt?: boolean;
  projectId?: string;
  projectCwd?: string;
}

export type BridgeRequest =
  | { op: 'health' }
  | { op: 'send'; conversationId: string; text: string; model?: string; title?: string }
  | { op: 'create'; text: string; model?: string; title?: string }
  | { op: 'metadata'; conversationId: string }
  | { op: 'interrupt'; conversationId: string; turnId?: string };

export interface BridgeInputBindingHint {
  nativeGroupId?: string;
  nativeTurnId?: string;
  nativeInputId?: string;
}

export type BridgeResponse =
  | BridgeHealth
  | ({ ok: true; conversationId: string; stdout?: string } & BridgeInputBindingHint)
  | { ok: true; stdout: string }
  | { ok: false; code: string; message: string; status?: number };

export interface AgyAppBridge {
  health(force?: boolean): Promise<BridgeHealth | undefined>;
  probeHealth?(force?: boolean): Promise<BridgeHealthProbeResult>;
  send(input: {
    conversationId: string;
    text: string;
    model?: string;
    title?: string;
  }): Promise<{ conversationId: string } & BridgeInputBindingHint>;
  create(input: {
    text: string;
    model?: string;
    title?: string;
  }): Promise<{ conversationId: string } & BridgeInputBindingHint>;
  metadata?(conversationId: string): Promise<{ stdout: string }>;
}

export interface AgyAppBridgeClientOptions {
  now?: () => number;
  healthTimeoutMs?: number;
  positiveCacheTtlMs?: number;
  negativeCacheTtlMs?: number;
  transientCooldownMs?: number;
}

export const HEALTH_UDS_TIMEOUT_MS = 2_500;
export const HEALTH_POSITIVE_CACHE_TTL_MS = 5_000;
export const HEALTH_NEGATIVE_CACHE_TTL_MS = 2_500;
export const HEALTH_TRANSIENT_COOLDOWN_MS = 500;

export function defaultBridgeSocketPath(profile: string, sidecarId = defaultSidecarId): string {
  return join(profile, 'sidecar_data', sidecarId, 'data', 'bridge.sock');
}

interface WrittenFailure {
  bridgeWritten?: boolean;
}

// Annotate transport failures with whether the request bytes were already handed
// to the UDS. A failure after that point is delivery-uncertain: the journal must
// not resend the same message and risk a duplicate, so callers map it to
// delivery_unknown. Failures before the write keep the availability classification.
function markWritten(error: unknown, written: boolean): unknown {
  if (written && error && typeof error === 'object') {
    (error as WrittenFailure).bridgeWritten = true;
  }
  return error;
}

function sendUdsRequest(
  socketPath: string,
  payload: BridgeRequest,
  timeoutMs: number,
): Promise<BridgeResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = '';
    let settled = false;
    let written = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    const fail = (error: unknown) => finish(() => reject(markWritten(error, written)));

    const timer = setTimeout(() => {
      fail(new PierError('agy_app_bridge_timeout', 'Antigravity App Sidecar 响应超时。', 504));
    }, timeoutMs);
    timer.unref();

    socket.once('error', (error: NodeJS.ErrnoException) => {
      fail(error);
    });

    socket.once('connect', () => {
      try {
        socket.write(JSON.stringify(payload) + '\n');
        // The frame has been handed to the socket; any later timeout/reset/garbled
        // reply is delivery-uncertain and must not be retried blindly by the journal.
        written = true;
      } catch (error) {
        fail(error);
      }
    });

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 512 * 1024) {
        fail(new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回体过大。', 502));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      try {
        const parsed = JSON.parse(line) as BridgeResponse;
        finish(() => resolve(parsed));
      } catch {
        fail(
          new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回了无效响应。', 502),
        );
      }
    });

    socket.once('end', () => {
      if (settled) return;
      const line = buffer.trim();
      if (!line) {
        fail(new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 提前断开。', 502));
        return;
      }
      try {
        const parsed = JSON.parse(line) as BridgeResponse;
        finish(() => resolve(parsed));
      } catch {
        fail(
          new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回了无效响应。', 502),
        );
      }
    });
  });
}

function wasWritten(error: unknown): boolean {
  return (error as WrittenFailure | null)?.bridgeWritten === true;
}

function extractBridgeBindingHint(response: BridgeInputBindingHint): BridgeInputBindingHint {
  const nativeGroupId =
    typeof response.nativeGroupId === 'string' && response.nativeGroupId.trim()
      ? response.nativeGroupId.trim()
      : undefined;
  const nativeTurnId =
    typeof response.nativeTurnId === 'string' && response.nativeTurnId.trim()
      ? response.nativeTurnId.trim()
      : undefined;
  const nativeInputId =
    typeof response.nativeInputId === 'string' && response.nativeInputId.trim()
      ? response.nativeInputId.trim()
      : undefined;
  return {
    ...(nativeGroupId && { nativeGroupId }),
    ...(nativeTurnId && { nativeTurnId }),
    ...(nativeInputId && { nativeInputId }),
  };
}

function classifyHealthResponse(response: BridgeResponse): BridgeHealthProbeResult {
  if (response.ok !== true) {
    const code = response.code?.trim() || 'agy_app_bridge_error';
    return {
      status: 'failed',
      kind: code === 'invalid_request' ? 'protocol' : 'transient',
      code,
    };
  }
  const health = normalizeBridgeHealth(response);
  if (!health) {
    return { status: 'failed', kind: 'protocol', code: 'protocol_mismatch' };
  }
  return { status: 'healthy', health };
}

function normalizeBridgeHealth(response: BridgeResponse): BridgeHealth | undefined {
  if (
    response.ok !== true ||
    !('protocolVersion' in response) ||
    response.protocolVersion !== bridgeProtocolVersion
  ) {
    return undefined;
  }
  const projectCwd =
    typeof response.projectCwd === 'string' && response.projectCwd.trim()
      ? response.projectCwd.trim()
      : undefined;
  const projectId =
    typeof response.projectId === 'string' && response.projectId.trim()
      ? response.projectId.trim()
      : undefined;
  return {
    ok: true,
    protocolVersion: response.protocolVersion,
    canSend: Boolean(response.canSend),
    canCreate: Boolean(response.canCreate),
    canInterrupt: Boolean(response.canInterrupt),
    ...(projectId && { projectId }),
    ...(projectCwd && { projectCwd }),
  };
}

export function createAgyAppBridgeClient(
  socketPath: string,
  options: AgyAppBridgeClientOptions = {},
): AgyAppBridge {
  const now = options.now ?? Date.now;
  const healthTimeoutMs = Math.max(50, options.healthTimeoutMs ?? HEALTH_UDS_TIMEOUT_MS);
  const positiveCacheTtlMs = Math.max(
    0,
    options.positiveCacheTtlMs ?? HEALTH_POSITIVE_CACHE_TTL_MS,
  );
  const negativeCacheTtlMs = Math.max(
    0,
    options.negativeCacheTtlMs ?? HEALTH_NEGATIVE_CACHE_TTL_MS,
  );
  const transientCooldownMs = Math.max(
    0,
    options.transientCooldownMs ?? HEALTH_TRANSIENT_COOLDOWN_MS,
  );
  const isNamedPipe = socketPath.startsWith('\\\\.\\pipe\\');

  let cachedHealth:
    | { at: number; result: BridgeHealthProbeResult; socketMissing?: boolean }
    | undefined;
  let inflightProbe: Promise<BridgeHealthProbeResult> | undefined;
  let probeGeneration = 0;

  function invalidateHealthCache() {
    probeGeneration += 1;
    cachedHealth = undefined;
    inflightProbe = undefined;
  }

  function readCachedProbe(): BridgeHealthProbeResult | undefined {
    if (!cachedHealth) return undefined;
    const age = now() - cachedHealth.at;
    if (cachedHealth.result.status === 'healthy') {
      if (age < positiveCacheTtlMs && (isNamedPipe || existsSync(socketPath))) {
        return cachedHealth.result;
      }
      return undefined;
    }
    if (cachedHealth.result.kind === 'transient') {
      return age < transientCooldownMs ? cachedHealth.result : undefined;
    }
    if (age < negativeCacheTtlMs) {
      // If the previous miss was ENOENT and bridge.sock has now appeared on disk
      // (Antigravity App launched after the daemon/broker), bypass the negative cache immediately.
      if (!(cachedHealth.socketMissing && !isNamedPipe && existsSync(socketPath))) {
        return cachedHealth.result;
      }
    }
    return undefined;
  }

  async function probe(useCache: boolean): Promise<BridgeHealthProbeResult> {
    if (useCache) {
      const cached = readCachedProbe();
      if (cached) return cached;
      if (inflightProbe) return inflightProbe;
    } else {
      cachedHealth = undefined;
    }
    const generation = ++probeGeneration;
    const request = (async (): Promise<BridgeHealthProbeResult> => {
      try {
        const response = await sendUdsRequest(socketPath, { op: 'health' }, healthTimeoutMs);
        const result = classifyHealthResponse(response);
        if (generation === probeGeneration) {
          cachedHealth = { at: now(), result };
        }
        return result;
      } catch (error) {
        const result = classifyBridgeHealthError(error);
        if (generation === probeGeneration) {
          cachedHealth = {
            at: now(),
            result,
            socketMissing: result.code === 'ENOENT',
          };
        }
        return result;
      }
    })();
    inflightProbe = request;
    void request.finally(() => {
      if (inflightProbe === request) inflightProbe = undefined;
    });
    return request;
  }

  return {
    probeHealth: (force = false) => probe(!force),
    health: async (force = false) => {
      const result = await probe(!force);
      return result.status === 'healthy' ? result.health : undefined;
    },
    async send(input) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'send', ...input }, 35_000);
      } catch (error) {
        invalidateHealthCache();
        if (wasWritten(error)) {
          throw new PierError(
            'delivery_unknown',
            'Antigravity App 已接收消息但未返回确认，请核对原会话，请勿重复发送。',
            502,
          );
        }
        if (error instanceof PierError) throw error;
        if (isUnavailableSocketError(error)) {
          throw new PierError(
            'session_read_only',
            'Antigravity App Sidecar 桥接未运行，当前仅支持只读查看。',
            409,
          );
        }
        throw new PierError('agy_app_bridge_error', '无法连接 Antigravity App Sidecar。', 503);
      }
      if (!response.ok) {
        throw new PierError(
          response.code || 'agy_app_bridge_error',
          response.message || 'Antigravity App 续聊发送失败。',
          response.status ?? 502,
        );
      }
      if (!('conversationId' in response) || response.conversationId !== input.conversationId) {
        throw new PierError('delivery_unknown', 'Sidecar 回执与目标会话不一致。', 502);
      }
      return {
        conversationId: response.conversationId,
        ...extractBridgeBindingHint(response),
      };
    },
    async create(input) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'create', ...input }, 35_000);
      } catch (error) {
        invalidateHealthCache();
        if (wasWritten(error)) {
          throw new PierError(
            'delivery_unknown',
            'Antigravity App 已收到新建请求但未返回会话标识，请核对会话列表，请勿重复创建。',
            502,
          );
        }
        if (error instanceof PierError) throw error;
        if (isUnavailableSocketError(error)) {
          throw new PierError(
            'create_unavailable',
            'Antigravity App Sidecar 桥接未运行，无法新建会话。',
            409,
          );
        }
        throw new PierError('agy_app_bridge_error', '无法连接 Antigravity App Sidecar。', 503);
      }
      if (!response.ok) {
        throw new PierError(
          response.code || 'agy_app_bridge_error',
          response.message || 'Antigravity App 新建会话失败。',
          response.status ?? 502,
        );
      }
      if (!('conversationId' in response) || !response.conversationId) {
        throw new PierError('delivery_unknown', 'Sidecar 未返回新会话标识。', 502);
      }
      return {
        conversationId: response.conversationId,
        ...extractBridgeBindingHint(response),
      };
    },
    async metadata(conversationId: string) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'metadata', conversationId }, 12_000);
      } catch (error) {
        invalidateHealthCache();
        if (error instanceof PierError) throw error;
        throw new PierError('agy_app_bridge_error', '无法连接 Antigravity App Sidecar。', 503);
      }
      if (!response.ok) {
        throw new PierError(
          response.code || 'agy_app_bridge_error',
          response.message || 'Antigravity App 查询会话元数据失败。',
          response.status ?? 502,
        );
      }
      return {
        stdout: 'stdout' in response && typeof response.stdout === 'string' ? response.stdout : '',
      };
    },
  };
}

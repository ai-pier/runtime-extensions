import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { PierError } from '@ai-pier/core';

export const defaultSidecarId = 'ai-pier';
export const bridgeProtocolVersion = 1;

export interface BridgeHealth {
  ok: true;
  protocolVersion: number;
  canSend: boolean;
  canCreate: boolean;
  projectId?: string;
  projectCwd?: string;
}

export type BridgeRequest =
  | { op: 'health' }
  | { op: 'send'; conversationId: string; text: string; model?: string; title?: string }
  | { op: 'create'; text: string; model?: string; title?: string }
  | { op: 'metadata'; conversationId: string };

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

function isUnavailableSocketError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTSOCK' ||
    code === 'EACCES' ||
    code === 'EPERM'
  );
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
    ...(projectId && { projectId }),
    ...(projectCwd && { projectCwd }),
  };
}

export function createAgyAppBridgeClient(socketPath: string): AgyAppBridge {
  let cachedHealth:
    | { at: number; value: BridgeHealth | undefined; socketMissing?: boolean }
    | undefined;
  let inflightHealth: Promise<BridgeHealth | undefined> | undefined;
  let probeGeneration = 0;

  function invalidateHealthCache() {
    probeGeneration++;
    cachedHealth = undefined;
    inflightHealth = undefined;
  }

  async function probe(useCache: boolean): Promise<BridgeHealth | undefined> {
    if (useCache && cachedHealth && Date.now() - cachedHealth.at < 2_500) {
      // If the previous miss was ENOENT and bridge.sock has now appeared on disk
      // (Antigravity App launched after the daemon/broker), bypass the negative cache immediately.
      if (
        !(cachedHealth.value === undefined && cachedHealth.socketMissing && existsSync(socketPath))
      ) {
        return cachedHealth.value;
      }
    }
    if (useCache && inflightHealth) {
      return inflightHealth;
    }
    if (!useCache) {
      cachedHealth = undefined;
    }
    const generation = ++probeGeneration;
    const request = (async () => {
      try {
        const response = await sendUdsRequest(socketPath, { op: 'health' }, 1_000);
        const value = normalizeBridgeHealth(response);
        if (generation === probeGeneration) {
          cachedHealth = { at: Date.now(), value };
        }
        return value;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (generation === probeGeneration) {
          cachedHealth = {
            at: Date.now(),
            value: undefined,
            socketMissing: code === 'ENOENT',
          };
        }
        return undefined;
      }
    })();
    inflightHealth = request;
    void request.finally(() => {
      if (inflightHealth === request) inflightHealth = undefined;
    });
    return request;
  }

  return {
    health: (force = false) => probe(!force),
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

export interface BridgeHealthTracker {
  readonly boundCwd: string | undefined;
  probe(force?: boolean): Promise<BridgeHealth | undefined>;
  close(): void;
}

/**
 * Wait briefly for an already-started health probe after history is ready.
 * If the probe is slow, returns `undefined` so read-only history returns promptly
 * without optimistically escalating write access while the probe finishes warming.
 */
export function settleHealthWithin(
  promise: Promise<BridgeHealth | undefined>,
  timeoutMs: number,
): Promise<BridgeHealth | undefined> {
  if (timeoutMs <= 0) return promise;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    timer.unref();
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

export function createBridgeHealthTracker(
  bridge: AgyAppBridge,
  enableCreate: boolean,
  resolvePath: (dir: string) => Promise<string>,
): BridgeHealthTracker {
  let cachedBoundCwd: string | undefined;
  let epoch = 0;
  let inflightForce: Promise<BridgeHealth | undefined> | undefined;
  let inflightSoft: Promise<BridgeHealth | undefined> | undefined;
  let closed = false;

  async function runProbe(force: boolean): Promise<BridgeHealth | undefined> {
    const currentEpoch = ++epoch;
    const health = await Promise.resolve()
      .then(() => bridge.health(force))
      .catch(() => undefined);
    if (closed || currentEpoch !== epoch) return health;
    const rawProjectCwd = typeof health?.projectCwd === 'string' ? health.projectCwd.trim() : '';
    if (!enableCreate || !health?.canCreate || !rawProjectCwd) {
      cachedBoundCwd = undefined;
      return health;
    }
    const resolved = await resolvePath(rawProjectCwd).catch(() => undefined);
    if (!closed && currentEpoch === epoch) {
      cachedBoundCwd = resolved;
    }
    return health;
  }

  return {
    get boundCwd(): string | undefined {
      return enableCreate ? cachedBoundCwd : undefined;
    },
    probe(force = false): Promise<BridgeHealth | undefined> {
      if (!force) {
        if (inflightForce) return inflightForce;
        if (inflightSoft) return inflightSoft;
      }
      const task = runProbe(force);
      if (force) {
        inflightForce = task;
        void task.finally(() => {
          if (inflightForce === task) inflightForce = undefined;
        });
      } else {
        inflightSoft = task;
        void task.finally(() => {
          if (inflightSoft === task) inflightSoft = undefined;
        });
      }
      return task;
    },
    close() {
      closed = true;
      epoch++;
      cachedBoundCwd = undefined;
      inflightForce = undefined;
      inflightSoft = undefined;
    },
  };
}

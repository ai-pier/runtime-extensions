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

export type BridgeResponse =
  | BridgeHealth
  | { ok: true; conversationId: string; stdout?: string }
  | { ok: true; stdout: string }
  | { ok: false; code: string; message: string; status?: number };

export interface AgyAppBridge {
  health(force?: boolean): Promise<BridgeHealth | undefined>;
  send(input: {
    conversationId: string;
    text: string;
    model?: string;
    title?: string;
  }): Promise<{ conversationId: string }>;
  create(input: {
    text: string;
    model?: string;
    title?: string;
  }): Promise<{ conversationId: string }>;
  metadata?(conversationId: string): Promise<{ stdout: string }>;
}

export function defaultBridgeSocketPath(profile: string, sidecarId = defaultSidecarId): string {
  return join(profile, 'sidecar_data', sidecarId, 'data', 'bridge.sock');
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
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(new PierError('agy_app_bridge_timeout', 'Antigravity App Sidecar 响应超时。', 504)),
      );
    }, timeoutMs);
    timer.unref();

    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(() => reject(error));
    });

    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 512 * 1024) {
        finish(() =>
          reject(
            new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回体过大。', 502),
          ),
        );
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      try {
        const parsed = JSON.parse(line) as BridgeResponse;
        finish(() => resolve(parsed));
      } catch {
        finish(() =>
          reject(
            new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回了无效响应。', 502),
          ),
        );
      }
    });

    socket.once('end', () => {
      if (settled) return;
      const line = buffer.trim();
      if (!line) {
        finish(() =>
          reject(new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 提前断开。', 502)),
        );
        return;
      }
      try {
        const parsed = JSON.parse(line) as BridgeResponse;
        finish(() => resolve(parsed));
      } catch {
        finish(() =>
          reject(
            new PierError('agy_app_bridge_error', 'Antigravity App Sidecar 返回了无效响应。', 502),
          ),
        );
      }
    });
  });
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

export function createAgyAppBridgeClient(socketPath: string): AgyAppBridge {
  let cachedHealth: { at: number; value: BridgeHealth | undefined } | undefined;

  async function probe(useCache: boolean): Promise<BridgeHealth | undefined> {
    if (useCache && cachedHealth && Date.now() - cachedHealth.at < 2_500) {
      return cachedHealth.value;
    }
    try {
      const response = await sendUdsRequest(socketPath, { op: 'health' }, 1_000);
      const value =
        response.ok === true &&
        'protocolVersion' in response &&
        response.protocolVersion === bridgeProtocolVersion
          ? response
          : undefined;
      cachedHealth = { at: Date.now(), value };
      return value;
    } catch {
      cachedHealth = { at: Date.now(), value: undefined };
      return undefined;
    }
  }

  return {
    health: (force = false) => probe(!force),
    async send(input) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'send', ...input }, 35_000);
      } catch (error) {
        cachedHealth = undefined;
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
      return { conversationId: response.conversationId };
    },
    async create(input) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'create', ...input }, 35_000);
      } catch (error) {
        cachedHealth = undefined;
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
      return { conversationId: response.conversationId };
    },
    async metadata(conversationId: string) {
      let response: BridgeResponse;
      try {
        response = await sendUdsRequest(socketPath, { op: 'metadata', conversationId }, 12_000);
      } catch (error) {
        cachedHealth = undefined;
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

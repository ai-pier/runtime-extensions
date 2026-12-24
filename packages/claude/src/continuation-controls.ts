import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PierError, agentName, type Agent } from '@ai-pier/core';
import { object } from './tool-step.ts';

export const CONTROL_REQUEST_TIMEOUT_MS = 10_000;

interface PendingControl {
  requestedMode: string;
  resolve(mode: string): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
}

/**
 * Tracks stream-json `control_request` / `control_response` exchanges for live
 * permission-mode switching on a retained Claude-compatible child process.
 */
export function createPermissionControls(
  agent: Agent,
  child: ChildProcessWithoutNullStreams,
  isClosing: () => boolean,
  onAbort: (error: unknown) => void,
  onChanged?: () => void,
) {
  const pendingControls = new Map<string, PendingControl>();

  function cancelAll() {
    for (const [id, pending] of pendingControls) {
      clearTimeout(pending.timer);
      pendingControls.delete(id);
      pending.reject(
        new PierError(
          'permission_mode_unavailable',
          `${agentName(agent)} 连接已关闭，未确认权限模式切换。`,
          502,
        ),
      );
    }
  }

  function handleResponse(response: Record<string, unknown>): boolean {
    const reqId = typeof response.request_id === 'string' ? response.request_id : undefined;
    const pending = reqId ? pendingControls.get(reqId) : undefined;
    if (!pending || !reqId) return false;
    clearTimeout(pending.timer);
    pendingControls.delete(reqId);
    if (response.subtype === 'success') {
      const payload = object(response.response);
      const applied =
        typeof payload.mode === 'string' && payload.mode.trim()
          ? payload.mode.trim()
          : pending.requestedMode;
      pending.resolve(applied);
    } else {
      const detail =
        typeof response.error === 'string' && response.error.trim()
          ? response.error.trim()
          : undefined;
      pending.reject(
        new PierError(
          'permission_mode_unavailable',
          detail
            ? `${agentName(agent)} 拒绝切换权限模式：${detail}`
            : `${agentName(agent)} 拒绝切换权限模式。`,
          409,
        ),
      );
    }
    onChanged?.();
    return true;
  }

  function setPermissionMode(
    mode: string,
    timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
  ): Promise<string> {
    if (
      isClosing() ||
      !child.stdin.writable ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      return Promise.reject(
        new PierError('runtime_unavailable', `${agentName(agent)} 会话连接已关闭。`, 503),
      );
    }
    const id = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingControls.delete(id)) return;
        reject(
          new PierError(
            'permission_mode_unavailable',
            `${agentName(agent)} 未在超时内确认权限模式切换。`,
            504,
          ),
        );
      }, timeoutMs);
      timer.unref();
      pendingControls.set(id, {
        requestedMode: mode,
        resolve,
        reject,
        timer,
      });
      try {
        child.stdin.write(
          JSON.stringify({
            type: 'control_request',
            request_id: id,
            request: { subtype: 'set_permission_mode', mode },
          }) + '\n',
        );
      } catch (error) {
        clearTimeout(timer);
        pendingControls.delete(id);
        onAbort(error);
        reject(
          new PierError(
            'permission_mode_unavailable',
            `${agentName(agent)} 写入权限切换控制帧失败。`,
            502,
          ),
        );
      }
    });
  }

  return { cancelAll, handleResponse, setPermissionMode };
}

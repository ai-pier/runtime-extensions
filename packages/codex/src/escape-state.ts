import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { nativeProviderId, type Access, type SessionProviderResolver } from '@ai-pier/core';
import type { ActivityReader } from './activity.ts';
import {
  resolveNativeRoute,
  type NativeContextOptions,
  type NativeRoute,
} from './native-context.ts';
import type { FullThread, Thread as CodexThreadHeader } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

export type ReplyRoute =
  | { mode: 'start' }
  | { mode: 'resume'; cwd: string }
  | { mode: 'steer'; turnId: string }
  | {
      mode: 'read-only';
      reason: string;
      reasonCode?: Extract<Access, { mode: 'read-only' }>['reasonCode'];
    };

export const notAttached = '这段会话尚未连接到当前共享 Codex 实例，只能查看历史。';

export async function originalDirectory(cwd: string): Promise<string | undefined> {
  if (!isAbsolute(cwd)) return;
  try {
    const path = await realpath(cwd);
    if ((await stat(path)).isDirectory()) return path;
  } catch (error) {
    if (
      !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
  }
}

/**
 * Distinct from directory existence: verifies write + traverse access so
 * read-only workspaces fail closed for writable Fork advertisement/execution.
 */
export async function writableDirectory(cwd: string): Promise<string | undefined> {
  const path = await originalDirectory(cwd);
  if (!path) return;
  try {
    await access(path, constants.W_OK | constants.X_OK);
    return path;
  } catch (error) {
    if (
      !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
  }
}

export function acceptsDirectInput(t: FullThread): boolean {
  return (
    !t.ephemeral &&
    t.canAcceptDirectInput !== false &&
    (!t.parentThreadId || t.canAcceptDirectInput === true)
  );
}

export async function replyRoute(
  rpc: CodexRpc,
  t: FullThread,
  activity: ActivityReader,
  isOwned: (rpc: CodexRpc, nativeId: string) => Promise<boolean>,
  writerHeld?: boolean,
): Promise<ReplyRoute> {
  if (!acceptsDirectInput(t)) {
    return { mode: 'read-only', reason: '该会话的输入由原生父会话管理。' };
  }
  if (t.status.type === 'systemError')
    return { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' };
  if (t.status.type === 'notLoaded') {
    const cwd = await originalDirectory(t.cwd);
    if (!cwd) return { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史。' };
    if (!t.path && !t.turns.length)
      return { mode: 'read-only', reason: '原生会话没有可恢复的历史记录。' };
    if (writerHeld ?? (await activity.hasWriter(t.id)))
      return { mode: 'read-only', reason: '原 Codex 客户端仍持有这段会话，请在那里继续。' };
    return { mode: 'resume', cwd };
  }
  if (!['active', 'idle'].includes(t.status.type))
    return { mode: 'read-only', reason: notAttached };
  if (t.status.activeFlags?.length)
    return { mode: 'read-only', reason: 'Codex 正在等待原生审批或用户输入。' };
  if (!(await isOwned(rpc, t.id))) return { mode: 'read-only', reason: notAttached };
  if (t.status.type === 'idle') return { mode: 'start' };
  const current = t.turns.findLast((turn) => turn.status === 'inProgress');
  return current
    ? { mode: 'steer', turnId: current.id }
    : { mode: 'read-only', reason: '当前执行轮次尚未确认，请稍后查看。' };
}

/**
 * Fork spawns a fresh native thread from recorded history without mutating the
 * original thread, so any directly addressable thread with an accessible workspace
 * directory and recorded history remains forkable—including read-only workspaces
 * (via explicit read-only Fork), foreign or removed proxy contexts (via target-provider
 * escape Fork), approval/input waits, unconfirmed turns, detached owners, runtime
 * errors, and live writer locks.
 */
export async function canForkThread(t: FullThread, _context?: NativeRoute): Promise<boolean> {
  if (!acceptsDirectInput(t)) return false;
  if (!t.path && !t.turns.length) return false;
  return Boolean(await originalDirectory(t.cwd));
}

export async function resolveInterruptibleTurn(
  rpc: CodexRpc,
  t: FullThread,
  route: ReplyRoute,
  isActiveOwner: (rpc: CodexRpc, t: FullThread) => Promise<boolean>,
  isOwned: (rpc: CodexRpc, nativeId: string) => Promise<boolean>,
): Promise<string | undefined> {
  if (!(await isActiveOwner(rpc, t))) return;
  if (route.mode === 'steer') return route.turnId;
  if (!acceptsDirectInput(t) || !(await isOwned(rpc, t.id))) return;
  return t.turns.findLast((turn) => turn.status === 'inProgress')?.id;
}

export async function resolveCodexNativeRoute(
  rpc: CodexRpc,
  t: CodexThreadHeader,
  options: {
    canonicalHome: string;
    providers?: SessionProviderResolver;
    pooledRpc?: Promise<CodexRpc>;
    resolveRoute?: (
      rpc: CodexRpc,
      thread: CodexThreadHeader,
      context: NativeContextOptions,
    ) => Promise<NativeRoute> | NativeRoute;
  },
): Promise<NativeRoute> {
  const assigned = options.providers?.assigned(t.id);
  const managed = options.pooledRpc && (await options.pooledRpc) === rpc ? assigned : undefined;
  if (
    !options.resolveRoute &&
    !managed &&
    assigned &&
    assigned !== nativeProviderId &&
    t.modelProvider === assigned &&
    options.providers?.list().some((profile) => profile.id === assigned && profile.mode === 'proxy')
  ) {
    return { mode: 'available' };
  }
  const contextOptions: NativeContextOptions = {
    home: options.canonicalHome,
    ...(managed && { managedProvider: managed }),
  };
  return options.resolveRoute
    ? options.resolveRoute(rpc, t, contextOptions)
    : resolveNativeRoute(rpc, t, contextOptions);
}

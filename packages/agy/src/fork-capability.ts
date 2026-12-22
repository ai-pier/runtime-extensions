import type { Access } from '@ai-pier/core';
import { agyExecutablePresent } from './cli-presence.ts';
import {
  diagnostics,
  originalDirectory,
  writableDirectory,
  type AgyOptions,
  type ManagedSession,
  type RunReadOnlyRpc,
} from './session.ts';
import type { StoredSession } from './store.ts';
import type { AgyRpc } from './transport.ts';

export async function resolveAgySessionAccess(
  session: StoredSession,
  writers: ReadonlySet<string>,
  entry: ManagedSession | undefined,
  canSteer: boolean,
): Promise<Access> {
  const cwd = await originalDirectory(session.cwd);
  if (!cwd) return { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史。' };
  if (writers.has(session.nativeId)) {
    return {
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: '原 Agy CLI 终端仍持有这段会话，请在那里继续或退出后续聊。',
    };
  }
  if (entry?.pendingApprovals.size)
    return { mode: 'read-only', reason: 'Agy CLI 正在等待原生审批。' };
  if (entry?.activeTurn?.questions.size)
    return { mode: 'read-only', reason: 'Agy CLI 正在等待回答。' };
  if (entry?.activeTurn && !canSteer)
    return { mode: 'read-only', reason: '原 Agy CLI 执行端已变更。' };
  return { mode: 'reply' };
}

export interface ForkCapabilityDeps {
  options: AgyOptions;
  executable: string;
  env: NodeJS.ProcessEnv;
  isClosed: () => boolean;
  runReadOnlyRpc: RunReadOnlyRpc;
}

/**
 * Single source of truth for Agy CLI `session/fork` capability across both
 * cold-start detail projection (`history.ts`) and execution (`commands.ts`).
 */
export function createForkCapability({
  options,
  executable,
  env,
  isClosed,
  runReadOnlyRpc,
}: ForkCapabilityDeps) {
  let cached: boolean | undefined =
    options.rpc?.supportsFork !== undefined ? options.rpc.supportsFork : undefined;
  let inFlight: Promise<boolean> | undefined;

  function record(rpc?: Pick<AgyRpc, 'supportsFork'>) {
    if (rpc?.supportsFork !== undefined) cached = rpc.supportsFork;
  }

  async function supportsFork(entry?: ManagedSession): Promise<boolean> {
    if (entry?.rpc?.supportsFork !== undefined) {
      cached = entry.rpc.supportsFork;
      return cached;
    }
    if (options.rpc !== undefined) return options.rpc.supportsFork !== false;
    if (cached !== undefined) return cached;
    if (isClosed()) return false;
    if (!options.connectRpc && !(await agyExecutablePresent(executable, env))) return false;
    if (!inFlight) {
      inFlight = runReadOnlyRpc(false, async (rpc) => {
        const supported = rpc.supportsFork !== false;
        cached = supported;
        return supported;
      })
        .catch((error) => {
          diagnostics.publish({
            stage: 'fork-capability',
            code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
          });
          return false;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  }

  async function canForkSession(input: {
    cwd: string;
    hasHistory: boolean;
    entry?: ManagedSession;
  }): Promise<boolean> {
    if (!input.hasHistory) return false;
    const writable = await writableDirectory(input.cwd);
    if (!writable) return false;
    return supportsFork(input.entry);
  }

  async function resolveForkDirectory(
    cwd: string,
    readOnlyMode: boolean,
  ): Promise<string | undefined> {
    return readOnlyMode ? originalDirectory(cwd) : writableDirectory(cwd);
  }

  function reset() {
    cached = options.rpc?.supportsFork !== undefined ? options.rpc.supportsFork : undefined;
    inFlight = undefined;
  }

  return { record, supportsFork, canForkSession, resolveForkDirectory, reset };
}

export type ForkCapability = ReturnType<typeof createForkCapability>;

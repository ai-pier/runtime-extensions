import type { Access } from '@ai-pier/core';
import { agyExecutableFingerprint } from './cli-presence.ts';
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

export const DEFAULT_NEGATIVE_FORK_TTL_MS = 30_000;

export interface ForkCapabilityDeps {
  options: AgyOptions;
  executable: string;
  env: NodeJS.ProcessEnv;
  isClosed: () => boolean;
  runReadOnlyRpc: RunReadOnlyRpc;
  /** Short TTL before re-probing a cached `false` fork capability (default 30s). */
  negativeTtlMs?: number;
  now?: () => number;
}

interface CachedForkSupport {
  supported: boolean;
  at: number;
  executableKey?: string;
}

/**
 * Single source of truth for Agy CLI `session/fork` capability across both
 * cold-start detail projection (`history.ts`) and execution (`commands.ts`).
 *
 * Negative results (`false`) are never cached permanently: they expire after a
 * short TTL, immediately invalidate when the underlying RPC disconnects, and
 * immediately invalidate when the on-disk `agy` executable changes `(mtimeMs, size)`.
 */
export function createForkCapability({
  options,
  executable,
  env,
  isClosed,
  runReadOnlyRpc,
  negativeTtlMs = DEFAULT_NEGATIVE_FORK_TTL_MS,
  now = Date.now,
}: ForkCapabilityDeps) {
  let cached: CachedForkSupport | undefined =
    options.rpc !== undefined
      ? { supported: options.rpc.supportsFork === true, at: now() }
      : undefined;
  let lastRpc: Pick<AgyRpc, 'supportsFork' | 'closed'> | undefined = options.rpc;
  let lastExecutableKey: string | undefined;
  let generation = 0;
  let inFlight: { key?: string; promise: Promise<boolean> } | undefined;

  function record(rpc?: Pick<AgyRpc, 'supportsFork' | 'closed'>) {
    if (!rpc) return;
    lastRpc = rpc;
    cached = {
      supported: rpc.supportsFork === true,
      at: now(),
      ...(lastExecutableKey !== undefined && { executableKey: lastExecutableKey }),
    };
  }

  async function supportsFork(entry?: ManagedSession): Promise<boolean> {
    if (entry?.rpc && entry.rpc.closed !== true) {
      record(entry.rpc);
      return entry.rpc.supportsFork === true;
    }
    if (options.rpc !== undefined) return options.rpc.supportsFork === true;
    if (isClosed()) return false;

    let executableKey: string | undefined;
    if (!options.connectRpc) {
      executableKey = await agyExecutableFingerprint(executable, env);
      if (!executableKey) {
        generation += 1;
        cached = undefined;
        lastRpc = undefined;
        lastExecutableKey = undefined;
        inFlight = undefined;
        return false;
      }
      if (cached && cached.executableKey !== executableKey) {
        cached = undefined;
        lastRpc = undefined;
      }
      lastExecutableKey = executableKey;
    }

    if (cached && !cached.supported) {
      const expired = negativeTtlMs <= 0 || now() - cached.at >= negativeTtlMs;
      if (lastRpc?.closed === true || expired) {
        cached = undefined;
        lastRpc = undefined;
      }
    }

    if (cached !== undefined) return cached.supported;

    if (!inFlight || inFlight.key !== executableKey) {
      const probeGen = ++generation;
      const probeKey = executableKey;
      const task = runReadOnlyRpc(false, async (rpc) => {
        const supported = rpc.supportsFork === true;
        if (probeGen === generation) {
          lastRpc = rpc;
          cached = {
            supported,
            at: now(),
            ...(probeKey !== undefined && { executableKey: probeKey }),
          };
        }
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
          if (inFlight?.promise === task) inFlight = undefined;
        });
      inFlight = { key: probeKey, promise: task };
    }
    return inFlight.promise;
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
    generation += 1;
    cached =
      options.rpc !== undefined
        ? { supported: options.rpc.supportsFork === true, at: now() }
        : undefined;
    lastRpc = options.rpc;
    lastExecutableKey = undefined;
    inFlight = undefined;
  }

  return { record, supportsFork, canForkSession, resolveForkDirectory, reset };
}

export type ForkCapability = ReturnType<typeof createForkCapability>;

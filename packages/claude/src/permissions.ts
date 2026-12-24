import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PierError, type PermissionMode } from '@ai-pier/core';
import {
  claudeExecutableFingerprint,
  claudeMissingCliError,
  isMissingExecutableError,
} from './executable.ts';

const options: PermissionMode[] = [
  { id: 'dontAsk', label: '自动拒绝', description: '需要授权的操作会被拒绝。' },
  {
    id: 'acceptEdits',
    label: '自动接受编辑',
    description: '自动接受文件编辑，其他需要授权的操作会被拒绝。',
  },
  { id: 'plan', label: '计划模式', description: '按原生客户端的计划模式运行。' },
  {
    id: 'bypassPermissions',
    label: '完全访问',
    description: '允许 Agent 执行操作，无需逐项授权。',
    requiresConfirmation: true,
  },
];
const run = promisify(execFile);

export interface PermissionReadOptions {
  refresh?: boolean;
}

export interface PermissionReader {
  (
    nativeIdOrOptions?: string | PermissionReadOptions,
    options?: PermissionReadOptions,
  ): Promise<PermissionMode[]>;
  supportsAllowBypass(): boolean;
}

export function createPermissionReader(
  executable: string | (() => string),
  env: NodeJS.ProcessEnv,
  defaultMode: string,
  agent = 'claude',
): PermissionReader {
  let cached: { key: string; modes: PermissionMode[]; allowBypass: boolean } | undefined;
  let inFlight:
    | { key?: string; generation: number; promise: Promise<PermissionMode[]> }
    | undefined;
  let generation = 0;
  let allowBypassSupported = false;
  const resolveTarget = () => (typeof executable === 'function' ? executable() : executable);

  const read = async (
    nativeIdOrOptions?: string | PermissionReadOptions,
    readOptions?: PermissionReadOptions,
  ): Promise<PermissionMode[]> => {
    const refresh =
      typeof nativeIdOrOptions === 'object'
        ? Boolean(nativeIdOrOptions?.refresh)
        : Boolean(readOptions?.refresh);
    const target = resolveTarget();
    const key = await claudeExecutableFingerprint(target, env);

    if (!refresh && key !== undefined && cached?.key === key) {
      allowBypassSupported = cached.allowBypass;
      return cached.modes;
    }
    if (!refresh && inFlight && inFlight.key === key) {
      return inFlight.promise;
    }

    const gen = ++generation;
    const task = run(target, ['--help'], { env, timeout: 5000 })
      .then(({ stdout }) => {
        const allowBypass = /--allow-dangerously-skip-permissions\b/.test(stdout);
        const match = /--permission-mode\s+<[^>]+>[\s\S]*?\(choices:\s*([^)]*)\)/.exec(stdout);
        if (!match)
          throw new PierError(
            'permissions_unavailable',
            '原生客户端没有提供可确认的权限模式。',
            409,
          );
        const supported = new Set([...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]));
        const modes = options
          .filter((option) => supported.has(option.id))
          .map((option) => (option.id === defaultMode ? { ...option, isDefault: true } : option));
        if (gen === generation) {
          allowBypassSupported = allowBypass;
          // Never cache empty permission lists; only persist valid results keyed by
          // the executable's (path, realpath, mtimeMs, size).
          if (key !== undefined && modes.length > 0) {
            cached = { key, modes, allowBypass };
          } else {
            cached = undefined;
          }
        }
        return modes;
      })
      .catch((error: unknown) => {
        if (gen === generation && (cached?.key !== key || refresh)) {
          cached = undefined;
          allowBypassSupported = false;
        }
        if (error instanceof PierError) throw error;
        if (isMissingExecutableError(error)) throw claudeMissingCliError(agent);
        throw new PierError('permissions_unavailable', '无法读取原生客户端的权限模式。', 502);
      })
      .finally(() => {
        if (inFlight?.promise === task) inFlight = undefined;
      });
    inFlight = { key, generation: gen, promise: task };
    return task;
  };
  return Object.assign(read, { supportsAllowBypass: () => allowBypassSupported });
}
export async function validatePermissionMode(read: () => Promise<PermissionMode[]>, mode?: string) {
  if (mode && !(await read()).some((option) => option.id === mode))
    throw new PierError('permission_mode_unavailable', '原生客户端不支持此权限模式。', 409);
}

import { constants, realpathSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { nativeIdPattern, PierError } from '@ai-pier/core';

const nonEmptyString = z.string().trim().min(1);

const dshOptionsObjectSchema = z.strictObject({
  executable: nonEmptyString.optional(),
  args: z.array(z.string()).optional(),
  profile: nonEmptyString.optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const dshOptionsSchema = dshOptionsObjectSchema.default({});

export type DshRawOptions = z.input<typeof dshOptionsObjectSchema>;
export type DshParsedOptions = z.infer<typeof dshOptionsObjectSchema>;

export interface DshAdapterOptions extends Omit<DshRawOptions, 'env'> {
  env?: Readonly<NodeJS.ProcessEnv>;
  extraEnv?: Readonly<Record<string, string>>;
  source?: string;
  /** Optional internal timeout overrides (primarily for deterministic tests). */
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  /** Optional idle timeout (ms) before reclaiming quiescent ACP subprocesses (0 disables). */
  idleTimeoutMs?: number;
}

export interface DshConfig {
  command: string;
  args: readonly string[];
  dshHome: string;
  sessionsRoot: string;
  sqlitePath: string;
  coldArchiveDir: string;
  canonicalStorageRoot: string;
  source: string;
  env: Readonly<NodeJS.ProcessEnv>;
  childEnv: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export function isValidDshNativeId(nativeId: unknown): nativeId is string {
  return typeof nativeId === 'string' && nativeIdPattern.test(nativeId);
}

export function assertValidDshNativeId(nativeId: unknown, status = 400): string {
  if (!isValidDshNativeId(nativeId)) {
    throw new PierError('invalid_native_id', '无效的 DeepSeek Harness 会话标识。', status);
  }
  return nativeId;
}

export function expandDshPath(input: string, home: string): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2));
  return input;
}

/** Canonicalize the nearest existing ancestor without creating directories or following files. */
export function canonicalizeDirectory(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    const parent = dirname(targetPath);
    if (parent === targetPath) return targetPath;
    return join(canonicalizeDirectory(parent), basename(targetPath));
  }
}

export function resolveDshHome(
  profile: string | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
  fallbackHome = homedir(),
): string {
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
  const fromProfile = profile?.trim();
  const fromEnv = env.DSH_HOME?.trim();
  const selected = fromProfile || fromEnv || join(envHome, '.dsh');
  const expanded = expandDshPath(selected, envHome);
  if (!expanded.trim()) {
    throw new PierError(
      'invalid_runtime_options',
      'DeepSeek Harness home path cannot be empty.',
      400,
    );
  }
  return resolve(expanded);
}

export function resolveDshConfig(
  input: Readonly<Record<string, unknown>>,
  hostEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): DshConfig {
  const parsed = dshOptionsSchema.safeParse(input);
  if (!parsed.success) {
    throw new PierError(
      'invalid_runtime_options',
      `Invalid DeepSeek Harness runtime options: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      400,
    );
  }
  const mergedEnv: NodeJS.ProcessEnv = { ...hostEnv, ...(parsed.data.env ?? {}) };
  const dshHome = resolveDshHome(parsed.data.profile, mergedEnv);
  const canonicalHome = canonicalizeDirectory(dshHome);
  const sessionsRoot = join(canonicalHome, 'sessions');
  const sqlitePath = join(sessionsRoot, '.segments', 'sessions.sqlite');
  const coldArchiveDir = `${sqlitePath}.cold`;
  const childEnv: NodeJS.ProcessEnv = {
    ...mergedEnv,
    DSH_HOME: canonicalHome,
  };
  return {
    command: parsed.data.executable ?? 'dsh',
    args: parsed.data.args ?? ['--profile', 'acp'],
    dshHome: canonicalHome,
    sessionsRoot,
    sqlitePath,
    coldArchiveDir,
    canonicalStorageRoot: sessionsRoot,
    source: `dsh:${sessionsRoot}`,
    env: mergedEnv,
    childEnv,
  };
}

export function cliNotInstalledError(): PierError {
  return new PierError(
    'cli_not_installed',
    '未检测到本机 DeepSeek Harness (dsh) CLI，安装后即可使用（或检查 PATH）。',
    503,
    'warning',
  );
}

/** Check whether the configured DSH executable is present and executable without launching it. */
export async function findDshExecutable(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    candidates.push(resolve(command));
  } else {
    const pathVar = env.PATH ?? env.Path ?? '';
    const extList =
      process.platform === 'win32'
        ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    for (const dir of pathVar.split(delimiter).filter(Boolean)) {
      for (const ext of extList) {
        candidates.push(
          join(
            dir,
            ext && !command.toLowerCase().endsWith(ext.toLowerCase()) ? command + ext : command,
          ),
        );
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(code)) continue;
      throw error;
    }
  }
  return undefined;
}

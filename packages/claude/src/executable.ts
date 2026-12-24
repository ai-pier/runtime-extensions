import { accessSync, constants, statSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { PierError, agentName } from '@ai-pier/core';

export const DEFAULT_CLAUDE_EXECUTABLE = 'claude';
export const CLAUDE_CLI_INSTALL_COMMAND = 'npm i -g @anthropic-ai/claude-code';

const SDK_PACKAGE_NAME = '@anthropic-ai/claude-agent-sdk';
const WINDOWS_DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];
const IGNORABLE_PROBE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP']);

export type ClaudeExecutableSource = 'explicit' | 'path' | 'sdk' | 'missing';

export interface ResolvedClaudeExecutable {
  /** Executable path or command name to invoke. */
  executable: string;
  /** Verified executable file path on disk when present; undefined when missing. */
  resolvedPath?: string;
  /** Origin of the resolved executable. */
  source: ClaudeExecutableSource;
  /** Whether a real executable file was verified on disk. */
  present: boolean;
}

export interface ResolveSdkBinaryOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  preferMusl?: boolean;
  /** Override package specifier resolution for deterministic testing. */
  resolveSpecifier?: (specifier: string) => string;
}

export interface ResolveClaudeExecutableOptions extends ResolveSdkBinaryOptions {
  env?: Readonly<NodeJS.ProcessEnv>;
  /** Override bundled SDK binary discovery for deterministic testing. */
  resolveSdkBinary?: () => string | undefined;
}

export function claudeMissingCliError(agent: string): PierError {
  const hint =
    agent === 'claude'
      ? `请运行 \`${CLAUDE_CLI_INSTALL_COMMAND}\` 安装（或检查 PATH）。`
      : '安装后即可使用（或检查 PATH）。';
  return new PierError(
    'cli_not_installed',
    `未检测到本机 ${agentName(agent)} CLI，${hint}`,
    503,
    'warning',
  );
}

export function isMissingExecutableError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : '';
}

function envValueIgnoreCase(env: Readonly<NodeJS.ProcessEnv>, key: string): string {
  const wanted = key.toLowerCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === wanted) return value ?? '';
  }
  return '';
}

function windowsPathExtensions(env: Readonly<NodeJS.ProcessEnv>): string[] {
  const extensions = envValueIgnoreCase(env, 'PATHEXT')
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith('.') ? entry : '.' + entry));
  return extensions.length ? extensions : WINDOWS_DEFAULT_PATHEXT;
}

function hasPathSeparator(command: string, win32: boolean): boolean {
  return isAbsolute(command) || command.includes('/') || (win32 && command.includes('\\'));
}

export function resolveCommandCandidates(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  win32: boolean,
): string[] {
  const pathValue = envValueIgnoreCase(env, 'PATH');
  if (!win32) {
    return hasPathSeparator(command, false)
      ? [command]
      : pathValue
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, command));
  }
  const extensions = windowsPathExtensions(env);
  const extensionSet = new Set(extensions.map((ext) => ext.toLowerCase()));
  const dot = command.lastIndexOf('.');
  const alreadyExtended = dot > 0 && extensionSet.has(command.slice(dot).toLowerCase());
  const names = alreadyExtended ? [command] : [...extensions.map((ext) => command + ext), command];
  if (hasPathSeparator(command, true)) return names;
  // Windows PATH entries are semicolon-separated even when the probe is injected on POSIX hosts.
  return pathValue
    .split(';')
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => join(dir, name)));
}

export function isExecutableFileSync(filePath: string, win32: boolean): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    accessSync(filePath, win32 ? constants.F_OK : constants.X_OK);
    return true;
  } catch (error) {
    if (IGNORABLE_PROBE_CODES.has(errorCode(error))) return false;
    throw error;
  }
}

export async function isExecutableFile(filePath: string, win32: boolean): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, win32 ? constants.F_OK : constants.X_OK);
    return true;
  } catch (error) {
    if (IGNORABLE_PROBE_CODES.has(errorCode(error))) return false;
    throw error;
  }
}

export function findExecutableOnPathSync(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  win32: boolean,
): string | undefined {
  for (const candidate of resolveCommandCandidates(command, env, win32)) {
    if (isExecutableFileSync(candidate, win32)) return candidate;
  }
  return undefined;
}

export async function findExecutableOnPath(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  win32: boolean,
): Promise<string | undefined> {
  for (const candidate of resolveCommandCandidates(command, env, win32)) {
    if (await isExecutableFile(candidate, win32)) return candidate;
  }
  return undefined;
}

/**
 * Compute a `(resolvedPath, realpath, mtimeMs, size)` cache key for an executable
 * so in-place CLI upgrades or symlink swaps immediately invalidate cached metadata.
 */
export async function claudeExecutableFingerprint(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const win32 = platform === 'win32';
  const resolved = await findExecutableOnPath(command, env, win32);
  if (!resolved) return undefined;
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return undefined;
    const real = await realpath(resolved).catch(() => resolved);
    return `${resolved}\0${real}\0${info.mtimeMs}\0${info.size}`;
  } catch (error) {
    if (IGNORABLE_PROBE_CODES.has(errorCode(error))) return undefined;
    throw error;
  }
}

function detectLinuxMusl(platform: NodeJS.Platform): boolean {
  if (platform !== 'linux' || process.platform !== 'linux') return false;
  if (typeof process.report?.getReport !== 'function') return false;
  const report = process.report.getReport();
  if (!report || typeof report !== 'object' || !('header' in report)) return false;
  const header = (report as { header?: { glibcVersionRuntime?: unknown } }).header;
  return header?.glibcVersionRuntime === undefined;
}

export function sdkBinaryPackageCandidates(
  platform: NodeJS.Platform,
  arch: string,
  preferMusl: boolean,
): readonly string[] {
  if (platform === 'android') {
    return [`${SDK_PACKAGE_NAME}-linux-${arch}-android`];
  }
  if (platform === 'linux') {
    return preferMusl
      ? [`${SDK_PACKAGE_NAME}-linux-${arch}-musl`, `${SDK_PACKAGE_NAME}-linux-${arch}`]
      : [`${SDK_PACKAGE_NAME}-linux-${arch}`, `${SDK_PACKAGE_NAME}-linux-${arch}-musl`];
  }
  return [`${SDK_PACKAGE_NAME}-${platform}-${arch}`];
}

function createSdkScopedResolver(): ((specifier: string) => string) | undefined {
  try {
    const localRequire = createRequire(import.meta.url);
    // Resolve the SDK package entry (not package.json, which is excluded by exports)
    // and create a second require scoped to the SDK package so strict pnpm layouts can
    // resolve its optionalDependencies platform binary packages.
    const sdkEntry = localRequire.resolve(SDK_PACKAGE_NAME);
    const sdkRequire = createRequire(sdkEntry);
    return (specifier: string) => sdkRequire.resolve(specifier);
  } catch {
    return undefined;
  }
}

export function resolveSdkBundledClaudeExecutable(
  options: ResolveSdkBinaryOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const win32 = platform === 'win32';
  const preferMusl = options.preferMusl ?? detectLinuxMusl(platform);
  const resolveSpecifier = options.resolveSpecifier ?? createSdkScopedResolver();
  if (!resolveSpecifier) return undefined;

  const binaryName = win32 ? 'claude.exe' : 'claude';
  for (const pkgName of sdkBinaryPackageCandidates(platform, arch, preferMusl)) {
    const candidates: string[] = [];
    try {
      candidates.push(resolveSpecifier(`${pkgName}/${binaryName}`));
    } catch {
      try {
        const pkgJsonPath = resolveSpecifier(`${pkgName}/package.json`);
        candidates.push(join(dirname(pkgJsonPath), binaryName));
      } catch {
        // Optional platform package not installed for this target.
      }
    }
    for (const candidate of candidates) {
      if (isExecutableFileSync(candidate, win32)) return candidate;
    }
  }
  return undefined;
}

/**
 * Single source of truth for locating the Claude Code CLI binary:
 * 1. Explicit non-default `executable` is honored strictly without implicit fallback.
 * 2. User-installed `claude` on PATH strictly takes precedence over any bundled binary.
 * 3. Only when PATH misses, fall back to the verified native binary bundled by
 *    `@anthropic-ai/claude-agent-sdk` for the current platform/arch/libc.
 */
export function resolveClaudeExecutable(
  explicitExecutable?: string,
  options: ResolveClaudeExecutableOptions = {},
): ResolvedClaudeExecutable {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const win32 = platform === 'win32';
  const trimmed = explicitExecutable?.trim();
  const isExplicit = Boolean(trimmed && trimmed !== DEFAULT_CLAUDE_EXECUTABLE);

  if (isExplicit && trimmed) {
    const found = findExecutableOnPathSync(trimmed, env, win32);
    return {
      executable: found ?? trimmed,
      ...(found && { resolvedPath: found }),
      source: 'explicit',
      present: Boolean(found),
    };
  }

  const fromPath = findExecutableOnPathSync(DEFAULT_CLAUDE_EXECUTABLE, env, win32);
  if (fromPath) {
    return {
      executable: fromPath,
      resolvedPath: fromPath,
      source: 'path',
      present: true,
    };
  }

  const fromSdk = options.resolveSdkBinary
    ? options.resolveSdkBinary()
    : resolveSdkBundledClaudeExecutable(options);
  if (fromSdk && isExecutableFileSync(fromSdk, win32)) {
    return {
      executable: fromSdk,
      resolvedPath: fromSdk,
      source: 'sdk',
      present: true,
    };
  }

  return {
    executable: DEFAULT_CLAUDE_EXECUTABLE,
    source: 'missing',
    present: false,
  };
}

import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

export interface ExecutableProbeOptions {
  /** Inject the target platform so Windows resolution is testable on any host. */
  platform?: NodeJS.Platform;
}

const WINDOWS_DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];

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

function resolveCommandCandidates(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  win32: boolean,
): string[] {
  const pathValue = envValueIgnoreCase(env, 'PATH');
  if (!win32) {
    return isAbsolute(command)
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
  if (isAbsolute(command)) return names;
  // Windows PATH entries are semicolon-separated even when the probe is injected.
  return pathValue
    .split(';')
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => join(dir, name)));
}

/**
 * Resolve the first runnable executable on PATH (or absolute path) and return
 * a stable `(path, realpath, mtimeMs, size)` fingerprint without spawning it.
 * Returns `undefined` when the binary is absent or not executable.
 */
export async function agyExecutableFingerprint(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  options: ExecutableProbeOptions = {},
): Promise<string | undefined> {
  const win32 = (options.platform ?? process.platform) === 'win32';
  const candidates = resolveCommandCandidates(command, env, win32);
  for (const path of candidates) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      await access(path, win32 ? constants.F_OK : constants.X_OK);
      const real = await realpath(path).catch(() => path);
      return `${path}\0${real}\0${info.mtimeMs}\0${info.size}`;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(code)) throw error;
    }
  }
  return undefined;
}

/**
 * Cheap executable presence check (PATH scan / absolute path) without spawning
 * the CLI. A missing binary is the canonical optional-capability signal.
 */
export async function agyExecutablePresent(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  options: ExecutableProbeOptions = {},
): Promise<boolean> {
  return (await agyExecutableFingerprint(command, env, options)) !== undefined;
}

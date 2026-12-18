import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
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
 * Cheap executable presence check (PATH scan / absolute path) without spawning
 * the CLI. A missing binary is the canonical optional-capability signal.
 */
export async function agyExecutablePresent(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  options: ExecutableProbeOptions = {},
): Promise<boolean> {
  const win32 = (options.platform ?? process.platform) === 'win32';
  const candidates = resolveCommandCandidates(command, env, win32);
  for (const path of candidates) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      await access(path, win32 ? constants.F_OK : constants.X_OK);
      return true;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(code)) throw error;
    }
  }
  return false;
}

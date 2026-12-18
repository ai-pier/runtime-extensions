import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * Cheap executable presence check (PATH scan / absolute path) without spawning
 * the CLI. A missing binary is the canonical optional-capability signal.
 */
export async function agyExecutablePresent(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<boolean> {
  const candidates = isAbsolute(command)
    ? [command]
    : (env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, command));
  for (const path of candidates) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      await access(path, constants.X_OK);
      return true;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(code)) throw error;
    }
  }
  return false;
}

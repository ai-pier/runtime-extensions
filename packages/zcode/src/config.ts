import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';

export const zcodeOptionsSchema = z
  .object({
    dbPath: z.string().trim().min(1).optional(),
    storageDir: z.string().trim().min(1).optional(),
    executable: z.string().trim().min(1).optional(),
  })
  .strict();
export type ZCodeOptions = z.infer<typeof zcodeOptionsSchema> & {
  env?: Readonly<NodeJS.ProcessEnv>;
};
export interface ZCodeConfig {
  dbPath: string;
  canonicalStorageRoot: string;
  source: string;
  executable?: string;
  env: Readonly<NodeJS.ProcessEnv>;
}

/** Official storage.dir is the product root, not the CLI or database directory. */
export function resolveZCodeDbPath(
  options: Pick<ZCodeOptions, 'dbPath' | 'storageDir'> = {},
  env: Readonly<NodeJS.ProcessEnv> = {},
  home = homedir(),
): string {
  const configured =
    options.dbPath ??
    (options.storageDir ? join(options.storageDir, 'cli', 'db', 'db.sqlite') : undefined) ??
    env.ZCODE_SESSION_DB_PATH ??
    env.ZCODE_SESSION_DB ??
    (env.ZCODE_STORAGE_DIR ? join(env.ZCODE_STORAGE_DIR, 'cli', 'db', 'db.sqlite') : undefined) ??
    join(home, '.zcode', 'cli', 'db', 'db.sqlite');
  const expanded = configured.startsWith('~/') ? join(home, configured.slice(2)) : configured;
  if (!expanded.trim() || !isAbsolute(expanded))
    throw new PierError('invalid_runtime_options', 'ZCode storage must be an absolute path.', 400);
  return resolve(expanded);
}

/** Canonicalize the nearest existing directory, without creating storage or following the DB. */
function canonicalDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(canonicalDirectory(parent), basename(path));
  }
}

export function resolveZCodeConfig(
  input: Readonly<Record<string, unknown>>,
  env: Readonly<NodeJS.ProcessEnv>,
): ZCodeConfig {
  const parsed = zcodeOptionsSchema.safeParse(input);
  if (!parsed.success)
    throw new PierError('invalid_runtime_options', 'Invalid ZCode runtime options.', 400);
  const dbPath = resolveZCodeDbPath(parsed.data, env);
  const canonicalStorageRoot = canonicalDirectory(dirname(dbPath));
  return {
    dbPath,
    canonicalStorageRoot,
    source: join(canonicalStorageRoot, basename(dbPath)),
    executable: parsed.data.executable,
    env,
  };
}

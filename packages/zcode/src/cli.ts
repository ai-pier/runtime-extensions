import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';

const run = promisify(execFile);
export const supportedZCodeVersions = ['3.14.3', '4.2.0'] as const;
export type ZCodeVersion = (typeof supportedZCodeVersions)[number];
export interface ZCodeExecutable {
  executable: string;
  version: ZCodeVersion;
  packaging: 'node-bundle' | 'sea';
}

/** Bare semver is necessary, but never sufficient evidence of the product identity. */
export function parseZCodeVersion(output: string): ZCodeVersion {
  const version = output.trim();
  if (!supportedZCodeVersions.some((candidate) => candidate === version))
    throw new PierError('executable_unsupported', 'Unsupported ZCode version.', 503);
  return version as ZCodeVersion;
}

const doctorSchema = z.object({
  cli: z.object({
    name: z.literal('zcode'),
    processName: z.literal('zcode-cli'),
    version: z.string(),
  }),
  runtime: z.object({ sea: z.boolean(), platform: z.string(), node: z.string() }),
  packaging: z.object({ default: z.literal('node-bundle'), sea: z.literal('optional') }),
});

/** Pure public doctor identity validation. A different same-named program fails closed. */
export function validateZCodeIdentity(
  doctor: unknown,
  versionOutput: string,
): {
  version: ZCodeVersion;
  packaging: ZCodeExecutable['packaging'];
} {
  const parsed = doctorSchema.safeParse(doctor);
  if (!parsed.success)
    throw new PierError('executable_unsupported', 'Executable is not the official ZCode CLI.', 503);
  const version = parseZCodeVersion(versionOutput);
  if (parsed.data.cli.version !== version)
    throw new PierError('executable_unsupported', 'ZCode doctor/version identity mismatch.', 503);
  return { version, packaging: parsed.data.runtime.sea ? 'sea' : 'node-bundle' };
}

function unavailable(): never {
  throw new PierError('executable_unavailable', 'Official ZCode executable is unavailable.', 503);
}

/** Presence-only PATH/absolute lookup for catalog warnings; no version/doctor probe. */
export async function findZCodeExecutable(
  options: { executable?: string; env?: Readonly<NodeJS.ProcessEnv> } = {},
): Promise<string | undefined> {
  try {
    return await candidate(options.executable ?? 'zcode', options.env ?? {});
  } catch (error) {
    if (error instanceof PierError && error.code === 'executable_unavailable') return undefined;
    throw error;
  }
}

async function candidate(executable: string, env: Readonly<NodeJS.ProcessEnv>): Promise<string> {
  if (!['zcode', 'zcode.exe', 'zcode.cjs'].includes(basename(executable).toLowerCase()))
    throw new PierError(
      'executable_unsupported',
      'Only the official zcode launcher is allowed.',
      503,
    );
  const paths = isAbsolute(executable)
    ? [executable]
    : (env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, executable));
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      await access(path, constants.X_OK);
      return await realpath(path);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        !['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))
      )
        throw error;
    }
  }
  return unavailable();
}

/** Never installs, logs in, starts a model, or probes another CLI. Storage is isolated. */
export async function detectZCodeExecutable(
  options: {
    executable?: string;
    env?: Readonly<NodeJS.ProcessEnv>;
  } = {},
): Promise<ZCodeExecutable> {
  const env = options.env ?? {};
  const executable = await candidate(options.executable ?? 'zcode', env);
  const directory = await mkdtemp(join(tmpdir(), 'zcode-probe-'));
  try {
    const isolatedEnv = {
      ...env,
      HOME: directory,
      USERPROFILE: directory,
      ZCODE_STORAGE_DIR: directory,
      ZCODE_SESSION_DB_PATH: join(directory, 'cli', 'db', 'db.sqlite'),
      ZCODE_SESSION_DB: join(directory, 'cli', 'db', 'db.sqlite'),
    };
    const settings = { env: isolatedEnv, cwd: directory, timeout: 5000, maxBuffer: 64 * 1024 };
    const version = await run(executable, ['--version'], settings);
    const doctor = await run(executable, ['doctor', '--json'], settings);
    let value: unknown;
    try {
      value = JSON.parse(doctor.stdout);
    } catch (error) {
      throw new PierError(
        'executable_unsupported',
        `Invalid ZCode doctor record: ${error instanceof Error ? error.name : 'invalid JSON'}.`,
        503,
      );
    }
    return { executable, ...validateZCodeIdentity(value, version.stdout) };
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw new PierError('executable_unsupported', 'Official ZCode identity probe failed.', 503);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

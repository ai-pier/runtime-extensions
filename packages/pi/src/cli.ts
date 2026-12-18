import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';

export const piPackageName = '@earendil-works/pi-coding-agent';
export const minimumPiVersion = '1.10.0';
const execute = promisify(execFile);
const manifestSchema = z.object({
  name: z.literal(piPackageName),
  version: z.string(),
  bin: z.object({ pi: z.string().min(1) }),
});

export interface PiCliOptions {
  executable?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  cwd?: string;
  /** Enables deterministic shim-resolution tests; does not change the host OS. */
  platform?: NodeJS.Platform;
}

export interface PiLaunch {
  /** Always the current Node executable, never an untrusted shell/shim. */
  command: string;
  args: readonly string[];
  executable: string;
  entry: string;
  packageDir: string;
  version: string;
}

/** Native RPC agent_settled is required. Preview versions are not certified. */
export function validatePiVersion(input: string): string {
  const version = input.trim();
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version);
  if (!match) throw new PierError('pi_version_invalid', 'Pi must report a stable numeric version.');
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    major < 1 ||
    (major === 1 && minor < 10)
  ) {
    throw new PierError(
      'pi_version_unsupported',
      `Pi ${minimumPiVersion} or newer is required.`,
      409,
    );
  }
  return version;
}

function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function findExecutable(options: PiCliOptions): Promise<string> {
  const requested = options.executable ?? 'pi';
  if (!requested || requested.includes('\0'))
    throw new PierError('pi_executable_invalid', 'Invalid Pi executable.');
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const hasDirectory = isAbsolute(requested) || requested.includes('/') || requested.includes('\\');
  const paths = hasDirectory
    ? [resolve(cwd, requested)]
    : (env.PATH ?? env.Path ?? '')
        .split(platform === 'win32' ? ';' : delimiter)
        .filter(Boolean)
        .map((folder) => join(folder, requested));
  const extensions =
    platform === 'win32' && !/\.[^/\\]+$/.test(requested) ? ['', '.cmd', '.exe', '.ps1'] : [''];
  for (const path of paths) {
    for (const extension of extensions) {
      const candidate = path + extension;
      try {
        const info = await stat(candidate);
        if (!info.isFile()) continue;
        await access(candidate, platform === 'win32' ? constants.R_OK : constants.X_OK);
        return candidate;
      } catch (error) {
        if (missing(error)) continue;
        throw new PierError(
          'pi_executable_unreadable',
          `Cannot inspect Pi executable: ${candidate}`,
          503,
        );
      }
    }
  }
  throw new PierError('pi_not_installed', `Pi executable not found: ${requested}`, 503);
}

/** Presence-only lookup for catalog warnings; never validates identity or version. */
export async function findPiExecutable(options: PiCliOptions = {}): Promise<string | undefined> {
  try {
    return await findExecutable(options);
  } catch (error) {
    if (error instanceof PierError && error.code === 'pi_not_installed') return undefined;
    throw error;
  }
}

async function packageLaunch(entry: string, executable: string): Promise<PiLaunch> {
  const canonicalEntry = await realpath(entry);
  let folder = dirname(canonicalEntry);
  // Official package entry is at most a few levels below its manifest. Never scan HOME.
  for (let depth = 0; depth < 6; depth++) {
    let text: string;
    try {
      text = await readFile(join(folder, 'package.json'), 'utf8');
    } catch (error) {
      if (!missing(error))
        throw new PierError(
          'pi_identity_unreadable',
          'Cannot inspect the Pi package manifest.',
          503,
        );
      const parent = dirname(folder);
      if (parent === folder) break;
      folder = parent;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new PierError(
        'pi_identity_invalid',
        `Invalid Pi package manifest: ${error instanceof Error ? error.message : String(error)}`,
        409,
      );
    }
    const result = manifestSchema.safeParse(parsed);
    if (!result.success)
      throw new PierError(
        'pi_identity_invalid',
        `The executable is not the official ${piPackageName} package.`,
        409,
      );
    const expectedEntry = await realpath(resolve(folder, result.data.bin.pi));
    if (expectedEntry !== canonicalEntry)
      throw new PierError(
        'pi_identity_invalid',
        'Executable does not match the official Pi bin entry.',
        409,
      );
    return {
      command: process.execPath,
      args: [canonicalEntry],
      executable,
      entry: canonicalEntry,
      packageDir: folder,
      version: validatePiVersion(result.data.version),
    };
  }
  throw new PierError(
    'pi_identity_invalid',
    `Cannot verify ${piPackageName} identity for this executable.`,
    409,
  );
}

/** Read-only discovery. No installs, login, global changes, or shim execution. */
export async function resolvePiLaunch(options: PiCliOptions = {}): Promise<PiLaunch> {
  const executable = await findExecutable(options);
  const extension = /\.(cmd|ps1)$/i.exec(executable);
  if (!extension) return packageLaunch(executable, executable);
  const folder = dirname(executable);
  const packageDir = join(folder, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const text = (await readFile(executable, 'utf8')).replaceAll('\\', '/');
  // npm shims contain this exact relative package target; do not parse or run shell code.
  if (!text.includes('/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')) {
    throw new PierError(
      'pi_identity_invalid',
      'The Pi shim does not target the official package.',
      409,
    );
  }
  return packageLaunch(join(packageDir, 'dist', 'bundle', 'cli.js'), executable);
}

/** Verify both manifest identity and the selected executable's actual version. */
export async function probePiCli(options: PiCliOptions = {}): Promise<PiLaunch> {
  const launch = await resolvePiLaunch(options);
  let stdout: string;
  try {
    ({ stdout } = await execute(launch.command, [...launch.args, '--version'], {
      cwd: options.cwd,
      env: options.env,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }));
  } catch (error) {
    throw new PierError(
      'pi_probe_failed',
      `Pi version probe failed: ${error instanceof Error ? error.message : String(error)}`,
      503,
    );
  }
  const version = validatePiVersion(stdout);
  if (version !== launch.version)
    throw new PierError('pi_identity_invalid', 'Pi executable and package versions disagree.', 409);
  return launch;
}

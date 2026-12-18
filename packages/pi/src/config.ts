import { realpathSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { z } from 'zod';

const pathOption = z.string().trim().min(1).optional();
const optionsSchema = z
  .object({
    agentDir: pathOption,
    sessionDir: pathOption,
    executable: pathOption,
  })
  .strict();

export interface PiPaths {
  agentDir: string;
  sessionDir: string;
}

/** Preserve canonical identity even before a configured directory is created. */
export function canonicalPiPath(input: string): string {
  const absolute = resolve(input);
  if (existsSync(absolute)) return realpathSync.native(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(canonicalPiPath(parent), basename(absolute));
}

export function parsePiOptions(options: Readonly<Record<string, unknown>>) {
  return optionsSchema.parse(options);
}

export function resolvePiPaths(
  options: {
    agentDir?: string;
    sessionDir?: string;
    env?: Readonly<NodeJS.ProcessEnv>;
  } = {},
): PiPaths {
  const env = options.env ?? process.env;
  const agentDir = canonicalPiPath(
    options.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'),
  );
  const sessionDir = canonicalPiPath(
    options.sessionDir ?? env.PI_CODING_AGENT_SESSION_DIR ?? join(agentDir, 'sessions'),
  );
  return { agentDir, sessionDir };
}

export function isPiAbsolutePath(path: string): boolean {
  return isAbsolute(path) || win32.isAbsolute(path);
}

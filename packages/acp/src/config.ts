import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentIdPattern } from '@ai-pier/core';
import { sourcePath } from '@ai-pier/core/local';
import { z } from 'zod';

const presets = {
  gemini: { id: 'acp-gemini', label: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
  opencode: { id: 'acp-opencode', label: 'OpenCode', command: 'opencode', args: ['acp'] },
};
const nonempty = z.string().trim().min(1);
const optionsSchema = z.strictObject({
  preset: z.enum(['gemini', 'opencode']).optional(),
  id: z.string().regex(agentIdPattern).optional(),
  label: nonempty.max(80).optional(),
  command: nonempty.optional(),
  args: z.array(z.string()).optional(),
  profile: nonempty.optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export function parseAcpOptions(input: Readonly<Record<string, unknown>>) {
  const options = optionsSchema.parse(input);
  const preset = options.preset && presets[options.preset];
  const id = options.id ?? preset?.id;
  const command = options.command ?? preset?.command;
  if (!id || !command) throw new Error('Custom ACP agents require id and command.');
  return {
    ...options,
    id,
    label: options.label ?? preset?.label ?? id,
    command,
    args: options.args ?? preset?.args ?? [],
  };
}

export function resolveAcpConfig(
  input: Readonly<Record<string, unknown>>,
  host: NodeJS.ProcessEnv,
) {
  const options = parseAcpOptions(input);
  const env = { ...host };
  const profile = options.profile && sourcePath(resolve(options.profile));
  if (profile) {
    env.XDG_CONFIG_HOME = join(profile, 'config');
    env.XDG_DATA_HOME = join(profile, 'data');
    env.XDG_STATE_HOME = join(profile, 'state');
    env.XDG_CACHE_HOME = join(profile, 'cache');
    if (options.preset === 'gemini') env.GEMINI_CLI_HOME = profile;
    else if (options.preset === 'opencode') env.OPENCODE_CONFIG_DIR = env.XDG_CONFIG_HOME;
    else env.PIER_ACP_PROFILE = profile;
  }
  Object.assign(env, options.env);
  const home = env.HOME ?? homedir();
  const path =
    profile ??
    (options.preset === 'gemini'
      ? (env.GEMINI_CLI_HOME ?? join(home, '.gemini'))
      : options.preset === 'opencode'
        ? (env.OPENCODE_CONFIG_DIR ??
          join(env.XDG_DATA_HOME ?? join(home, '.local/share'), 'opencode'))
        : (env.PIER_ACP_PROFILE ?? home));
  return {
    ...options,
    env,
    source: `acp:${options.id}:${sourcePath(resolve(path))}`,
    ...(options.preset === 'opencode' && { isolateMcpByAccess: true }),
  };
}

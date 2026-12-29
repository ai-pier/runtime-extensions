import {
  runtimeProtocolVersion,
  type RuntimeContext,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { resolveDshConfig } from './config.ts';
import { createDshAdapter } from './index.ts';

export { createDshAdapter, type DshAdapter, type DshNativeSessionRef } from './index.ts';
export { findDshExecutable, resolveDshConfig, resolveDshHome } from './config.ts';

export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'dsh',
  label: 'DeepSeek Harness',
  create({ env, options, sessionMcp }: RuntimeContext) {
    const config = resolveDshConfig(options, env);
    const optionEnv =
      options.env && typeof options.env === 'object' && !Array.isArray(options.env)
        ? (options.env as Record<string, string>)
        : undefined;
    return {
      source: config.source,
      adapter: createDshAdapter({
        executable: config.command,
        args: [...config.args],
        profile: config.dshHome,
        ...(optionEnv && { extraEnv: optionEnv }),
        env,
        source: config.source,
        mcp: sessionMcp(config.source),
      }),
    };
  },
} satisfies RuntimeExtension;

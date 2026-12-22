import { homedir } from 'node:os';
import { join } from 'node:path';
import { sourcePath } from '@ai-pier/core/local';
import {
  runtimeProtocolVersion,
  runtimeStringOptions,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { createAgyAdapter } from './index.ts';

export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'agy',
  label: 'Agy CLI',
  create({ env, options: input, sessionMcp, quotaScope, providers }) {
    const options = runtimeStringOptions(input, ['profile', 'executable']);
    const source = sourcePath(
      String(options.profile ?? env.PIER_AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli')),
    );
    return {
      source,
      adapter: createAgyAdapter({
        profile: source,
        providers: providers?.(source),
        quotaScope: quotaScope
          ? (accountIdentity?: string) => quotaScope(source, accountIdentity)
          : undefined,
        executable: options.executable,
        env,
        mcp: sessionMcp(source),
      }),
    };
  },
} satisfies RuntimeExtension;

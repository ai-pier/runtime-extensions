import { homedir } from 'node:os';
import { join } from 'node:path';
import { sourcePath } from '@ai-pier/core/local';
import {
  runtimeProtocolVersion,
  runtimeStringOptions,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { createClaudeAdapter } from './index.ts';

export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'claude',
  label: 'Claude Code',
  create({ env, options: input, sessionMcp, providers, quotaScope }) {
    const options = runtimeStringOptions(input, ['profile', 'executable']);
    const source = sourcePath(
      String(
        options.profile ??
          env.PIER_CLAUDE_HOME ??
          env.CLAUDE_CONFIG_DIR ??
          join(homedir(), '.claude'),
      ),
    );
    return {
      source,
      adapter: createClaudeAdapter({
        profile: source,
        quotaScope: quotaScope ? () => quotaScope(source) : undefined,
        env,
        executable: options.executable,
        mcp: sessionMcp(source),
        providers: providers?.(source),
      }),
    };
  },
} satisfies RuntimeExtension;

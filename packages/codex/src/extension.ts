import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LocalQuotaScope } from '@ai-pier/core';
import { sourcePath } from '@ai-pier/core/local';
import {
  runtimeProtocolVersion,
  runtimeStringOptions,
  type RuntimeContext,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { createCodexAdapter } from './index.ts';

export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'codex',
  label: 'Codex',
  create(
    context: RuntimeContext & {
      peekQuotaScope?(source: string, accountIdentity?: string): LocalQuotaScope | undefined;
    },
  ) {
    const { env, options: input, sessionMcp, providers, quotaScope, peekQuotaScope } = context;
    const options = runtimeStringOptions(input, ['profile', 'executable', 'endpoint']);
    const source = sourcePath(
      String(options.profile ?? env.CODEX_HOME ?? join(homedir(), '.codex')),
    );
    const endpoint = options.endpoint ?? env.PIER_CODEX_ENDPOINT;
    return {
      source,
      adapter: createCodexAdapter({
        home: source,
        quotaScope: quotaScope ? (identity) => quotaScope(source, identity) : undefined,
        peekQuotaScope: peekQuotaScope ? (identity) => peekQuotaScope(source, identity) : undefined,
        endpoint,
        executable: options.executable,
        mcp: sessionMcp(source),
        providers: providers?.(source),
      }),
    };
  },
} satisfies RuntimeExtension;

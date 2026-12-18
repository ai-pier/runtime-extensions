import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  runtimeProtocolVersion,
  type RuntimeContext,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { createAcpAdapter } from './adapter.ts';
import { parseAcpOptions, resolveAcpConfig } from './config.ts';

export function identify(options: RuntimeContext['options']) {
  const { id, label } = parseAcpOptions(options);
  return { id, label };
}

export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'acp',
  label: 'ACP Agent',
  identify,
  async create({ options, env, stateDir, sessionMcp }: RuntimeContext & { stateDir?: string }) {
    const config = resolveAcpConfig(options, env);
    const { source } = config;
    const adapter = createAcpAdapter({
      ...config,
      stateDir:
        stateDir ??
        env.PIER_STATE_DIR ??
        join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local/state'), 'ai-pier'),
      mcp: sessionMcp(source),
    });
    // A configured CLI may be offline at startup. The next operation reconnects and reports errors.
    await adapter.permissionModes!().catch(() => undefined);
    return { adapter, source };
  },
} satisfies RuntimeExtension & { identify: typeof identify };

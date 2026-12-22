import { homedir } from 'node:os';
import { join } from 'node:path';
import { sourcePath } from '@ai-pier/core/local';
import {
  runtimeProtocolVersion,
  runtimeStringOptions,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import { createAgyAppAdapter } from './app.ts';

export default {
  protocolVersion: runtimeProtocolVersion,
  id: 'agy-app',
  label: 'Agy App',
  create({ env, options: input, quotaScope, providers }) {
    const options = runtimeStringOptions(input, [
      'profile',
      'bridgeSocket',
      'sidecarId',
      'executable',
    ]);
    const source = sourcePath(
      String(options.profile ?? env.PIER_AGY_APP_HOME ?? join(homedir(), '.gemini', 'antigravity')),
    );
    return {
      source,
      adapter: createAgyAppAdapter({
        profile: source,
        env,
        ...(providers && { providers: providers(source) }),
        ...(options.bridgeSocket && { bridgeSocket: String(options.bridgeSocket) }),
        ...(options.sidecarId && { sidecarId: String(options.sidecarId) }),
        ...(options.executable && { executable: String(options.executable) }),
        ...(quotaScope && {
          quotaScope: (accountIdentity?: string) => quotaScope(source, accountIdentity),
        }),
      }),
    };
  },
} satisfies RuntimeExtension;

import type { RuntimeExtension } from '@ai-pier/core/runtime';
import { resolveZCodeConfig } from './config.ts';
import { createZCodeAdapter } from './index.ts';

export { createZCodeAdapter } from './index.ts';
export { detectZCodeExecutable, parseZCodeVersion, validateZCodeIdentity } from './cli.ts';

export default {
  protocolVersion: 1,
  hosting: 'broker' as const,
  id: 'zcode',
  label: 'ZCode',
  create({ env, options }) {
    const config = resolveZCodeConfig(options, env);
    return {
      source: config.source,
      adapter: createZCodeAdapter({ ...options, env }),
    };
  },
} satisfies RuntimeExtension;

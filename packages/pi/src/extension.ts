import { sourcePath } from '@ai-pier/core/local';
import { runtimeProtocolVersion, type RuntimeExtension } from '@ai-pier/core/runtime';
import { parsePiOptions, resolvePiPaths } from './config.ts';
import { createPiAdapter } from './index.ts';
export { createPiAdapter, type PiAdapter, type PiOptions } from './index.ts';
export { probePiCli, validatePiVersion, resolvePiLaunch } from './cli.ts';
export default {
  protocolVersion: runtimeProtocolVersion,
  hosting: 'broker' as const,
  id: 'pi',
  label: 'Pi',
  create(context) {
    if (!context.stateDir)
      throw new Error(
        'Pi runtime requires context.stateDir for durable session locators and ownership.',
      );
    const options = parsePiOptions(context.options);
    const paths = resolvePiPaths({ ...options, env: context.env });
    return {
      source: sourcePath(paths.sessionDir),
      adapter: createPiAdapter({
        ...options,
        ...paths,
        stateDir: context.stateDir,
        env: context.env,
      }),
    };
  },
} satisfies RuntimeExtension;

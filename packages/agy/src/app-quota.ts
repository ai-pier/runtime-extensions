import type { LocalQuotaScope } from '@ai-pier/core';
import { createAgyCliQuota, type AgyQuotaCommand } from './cli-quota.ts';

export interface AgyAppQuotaHooks {
  /** Host-owned scope for the agy-app source; keeps app and CLI accounts isolated by source. */
  quotaScope?: () => LocalQuotaScope;
  quotaCommand?: AgyQuotaCommand;
  quotaModelGroups?: Readonly<Record<string, readonly string[]>>;
}

export interface AgyAppQuotaOptions extends AgyAppQuotaHooks {
  profile: string;
  executable: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The desktop app and the CLI share the official Antigravity login, so the same
 * zero-turn `agy usage --json` fact backs app quota. The host scope is still
 * bound to the app source to preserve per-source account isolation.
 */
export function createAgyAppQuota(options: AgyAppQuotaOptions) {
  const quota = createAgyCliQuota({
    profile: options.profile,
    executable: options.executable,
    env: options.env,
    scope: options.quotaScope,
    ...(options.quotaCommand && { execute: options.quotaCommand }),
    ...(options.quotaModelGroups && { modelGroups: options.quotaModelGroups }),
  });
  return {
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
  };
}

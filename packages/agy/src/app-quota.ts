import type { LocalQuotaScope, ReplyModel } from '@ai-pier/core';
import { createAgyCliQuota, type AgyQuotaCommand } from './cli-quota.ts';
import { resolveAgyQuotaIdentity } from './quota-identity.ts';

export interface AgyAppQuotaHooks {
  /** Host-owned scope for the agy-app source; merges with CLI only when host verifies identical account digest. */
  quotaScope?: (accountIdentity?: string) => LocalQuotaScope;
  quotaCommand?: AgyQuotaCommand;
  quotaModelGroups?: Readonly<Record<string, readonly string[]>>;
}

export interface AgyAppQuotaOptions extends AgyAppQuotaHooks {
  profile: string;
  executable: string;
  env?: NodeJS.ProcessEnv;
  resolveModels?: () => Promise<readonly ReplyModel[] | undefined>;
}

/**
 * The desktop app and the CLI share the official Antigravity login, so the same
 * zero-turn `agy usage --json` fact backs app quota. Account identity is proven
 * locally from the unified OAuth file and hashed by the host store.
 */
export function createAgyAppQuota(options: AgyAppQuotaOptions) {
  const quota = createAgyCliQuota({
    profile: options.profile,
    executable: options.executable,
    env: options.env,
    label: 'Agy App',
    scope: options.quotaScope,
    accountIdentity: () =>
      resolveAgyQuotaIdentity({ profile: options.profile, kind: 'app', env: options.env }),
    ...(options.quotaCommand && { execute: options.quotaCommand }),
    ...(options.quotaModelGroups && { modelGroups: options.quotaModelGroups }),
    ...(options.resolveModels && { resolveModels: options.resolveModels }),
  });
  return {
    quotaCapabilities: quota.capabilities,
    quotaScope: async () => quota.scope(),
    readQuota: quota.read,
    verifiedUnifiedScope: quota.verifiedUnifiedScope,
    annotateCatalog: quota.annotateCatalog,
  };
}

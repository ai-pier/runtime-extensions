import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { LocalQuotaScope, LocalSessionQuotaAttribution } from '@ai-pier/core';
const accountProjection = z.object({
  apiProvider: z.string().min(1).max(128).optional(),
  subscriptionType: z.string().min(1).max(128).optional(),
});
export interface ClaudeQuotaAccount {
  apiProvider?: string;
  subscriptionType?: string;
}
/** Accept the official Query.accountInfo result, retaining only non-sensitive categories.
 * This module never starts a Query/turn or retains email, organization, credentials. */
export function projectClaudeAccountInfo(raw: unknown): ClaudeQuotaAccount {
  return accountProjection.parse(raw);
}
export function claudeQuotaAttribution(
  assigned: string | undefined,
  account: ClaudeQuotaAccount | undefined,
  scope: LocalQuotaScope | undefined,
  observedAt = new Date().toISOString(),
): LocalSessionQuotaAttribution {
  if (assigned && assigned !== 'native')
    return { channel: 'provider', providerId: assigned, observedAt };
  if (account?.apiProvider && account.apiProvider !== 'firstParty')
    return assigned === 'native'
      ? { channel: 'unknown', reason: 'conflict', observedAt }
      : { channel: 'external-gateway', reason: 'source-provider', observedAt };
  if (account?.apiProvider === 'firstParty' && assigned === 'native') {
    const nativeMode = account.subscriptionType ? 'subscription' : 'unknown';
    return {
      channel: 'native',
      nativeMode,
      observedAt,
      ...(nativeMode === 'subscription' && scope ? { scope } : {}),
    };
  }
  return assigned === 'native'
    ? { channel: 'native', nativeMode: 'unknown', observedAt }
    : { channel: 'unknown', reason: 'missing-provenance', observedAt };
}

/** Reuse the supported SDK initialization lifecycle already used by the model picker.
 * AccountInfo is initialization metadata: no user prompt, persisted session or usage RPC. */
export function createClaudeQuotaAccountReader(
  executable: string | (() => string),
  env: NodeJS.ProcessEnv,
) {
  const readers = new Map<string, { expiresAt: number; value: Promise<ClaudeQuotaAccount> }>();
  const resolveTarget = () => (typeof executable === 'function' ? executable() : executable);
  return (cwd: string): Promise<ClaudeQuotaAccount> => {
    const before = readers.get(cwd);
    if (before && before.expiresAt > Date.now()) return before.value;
    const read = readClaudeQuotaAccount(resolveTarget(), env, cwd);
    readers.set(cwd, { expiresAt: Date.now() + 60000, value: read });
    void read.catch(() => {
      if (readers.get(cwd)?.value === read) readers.delete(cwd);
    });
    if (readers.size > 32) readers.delete(readers.keys().next().value!);
    return read;
  };
}

async function readClaudeQuotaAccount(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<ClaudeQuotaAccount> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 10000);
  let native: ReturnType<typeof query> | undefined;
  try {
    const prompt = {
      async *[Symbol.asyncIterator]() {
        if (!abortController.signal.aborted)
          await new Promise<void>((resolve) =>
            abortController.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
      },
    };
    native = query({
      prompt,
      options: {
        cwd,
        env,
        pathToClaudeCodeExecutable: executable,
        abortController,
        persistSession: false,
        strictMcpConfig: true,
        mcpServers: {},
        mcpServersDelivery: 'argv',
        tools: [],
        settings: { disableAllHooks: true },
        settingSources: ['user', 'project', 'local'],
      },
    });
    const raw = await native.accountInfo();
    // Old official versions may not include account metadata in initialization.
    return raw === undefined ? {} : projectClaudeAccountInfo(raw);
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    native?.close();
  }
}

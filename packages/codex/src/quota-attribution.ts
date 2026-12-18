import type { LocalQuotaScope, LocalSessionQuotaAttribution } from '@ai-pier/core';
import { z } from 'zod';
import type { CodexRpc } from './transport.ts';
import { quotaAccountSchema, quotaConfigSchema } from './quota-schema.ts';

const metadata = z.object({
  thread: z.object({
    modelProvider: z.string().min(1).max(256),
    model: z.string().min(1).max(256).nullish(),
  }),
});
/** This reader never uses readRpcFor: a proxy failure must not open native control. */
export async function codexQuotaAttribution(
  nativeId: string,
  assigned: string | undefined,
  open: () => Promise<CodexRpc>,
  scope: () => LocalQuotaScope | undefined,
): Promise<LocalSessionQuotaAttribution> {
  const observedAt = new Date().toISOString();
  if (assigned && assigned !== 'native')
    return { channel: 'provider', providerId: assigned, observedAt };
  const rpc = await open();
  const thread = metadata.parse(
    await rpc.request('thread/read', { threadId: nativeId, includeTurns: false }),
  ).thread;
  const model = thread.model
    ? { id: thread.model, basis: 'selected' as const, observedAt }
    : undefined;
  if (thread.modelProvider !== 'openai') {
    return assigned === 'native'
      ? { channel: 'unknown', reason: 'conflict', observedAt, model }
      : { channel: 'external-gateway', reason: 'source-provider', observedAt, model };
  }
  const config = quotaConfigSchema.parse(await rpc.request('config/read', {}));
  if (config.config.model_provider !== thread.modelProvider)
    return { channel: 'unknown', reason: 'conflict', observedAt, model };
  const account = quotaAccountSchema.parse(await rpc.request('account/read', {})).account;
  if (!account) return { channel: 'native', nativeMode: 'unknown', observedAt, model };
  const nativeMode = account.type === 'chatgpt' ? 'subscription' : 'api-key';
  return {
    channel: 'native',
    nativeMode,
    observedAt,
    model,
    ...(nativeMode === 'subscription' && scope() ? { scope: scope() } : {}),
  };
}

export interface RolloutQuotaProvenance {
  modelProvider: string;
  accountGeneration?: string;
}
/** Provider is updated at every session_meta, not chosen once for an entire file. */
export function rolloutProvenance(
  row: unknown,
  previous?: RolloutQuotaProvenance,
  verifiedAccountGeneration?: string,
): RolloutQuotaProvenance | undefined {
  const frame = z.object({ type: z.string(), payload: z.unknown() }).safeParse(row);
  if (!frame.success || frame.data.type !== 'session_meta') return previous;
  const header = z.object({ model_provider: z.string().min(1) }).safeParse(frame.data.payload);
  return header.success
    ? {
        modelProvider: header.data.model_provider,
        accountGeneration: verifiedAccountGeneration,
      }
    : undefined;
}

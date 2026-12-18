import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaWindow,
} from '@ai-pier/core';
import { projectClaudeAccountInfo, type ClaudeQuotaAccount } from './quota-attribution.ts';
const status = z.enum(['allowed', 'allowed_warning', 'rejected']);
export const claudeRateLimitEventSchema = z.object({
  type: z.literal('rate_limit_event'),
  uuid: z.string().min(1).max(256),
  session_id: z.string().min(1).max(256),
  rate_limit_info: z.object({
    status,
    resetsAt: z.number().finite().nonnegative().optional(),
    rateLimitType: z
      .enum([
        'five_hour',
        'seven_day',
        'seven_day_opus',
        'seven_day_sonnet',
        'seven_day_overage_included',
        'overage',
      ])
      .optional(),
    utilization: z.number().finite().nonnegative().optional(),
    overageStatus: status.optional(),
    overageResetsAt: z.number().finite().nonnegative().optional(),
    overageDisabledReason: z
      .enum([
        'overage_not_provisioned',
        'org_level_disabled',
        'org_level_disabled_until',
        'out_of_credits',
        'seat_tier_level_disabled',
        'member_level_disabled',
        'seat_tier_zero_credit_limit',
        'group_zero_credit_limit',
        'member_zero_credit_limit',
        'org_service_level_disabled',
        'no_limits_configured',
        'fetch_error',
        'unknown',
      ])
      .optional(),
    isUsingOverage: z.boolean().optional(),
    overageInUse: z.boolean().optional(),
    overageEnabled: z.boolean().optional(),
    surpassedThreshold: z.number().finite().optional(),
    limitScope: z.enum(['service', 'channel', 'group_pool']).optional(),
    errorCode: z.literal('credits_required').optional(),
    canUserPurchaseCredits: z.boolean().optional(),
    hasChargeableSavedPaymentMethod: z.boolean().optional(),
  }),
});
/** Formal event units are not documented for this SDK version. Keep real status;
 * never guess numeric utilization or reset units and never enable experimental get_usage. */
export function normalizeClaudeQuotaEvent(
  raw: unknown,
  scope: LocalQuotaScope,
  observedAt: string,
): LocalQuotaSnapshot {
  const event = claudeRateLimitEventSchema.parse(raw);
  const info = event.rate_limit_info;
  const id = info.rateLimitType ?? 'unknown';
  const window: QuotaWindow = {
    id,
    label: id,
    observedAt,
    source: 'event',
    metric: { kind: 'unknown' },
    modelMatch:
      id === 'five_hour' || id === 'seven_day'
        ? { kind: 'all' }
        : id === 'seven_day_opus'
          ? { kind: 'group', groupId: 'opus' }
          : id === 'seven_day_sonnet'
            ? { kind: 'group', groupId: 'sonnet' }
            : { kind: 'unknown' },
    ...(id === 'five_hour'
      ? { windowSeconds: 18000 }
      : id.startsWith('seven_day')
        ? { windowSeconds: 604800 }
        : {}),
    state:
      info.status === 'allowed'
        ? 'allowed'
        : info.status === 'allowed_warning'
          ? 'warning'
          : 'exhausted',
  };
  return {
    version: 1,
    scope,
    label: 'Claude Code',
    observedAt,
    completeness: 'partial',
    windows: [window],
  };
}
export function createClaudeQuotaEvents(
  resolveScope?: () => LocalQuotaScope,
  accountInfo?: (cwd?: string) => Promise<unknown>,
) {
  const accounts = new Map<string, ClaudeQuotaAccount>();
  const sessions = new Map<string, { account: ClaudeQuotaAccount; scope?: LocalQuotaScope }>();
  const pending = new Map<string, Promise<ClaudeQuotaAccount | undefined>>();
  const observedScopes = new Map<string, LocalQuotaScope>();
  let snapshot: LocalQuotaSnapshot | undefined;
  let eventFailure = false;
  async function readAccount(cwd = '', nativeId?: string) {
    let operation = pending.get(cwd);
    if (!operation) {
      operation = (async () => {
        if (!accountInfo) return accounts.get(cwd);
        try {
          const next = projectClaudeAccountInfo(await accountInfo(cwd));
          const before = accounts.get(cwd);
          if (
            before &&
            (before.apiProvider !== next.apiProvider ||
              before.subscriptionType !== next.subscriptionType)
          ) {
            for (const [id, entry] of sessions)
              if (entry.account === before) {
                sessions.delete(id);
                observedScopes.delete(id);
              }
            snapshot = undefined;
          }
          accounts.set(cwd, next);
          return next;
        } catch (error) {
          accounts.delete(cwd);
          channel('ai-pier.claude.quota').publish({
            code: error instanceof z.ZodError ? 'protocol-error' : 'account-info-unavailable',
          });
          return undefined;
        }
      })();
      pending.set(cwd, operation);
    }
    try {
      const account = await operation;
      if (nativeId) {
        sessions.delete(nativeId);
        if (account) sessions.set(nativeId, { account, scope: resolveScope?.() });
        if (sessions.size > 128) sessions.delete(sessions.keys().next().value!);
      }
      return account;
    } finally {
      if (pending.get(cwd) === operation) pending.delete(cwd);
    }
  }
  return {
    capabilities: { active: 'unsupported' as const, passive: true },
    scope: () => {
      const current = resolveScope?.();
      return snapshot &&
        current &&
        current.quotaScopeId === snapshot.scope.quotaScopeId &&
        current.accountGeneration === snapshot.scope.accountGeneration
        ? snapshot.scope
        : undefined;
    },
    sessionScope: (nativeId: string) => observedScopes.get(nativeId),
    account: readAccount,
    ingest(raw: unknown, nativeId: string, providerId: string) {
      const row = z.object({ type: z.string() }).safeParse(raw);
      if (!row.success || row.data.type !== 'rate_limit_event') return;
      const provenance = sessions.get(nativeId);
      const account = provenance?.account;
      if (
        providerId !== 'native' ||
        account?.apiProvider !== 'firstParty' ||
        !account.subscriptionType ||
        !resolveScope
      )
        return;
      const parsed = claudeRateLimitEventSchema.safeParse(raw);
      if (!parsed.success) {
        eventFailure = true;
        channel('ai-pier.claude.quota').publish({ code: 'protocol-error' });
        return;
      }
      if (parsed.data.session_id !== nativeId) return;
      const observedAt = new Date().toISOString();
      const scope = resolveScope();
      if (
        !provenance?.scope ||
        provenance.scope.quotaScopeId !== scope.quotaScopeId ||
        provenance.scope.accountGeneration !== scope.accountGeneration
      )
        return;
      eventFailure = false;
      observedScopes.set(nativeId, scope);
      const incoming = normalizeClaudeQuotaEvent(raw, scope, observedAt);
      const merged = new Map(
        (snapshot?.scope.accountGeneration === incoming.scope.accountGeneration
          ? snapshot.windows
          : []
        ).map((window) => [window.id, window]),
      );
      for (const window of incoming.windows) merged.set(window.id, window);
      snapshot = { ...incoming, windows: [...merged.values()] };
    },
    async read(): Promise<LocalQuotaReadResult> {
      return eventFailure
        ? { kind: 'failed', code: 'protocol-error' }
        : snapshot
          ? { kind: 'available', snapshot }
          : { kind: 'unavailable', reason: 'not-observed' };
    },
  };
}

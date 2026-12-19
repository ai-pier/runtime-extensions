import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaReadOptions,
  QuotaWindow,
} from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';
import {
  meaningful,
  quotaAccountSchema,
  quotaConfigSchema,
  rateLimitsResponseSchema,
  rateLimitSnapshotSchema,
  rolloutRateLimitsSchema,
  type RateLimitSnapshot,
} from './quota-schema.ts';
import { rolloutProvenance } from './quota-attribution.ts';

function windows(
  snapshot: RateLimitSnapshot,
  observedAt: string,
  source: QuotaWindow['source'],
): QuotaWindow[] {
  const result: QuotaWindow[] = [];
  const id = snapshot.limitId ?? 'default';
  const modelMatch = snapshot.normalModelSlug
    ? { kind: 'models' as const, modelIds: [snapshot.normalModelSlug] }
    : { kind: 'unknown' as const };
  for (const position of ['primary', 'secondary'] as const) {
    const window = snapshot[position];
    if (!window) continue;
    result.push({
      id: id + ':' + position,
      label:
        (snapshot.limitName ?? id) +
        ' · ' +
        (window.windowDurationMins == null
          ? position
          : window.windowDurationMins % 1440 === 0
            ? `${window.windowDurationMins / 1440}d窗`
            : window.windowDurationMins % 60 === 0
              ? `${window.windowDurationMins / 60}h窗`
              : `${window.windowDurationMins}m窗`),
      modelMatch,
      metric: {
        kind: 'percent',
        usedPercent: window.usedPercent,
        remainingPercent: 100 - window.usedPercent,
      },
      ...(window.windowDurationMins != null
        ? { windowSeconds: window.windowDurationMins * 60 }
        : {}),
      ...(window.resetsAt != null
        ? { resetsAt: new Date(window.resetsAt * 1000).toISOString() }
        : {}),
      observedAt,
      source,
      ...(snapshot.rateLimitReachedType ? { state: 'exhausted' as const } : {}),
    });
  }
  if (snapshot.credits)
    result.push({
      id: id + ':credits',
      label: 'Credits',
      modelMatch,
      observedAt,
      source,
      metric: snapshot.credits.unlimited
        ? { kind: 'unlimited', unit: 'credits' }
        : snapshot.credits.balance != null
          ? { kind: 'amount', unit: 'credits', remaining: snapshot.credits.balance }
          : { kind: 'unknown' },
    });
  if (snapshot.individualLimit) {
    const spend = snapshot.individualLimit;
    result.push({
      id: id + ':spend',
      label: 'Spend control',
      modelMatch,
      observedAt,
      source,
      resetsAt: new Date(spend.resetsAt * 1000).toISOString(),
      metric:
        spend.limit === 'unlimited'
          ? {
              kind: 'unlimited',
              unit: spend.unit === 'usd' ? 'currency' : 'credits',
              ...(spend.unit === 'usd' ? { currency: 'USD' } : {}),
              used: spend.used,
            }
          : {
              kind: 'amount',
              unit: spend.unit === 'usd' ? 'currency' : 'credits',
              ...(spend.unit === 'usd' ? { currency: 'USD' } : {}),
              limit: spend.limit,
              used: spend.used,
            },
    });
  }
  return result;
}
export function normalizeCodexQuota(
  raw: unknown,
  scope: LocalQuotaScope,
  observedAt: string,
): LocalQuotaSnapshot | undefined {
  const response = rateLimitsResponseSchema.parse(raw);
  const rows = new Map<string, RateLimitSnapshot>();
  if (response.rateLimits && meaningful(response.rateLimits))
    rows.set(response.rateLimits.limitId ?? 'default', response.rateLimits);
  for (const [id, row] of Object.entries(response.rateLimitsByLimitId ?? {})) {
    if (row && meaningful(row)) rows.set(id, { ...row, limitId: row.limitId ?? id });
  }
  if (!rows.size) return;
  const projected = [...rows.values()].flatMap((row) => windows(row, observedAt, 'active'));
  if (projected.length > 64) throw new Error('Quota window limit exceeded');
  const plan = response.rateLimits?.planType;
  return {
    version: 1,
    scope,
    label: 'Codex',
    observedAt,
    completeness: 'complete',
    windows: projected,
    ...(plan ? { plan: { id: plan } } : {}),
  };
}

async function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let remove = () => {};
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        remove = () => signal.removeEventListener('abort', abort);
      }),
    ]);
  } finally {
    remove();
  }
}

export function createCodexQuota(
  open: () => Promise<CodexRpc>,
  resolveScope?: (identity?: string) => LocalQuotaScope,
) {
  let baseline: LocalQuotaSnapshot | undefined;
  let verified: LocalQuotaScope | undefined;
  let accountIdentity: string | undefined;
  let watched: CodexRpc | undefined;
  let stop: (() => void) | undefined;
  let epoch = 0;
  let eventFailure = false;
  const diagnose = (code: string) =>
    channel('ai-pier.codex.quota').publish({ operationId: randomUUID(), code });
  function observe(rpc: CodexRpc) {
    if (watched === rpc) return;
    stop?.();
    watched = rpc;
    stop = rpc.observe?.((raw) => {
      const frame = z.object({ method: z.string(), params: z.unknown().optional() }).safeParse(raw);
      if (!frame.success) {
        if (raw === null) {
          verified = undefined;
          baseline = undefined;
          epoch++;
          eventFailure = false;
        }
        return;
      }
      if (frame.data.method === 'account/updated' || frame.data.method === 'account/logout') {
        verified = undefined;
        baseline = undefined;
        epoch++;
        eventFailure = false;
        return;
      }
      if (frame.data.method !== 'account/rateLimits/updated' || !verified || !baseline) return;
      const parsed = z.object({ rateLimits: rateLimitSnapshotSchema }).safeParse(frame.data.params);
      if (!parsed.success) {
        eventFailure = true;
        diagnose('protocol-error');
        return;
      }
      const snapshot = parsed.data.rateLimits;
      if (!meaningful(snapshot)) return;
      const observedAt = new Date().toISOString();
      const incoming = windows(snapshot, observedAt, 'event');
      const merged = new Map(baseline.windows.map((window) => [window.id, window]));
      for (const window of incoming) merged.set(window.id, window);
      if (merged.size > 64) {
        eventFailure = true;
        diagnose('protocol-error');
        return;
      }
      eventFailure = false;
      baseline = {
        ...baseline,
        observedAt,
        completeness: 'partial',
        windows: [...merged.values()],
        ...(snapshot.planType ? { plan: { id: snapshot.planType } } : {}),
      };
    });
  }
  return {
    capabilities: { active: 'supported' as const, passive: true },
    scope: () => {
      if (!verified || !resolveScope) return undefined;
      const current = resolveScope();
      return current.quotaScopeId === verified.quotaScopeId &&
        current.accountGeneration === verified.accountGeneration
        ? verified
        : undefined;
    },
    async read(options: QuotaReadOptions): Promise<LocalQuotaReadResult> {
      if (options.mode === 'cached')
        return eventFailure
          ? { kind: 'failed', code: 'protocol-error' }
          : baseline
            ? { kind: 'available', snapshot: baseline }
            : { kind: 'unavailable', reason: 'not-observed' };
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000);
      try {
        signal.throwIfAborted();
        const rpc = await abortable(open, signal);
        const config = quotaConfigSchema.parse(
          await abortable(() => rpc.request('config/read', {}), signal),
        );
        // Null/absent provider means the CLI built-in default (OpenAI/ChatGPT);
        // only an explicit third-party provider id leaves the subscription contract.
        const modelProvider = config.config.model_provider;
        if (modelProvider != null && modelProvider !== 'openai') {
          verified = undefined;
          baseline = undefined;
          return { kind: 'unavailable', reason: 'not-subscription' };
        }
        const account = quotaAccountSchema.parse(
          await abortable(() => rpc.request('account/read', {}), signal),
        ).account;
        if (!account || account.type !== 'chatgpt') {
          verified = undefined;
          baseline = undefined;
          return { kind: 'unavailable', reason: account ? 'not-subscription' : 'auth-required' };
        }
        observe(rpc);
        const revision = epoch;
        const raw = await abortable(
          () => rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
          signal,
        );
        const parsed = rateLimitsResponseSchema.parse(raw);
        if (!parsed.accountId || !resolveScope)
          return { kind: 'unavailable', reason: 'scope-unverified' };
        if (revision !== epoch) return { kind: 'unavailable', reason: 'scope-unverified' };
        if (accountIdentity && accountIdentity !== parsed.accountId) {
          baseline = undefined;
          verified = undefined;
        }
        accountIdentity = parsed.accountId;
        const scope = resolveScope(parsed.accountId);
        const snapshot = normalizeCodexQuota(raw, scope, new Date().toISOString());
        if (!snapshot) {
          baseline = undefined;
          verified = undefined;
          return { kind: 'unavailable', reason: 'not-observed' };
        }
        verified = scope;
        baseline = snapshot;
        eventFailure = false;
        return { kind: 'available', snapshot };
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (signal.aborted) return { kind: 'failed', code: 'timeout' };
        if (error instanceof PierError && error.code === 'quota_unsupported')
          return { kind: 'unavailable', reason: 'unsupported' };
        if (error instanceof z.ZodError) return { kind: 'failed', code: 'protocol-error' };
        const status = z
          .object({
            status: z.number().optional(),
            code: z.union([z.number(), z.string()]).optional(),
            retryAt: z.iso.datetime().optional(),
          })
          .safeParse(error);
        if (
          status.success &&
          (status.data.status === 429 ||
            status.data.code === 429 ||
            status.data.code === 'quota_rate_limited')
        )
          return { kind: 'failed', code: 'rate-limited', retryAt: status.data.retryAt };
        diagnose('upstream-error');
        return { kind: 'failed', code: 'upstream-error' };
      }
    },
    close() {
      stop?.();
      verified = undefined;
      baseline = undefined;
      epoch++;
    },
  };
}

/** Explicit history reader only; an active failure never invokes this path. */
export function projectCodexQuotaHistory(
  rows: Iterable<unknown>,
  scope: LocalQuotaScope,
  verifiedHeaders: ReadonlyMap<number, string> = new Map(),
): QuotaWindow[] {
  let provenance: ReturnType<typeof rolloutProvenance>;
  const latest = new Map<string, QuotaWindow>();
  let index = 0;
  for (const row of rows) {
    provenance = rolloutProvenance(row, provenance, verifiedHeaders.get(index++));
    if (
      provenance?.modelProvider !== 'openai' ||
      provenance.accountGeneration !== scope.accountGeneration
    )
      continue;
    const frame = z
      .object({
        type: z.literal('event_msg'),
        timestamp: z.iso.datetime({ offset: true }),
        payload: z.object({ type: z.literal('token_count'), rate_limits: rolloutRateLimitsSchema }),
      })
      .safeParse(row);
    if (!frame.success || !frame.data.payload.rate_limits) continue;
    const r = frame.data.payload.rate_limits;
    const convert = (window: typeof r.primary) =>
      window
        ? {
            usedPercent: window.used_percent,
            windowDurationMins: window.window_minutes,
            resetsAt: window.resets_at,
          }
        : window;
    const snapshot: RateLimitSnapshot = {
      limitId: r.limit_id,
      limitName: r.limit_name,
      normalModelSlug: r.normal_model_slug,
      primary: convert(r.primary),
      secondary: convert(r.secondary),
      planType: r.plan_type,
      credits: r.credits
        ? {
            hasCredits: r.credits.has_credits,
            unlimited: r.credits.unlimited,
            balance: r.credits.balance,
          }
        : r.credits,
      individualLimit: r.individual_limit
        ? {
            unit: r.individual_limit.unit,
            limit: r.individual_limit.limit,
            used: r.individual_limit.used,
            remainingPercent: r.individual_limit.remaining_percent,
            resetsAt: r.individual_limit.resets_at,
          }
        : r.individual_limit,
      rateLimitReachedType: r.rate_limit_reached_type,
      spendControlReached: r.spend_control_reached,
    };
    if (!meaningful(snapshot)) continue;
    for (const window of windows(
      snapshot,
      new Date(frame.data.timestamp).toISOString(),
      'history',
    )) {
      const old = latest.get(window.id);
      if (!old || old.observedAt < window.observedAt) latest.set(window.id, window);
    }
  }
  return [...latest.values()];
}

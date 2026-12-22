import { z } from 'zod';
import type {
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaMetric,
  QuotaModelMatch,
  QuotaWindow,
} from '@ai-pier/core';
import {
  meaningful,
  rateLimitsResponseSchema,
  rolloutRateLimitsSchema,
  type RateLimitSnapshot,
} from './quota-schema.ts';
import { rolloutProvenance } from './quota-attribution.ts';

function isGeneralCodexLimitId(limitId: string | null | undefined): boolean {
  const normalized = limitId?.trim().toLowerCase();
  return !normalized || normalized === 'codex' || normalized === 'default';
}

export function resolveCodexModelMatch(snapshot: RateLimitSnapshot): QuotaModelMatch {
  const slug = snapshot.normalModelSlug?.trim();
  if (slug) return { kind: 'models', modelIds: [slug] };
  if (isGeneralCodexLimitId(snapshot.limitId)) return { kind: 'all' };
  return { kind: 'unknown' };
}

function projectCreditsMetric(credits: NonNullable<RateLimitSnapshot['credits']>): QuotaMetric {
  if (credits.unlimited) return { kind: 'unlimited', unit: 'credits' };
  if (credits.balance != null) {
    return { kind: 'amount', unit: 'credits', remaining: credits.balance };
  }
  return { kind: 'unknown' };
}

export function projectQuotaWindows(
  snapshot: RateLimitSnapshot,
  observedAt: string,
  source: QuotaWindow['source'],
): QuotaWindow[] {
  const result: QuotaWindow[] = [];
  const id = snapshot.limitId ?? 'default';
  const modelMatch = resolveCodexModelMatch(snapshot);
  const rateLimitReached = Boolean(snapshot.rateLimitReachedType);
  const spendReached = snapshot.spendControlReached === true;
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
      ...(rateLimitReached ? { state: 'exhausted' as const } : {}),
    });
  }
  if (rateLimitReached && !snapshot.primary && !snapshot.secondary) {
    result.push({
      id: id + ':limit',
      label: (snapshot.limitName ?? id) + ' · Rate limit',
      modelMatch,
      observedAt,
      source,
      state: 'exhausted',
      metric: { kind: 'unknown' },
    });
  }
  if (snapshot.credits) {
    const creditsActive = snapshot.credits.hasCredits || snapshot.credits.unlimited;
    result.push({
      id: id + ':credits',
      label: 'Credits',
      // Optional add-on credits are never a primary per-model subscription gate.
      modelMatch: { kind: 'unknown' },
      observedAt,
      source,
      upstreamActive: creditsActive,
      metric: projectCreditsMetric(snapshot.credits),
    });
  }
  if (snapshot.individualLimit) {
    const spend = snapshot.individualLimit;
    result.push({
      id: id + ':spend',
      label: 'Spend control',
      modelMatch,
      observedAt,
      source,
      resetsAt: new Date(spend.resetsAt * 1000).toISOString(),
      ...(spendReached ? { state: 'exhausted' as const } : {}),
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
  } else if (spendReached) {
    result.push({
      id: id + ':spend',
      label: 'Spend control',
      modelMatch,
      observedAt,
      source,
      state: 'exhausted',
      metric: { kind: 'unknown' },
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
  const projected = [...rows.values()].flatMap((row) =>
    projectQuotaWindows(row, observedAt, 'active'),
  );
  if (projected.length > 64) throw new Error('Quota window limit exceeded');
  const primaryRow = response.rateLimits ?? rows.get('codex') ?? rows.get('default');
  const plan = primaryRow?.planType;
  const credits = primaryRow?.credits;
  return {
    version: 1,
    scope,
    label: 'Codex',
    observedAt,
    completeness: 'complete',
    windows: projected,
    ...(plan ? { plan: { id: plan } } : {}),
    ...(credits
      ? {
          extraUsage: {
            enabled: credits.hasCredits || credits.unlimited,
            metric: projectCreditsMetric(credits),
          },
        }
      : {}),
  };
}

export function rolloutRateLimitsToSnapshot(
  r: z.infer<typeof rolloutRateLimitsSchema>,
): RateLimitSnapshot {
  const convert = (window: typeof r.primary) =>
    window
      ? {
          usedPercent: window.used_percent,
          windowDurationMins: window.window_minutes,
          resetsAt: window.resets_at,
        }
      : window;
  return {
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
    const snapshot = rolloutRateLimitsToSnapshot(frame.data.payload.rate_limits);
    if (!meaningful(snapshot)) continue;
    for (const window of projectQuotaWindows(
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

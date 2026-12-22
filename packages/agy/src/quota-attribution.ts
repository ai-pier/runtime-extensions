import type {
  LocalQuotaScope,
  LocalSessionQuotaAttribution,
  SessionModelAttribution,
} from '@ai-pier/core';
/** A successful official CLI usage observation establishes only this CLI profile's pool.
 * Absent evidence stays unknown. */
export function agyQuotaAttribution(
  scope: LocalQuotaScope | undefined,
  model?: SessionModelAttribution,
): LocalSessionQuotaAttribution {
  const observedAt = new Date().toISOString();
  return scope
    ? {
        channel: 'native',
        nativeMode: 'subscription',
        scope,
        observedAt,
        ...(model ? { model } : {}),
      }
    : { channel: 'unknown', reason: 'missing-provenance', observedAt, ...(model ? { model } : {}) };
}
/** Desktop App sessions attribute to native Antigravity subscription only when backed by a
 * locally verified unified login scope and no external custom provider assignment. */
export function agyAppQuotaAttribution(
  scope?: LocalQuotaScope,
  model?: SessionModelAttribution,
): LocalSessionQuotaAttribution {
  const observedAt = new Date().toISOString();
  return scope
    ? {
        channel: 'native',
        nativeMode: 'subscription',
        scope,
        observedAt,
        ...(model ? { model } : {}),
      }
    : { channel: 'unknown', reason: 'missing-provenance', observedAt, ...(model ? { model } : {}) };
}

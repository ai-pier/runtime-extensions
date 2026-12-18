import type {
  LocalQuotaScope,
  LocalSessionQuotaAttribution,
  SessionModelAttribution,
} from '@ai-pier/core';
/** A successful official CLI usage observation establishes only this CLI profile's pool.
 * No App scope is accepted here; absent evidence stays unknown. */
export function agyQuotaAttribution(
  scope: LocalQuotaScope | undefined,
  model?: SessionModelAttribution,
): LocalSessionQuotaAttribution {
  const observedAt = new Date().toISOString();
  return scope
    ? { channel: 'native', nativeMode: 'subscription', scope, observedAt, model }
    : { channel: 'unknown', reason: 'missing-provenance', observedAt, model };
}
export function agyAppQuotaAttribution(): LocalSessionQuotaAttribution {
  return { channel: 'unknown', reason: 'missing-provenance', observedAt: new Date().toISOString() };
}

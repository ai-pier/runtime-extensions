import { z } from 'zod';

const text = z.string().min(1).max(256);
const percent = z.number().finite().min(0).max(100);
export const decimal = z
  .string()
  .max(128)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/);
const seconds = z.number().int().nonnegative().max(253402300799);
export const rateLimitWindowSchema = z.object({
  usedPercent: percent,
  windowDurationMins: z.number().int().positive().max(5256000).nullable(),
  resetsAt: seconds.nullable(),
});
export const creditsSchema = z.object({
  hasCredits: z.boolean(),
  unlimited: z.boolean(),
  balance: decimal.nullable(),
});
export const spendControlSchema = z.object({
  unit: z.enum(['credit', 'usd']),
  limit: z.union([decimal, z.literal('unlimited')]),
  used: decimal,
  remainingPercent: percent,
  resetsAt: seconds,
});
// Notifications are sparse. Null metadata is not an instruction to erase a baseline.
export const rateLimitSnapshotSchema = z.object({
  limitId: text.nullish(),
  limitName: text.nullish(),
  normalModelSlug: text.nullish(),
  primary: rateLimitWindowSchema.nullish(),
  secondary: rateLimitWindowSchema.nullish(),
  credits: creditsSchema.nullish(),
  individualLimit: spendControlSchema.nullish(),
  spendControlReached: z.boolean().nullish(),
  planType: text.nullish(),
  rateLimitReachedType: text.nullish(),
});
export const rateLimitsResponseSchema = z.object({
  ordinaryUsageAllowed: z.boolean().nullable(),
  // Custom/API-key providers may legitimately have no subscription bucket; null
  // is an observable absence, not a malformed frame.
  rateLimits: rateLimitSnapshotSchema.nullable(),
  rateLimitsByLimitId: z.record(text, rateLimitSnapshotSchema.optional()).nullable(),
  accountId: text.nullable(),
});
// `config/read` serializes the resolved provider as null when the CLI uses its
// built-in default (OpenAI/ChatGPT); the wire contract is string | null.
export const quotaConfigSchema = z.object({
  config: z.object({ model_provider: text.nullish() }),
});
// `account/updated` notifies auth/plan changes; `reason === 'workspaceRoutingReady'`
// signals initial routing discovery for the same authenticated owner.
export const accountUpdatedSchema = z.object({
  authMode: text.nullish(),
  planType: text.nullish(),
  reason: text.nullish(),
  accountId: text.nullish(),
});
export const quotaAccountSchema = z.object({
  account: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('chatgpt'), planType: text.optional() }),
      z.object({ type: z.literal('apiKey') }),
      // Newer Codex account modes are valid non-subscription identities; only
      // the discriminator is needed because their quota contract is not served here.
      z.object({ type: z.literal('amazonBedrock') }),
      z.object({ type: z.literal('gcp') }),
    ])
    .nullable(),
});
const snakeWindow = z.object({
  used_percent: percent,
  window_minutes: z.number().int().positive().max(5256000).nullable(),
  resets_at: seconds.nullable(),
});
export const rolloutRateLimitsSchema = z.object({
  limit_id: text.nullish(),
  limit_name: text.nullish(),
  normal_model_slug: text.nullish(),
  primary: snakeWindow.nullish(),
  secondary: snakeWindow.nullish(),
  credits: z
    .object({ has_credits: z.boolean(), unlimited: z.boolean(), balance: decimal.nullable() })
    .nullish(),
  plan_type: text.nullish(),
  rate_limit_reached_type: text.nullish(),
  individual_limit: z
    .object({
      unit: z.enum(['credit', 'usd']),
      limit: z.union([decimal, z.literal('unlimited')]),
      used: decimal,
      remaining_percent: percent,
      resets_at: seconds,
    })
    .nullish(),
  spend_control_reached: z.boolean().nullish(),
});
export type RateLimitSnapshot = z.infer<typeof rateLimitSnapshotSchema>;
export function meaningful(
  snapshot: RateLimitSnapshot,
  options?: { allowRecovery?: boolean },
): boolean {
  const hasExplicitRecovery =
    options?.allowRecovery === true &&
    (snapshot.spendControlReached === false || snapshot.rateLimitReachedType === null);
  return !!(
    snapshot.primary ||
    snapshot.secondary ||
    snapshot.credits ||
    snapshot.individualLimit ||
    snapshot.planType ||
    snapshot.spendControlReached === true ||
    snapshot.rateLimitReachedType ||
    hasExplicitRecovery
  );
}

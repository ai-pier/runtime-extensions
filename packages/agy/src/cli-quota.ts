import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaModelMatch,
  QuotaReadOptions,
  ReplyModel,
  ReplyModels,
} from '@ai-pier/core';
import { agyUsageSchema } from './quota-schema.ts';
import {
  annotateAgyCatalogQuotaGroups,
  resolveAgyQuotaModelGroups,
  type AgyUsageGroupDescriptor,
} from './quota-model-groups.ts';
const execute = promisify(execFile);
const quotaDiagnostics = channel('ai-pier.agy.quota');
const USAGE_COMMAND_TIMEOUT_MS = 15_000;
const RESOLVE_MODELS_BUDGET_MS = 1_000;

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return (
    candidate.code === 'ETIMEDOUT' || (candidate.killed === true && candidate.signal === 'SIGTERM')
  );
}

function raceModelsWithBudget(
  modelsPromise: Promise<readonly ReplyModel[] | undefined>,
  budgetMs: number,
  signal: AbortSignal,
): Promise<readonly ReplyModel[] | undefined> {
  if (signal.aborted || budgetMs <= 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: readonly ReplyModel[] | undefined, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (timedOut) quotaDiagnostics.publish({ stage: 'models', code: 'timeout' });
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined, true), budgetMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    void modelsPromise.then((models) => finish(models));
  });
}
export interface AgyQuotaCommand {
  (
    executable: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; signal: AbortSignal; timeout: number; maxBuffer: number },
  ): Promise<{ stdout: string }>;
}
export function normalizeAgyQuota(
  raw: unknown,
  scope: LocalQuotaScope,
  observedAt: string,
  modelGroups: Readonly<Record<string, readonly string[]>> = {},
  label = 'Agy CLI',
  catalogModels?: readonly ReplyModel[],
): LocalQuotaSnapshot {
  const usage = agyUsageSchema.parse(raw);
  const resolvedGroups = resolveAgyQuotaModelGroups(
    usage.command.data.groups,
    catalogModels,
    modelGroups,
  );
  const windows = usage.command.data.groups.flatMap((group) => {
    const modelIds = resolvedGroups[group.name];
    const modelMatch: QuotaModelMatch = {
      kind: 'group',
      groupId: group.name,
      ...(modelIds ? { modelIds } : {}),
    };
    return group.buckets.map((bucket) => ({
      id: group.name + ':' + bucket.id,
      label: group.name + ' · ' + bucket.name,
      modelMatch,
      metric: {
        kind: 'percent' as const,
        remainingPercent: bucket.remaining_fraction * 100,
        usedPercent: (1 - bucket.remaining_fraction) * 100,
      },
      ...(bucket.window === 'weekly'
        ? { windowSeconds: 604800 }
        : bucket.window === '5h'
          ? { windowSeconds: 18000 }
          : {}),
      ...(bucket.reset_time ? { resetsAt: bucket.reset_time } : {}),
      ...(bucket.disabled === true
        ? { state: 'disabled' as const }
        : bucket.remaining_fraction <= 0
          ? { state: 'exhausted' as const }
          : {}),
      observedAt,
      source: 'active' as const,
    }));
  });
  if (windows.length > 64 || new Set(windows.map((w) => w.id)).size !== windows.length)
    throw new z.ZodError([
      { code: 'custom', path: ['command', 'data', 'groups'], message: 'Invalid quota windows' },
    ]);
  return { version: 1, scope, label, observedAt, completeness: 'complete', windows };
}
function sameScope(a: LocalQuotaScope, b: LocalQuotaScope): boolean {
  return a.quotaScopeId === b.quotaScopeId && a.accountGeneration === b.accountGeneration;
}
/** Official zero-turn usage operation. No TUI, ACP session or model prompt is started. */
export function createAgyCliQuota(options: {
  profile: string;
  executable: string;
  env?: NodeJS.ProcessEnv;
  label?: string;
  scope?: (accountIdentity?: string) => LocalQuotaScope;
  accountIdentity?: () => string | undefined;
  execute?: AgyQuotaCommand;
  modelGroups?: Readonly<Record<string, readonly string[]>>;
  resolveModels?: () => Promise<readonly ReplyModel[] | undefined>;
}) {
  let snapshot: LocalQuotaSnapshot | undefined;
  let groupDescriptors: AgyUsageGroupDescriptor[] = [];
  let groupDescriptorsScope: LocalQuotaScope | undefined;

  const clearCachedObservations = () => {
    snapshot = undefined;
    groupDescriptors = [];
    groupDescriptorsScope = undefined;
  };

  const resolveCurrentScope = (): {
    scope: LocalQuotaScope | undefined;
    verifiedUnified: boolean;
  } => {
    if (!options.scope) {
      clearCachedObservations();
      return { scope: undefined, verifiedUnified: false };
    }
    const identity = options.accountIdentity?.();
    const current = options.scope(identity);
    if (
      (snapshot && !sameScope(snapshot.scope, current)) ||
      (groupDescriptorsScope && !sameScope(groupDescriptorsScope, current))
    ) {
      clearCachedObservations();
    }
    return { scope: current, verifiedUnified: identity !== undefined };
  };

  const currentScope = (): LocalQuotaScope | undefined => {
    const resolved = resolveCurrentScope();
    if (resolved.verifiedUnified) return resolved.scope;
    return snapshot && resolved.scope && sameScope(resolved.scope, snapshot.scope)
      ? snapshot.scope
      : undefined;
  };

  return {
    capabilities: { active: 'supported' as const, passive: false },
    annotateCatalog(catalog: ReplyModels): ReplyModels {
      const active = currentScope();
      const scopedDescriptors =
        active && groupDescriptorsScope && sameScope(active, groupDescriptorsScope)
          ? groupDescriptors
          : [];
      return annotateAgyCatalogQuotaGroups(catalog, scopedDescriptors, options.modelGroups);
    },
    verifiedUnifiedScope: () => {
      const resolved = resolveCurrentScope();
      return resolved.verifiedUnified ? resolved.scope : undefined;
    },
    scope: currentScope,
    async read(input: QuotaReadOptions): Promise<LocalQuotaReadResult> {
      const resolved = resolveCurrentScope();
      if (input.mode === 'cached') {
        return snapshot
          ? { kind: 'available', snapshot }
          : { kind: 'unavailable', reason: 'not-observed' };
      }
      if (!options.scope || !resolved.scope) {
        return { kind: 'unavailable', reason: 'scope-unverified' };
      }
      const scope = resolved.scope;
      const signal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(USAGE_COMMAND_TIMEOUT_MS)])
        : AbortSignal.timeout(USAGE_COMMAND_TIMEOUT_MS);
      try {
        signal.throwIfAborted();
        const command = options.execute ?? execute;
        const modelsDeadline = Date.now() + RESOLVE_MODELS_BUDGET_MS;
        let modelsSettled = false;
        let resolvedModels: readonly ReplyModel[] | undefined;
        const modelsPromise = options.resolveModels
          ? Promise.resolve()
              .then(() => options.resolveModels!())
              .then(
                (models) => {
                  modelsSettled = true;
                  resolvedModels = models;
                  return models;
                },
                (error: unknown) => {
                  modelsSettled = true;
                  quotaDiagnostics.publish({
                    stage: 'models',
                    code:
                      error instanceof Error && 'code' in error
                        ? String(error.code)
                        : 'unavailable',
                  });
                  return undefined;
                },
              )
          : undefined;
        // agy 1.6.x `usage` accepts only `--json/--output-format`; it has no
        // profile-dir flags and resolves the shared Antigravity login itself.
        const { stdout } = await command(options.executable, ['usage', '--json'], {
          env: options.env,
          signal,
          timeout: USAGE_COMMAND_TIMEOUT_MS,
          maxBuffer: 65536,
        });
        let raw: unknown;
        try {
          raw = JSON.parse(stdout);
        } catch {
          return { kind: 'failed', code: 'protocol-error' };
        }
        const usage = agyUsageSchema.parse(raw);
        let catalogModels: readonly ReplyModel[] | undefined;
        if (modelsPromise) {
          if (modelsSettled) {
            catalogModels = resolvedModels;
          } else {
            const remainingMs = modelsDeadline - Date.now();
            if (remainingMs > 0) {
              catalogModels = await raceModelsWithBudget(modelsPromise, remainingMs, signal);
            } else {
              await Promise.resolve();
              if (modelsSettled) {
                catalogModels = resolvedModels;
              } else {
                quotaDiagnostics.publish({ stage: 'models', code: 'timeout' });
                catalogModels = undefined;
              }
            }
          }
        }
        signal.throwIfAborted();
        // Re-check host scope after the async command completes to prevent cross-account races.
        const post = resolveCurrentScope();
        if (!post.scope || !sameScope(post.scope, scope)) {
          return { kind: 'unavailable', reason: 'scope-unverified' };
        }
        const nextSnapshot = normalizeAgyQuota(
          usage,
          post.scope,
          new Date().toISOString(),
          options.modelGroups,
          options.label ?? 'Agy CLI',
          catalogModels,
        );
        const nextDescriptors = usage.command.data.groups.map(({ name, description }) => ({
          name,
          ...(description ? { description } : {}),
        }));
        snapshot = nextSnapshot;
        groupDescriptors = nextDescriptors;
        groupDescriptorsScope = post.scope;
        return { kind: 'available', snapshot };
      } catch (error) {
        if (input.signal?.aborted) throw input.signal.reason;
        if (signal.aborted || isTimeoutError(error)) return { kind: 'failed', code: 'timeout' };
        if (error instanceof z.ZodError) return { kind: 'failed', code: 'protocol-error' };
        // Never copy stdout/stderr or upstream messages to the hub/logs.
        return { kind: 'failed', code: 'upstream-error' };
      }
    },
  };
}

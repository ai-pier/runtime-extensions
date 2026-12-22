import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaModelMatch,
  QuotaReadOptions,
} from '@ai-pier/core';
import { agyUsageSchema } from './quota-schema.ts';
const execute = promisify(execFile);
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
): LocalQuotaSnapshot {
  const usage = agyUsageSchema.parse(raw);
  const windows = usage.command.data.groups.flatMap((group) => {
    const modelIds = modelGroups[group.name];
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
}) {
  let snapshot: LocalQuotaSnapshot | undefined;

  const resolveCurrentScope = (): {
    scope: LocalQuotaScope | undefined;
    verifiedUnified: boolean;
  } => {
    if (!options.scope) return { scope: undefined, verifiedUnified: false };
    const identity = options.accountIdentity?.();
    const current = options.scope(identity);
    if (snapshot && !sameScope(snapshot.scope, current)) {
      snapshot = undefined;
    }
    return { scope: current, verifiedUnified: identity !== undefined };
  };

  return {
    capabilities: { active: 'supported' as const, passive: false },
    verifiedUnifiedScope: () => {
      const resolved = resolveCurrentScope();
      return resolved.verifiedUnified ? resolved.scope : undefined;
    },
    scope: () => {
      const resolved = resolveCurrentScope();
      if (resolved.verifiedUnified) return resolved.scope;
      return snapshot && resolved.scope && sameScope(resolved.scope, snapshot.scope)
        ? snapshot.scope
        : undefined;
    },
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
        ? AbortSignal.any([input.signal, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000);
      try {
        signal.throwIfAborted();
        const command = options.execute ?? execute;
        // agy 1.6.x `usage` accepts only `--json/--output-format`; it has no
        // profile-dir flags and resolves the shared Antigravity login itself.
        const { stdout } = await command(options.executable, ['usage', '--json'], {
          env: options.env,
          signal,
          timeout: 10000,
          maxBuffer: 65536,
        });
        let raw: unknown;
        try {
          raw = JSON.parse(stdout);
        } catch {
          return { kind: 'failed', code: 'protocol-error' };
        }
        // Re-check host scope after the async command completes to prevent cross-account races.
        const post = resolveCurrentScope();
        if (!post.scope || !sameScope(post.scope, scope)) {
          return { kind: 'unavailable', reason: 'scope-unverified' };
        }
        snapshot = normalizeAgyQuota(
          raw,
          post.scope,
          new Date().toISOString(),
          options.modelGroups,
          options.label ?? 'Agy CLI',
        );
        return { kind: 'available', snapshot };
      } catch (error) {
        if (input.signal?.aborted) throw input.signal.reason;
        if (signal.aborted) return { kind: 'failed', code: 'timeout' };
        if (error instanceof z.ZodError) return { kind: 'failed', code: 'protocol-error' };
        // Never copy stdout/stderr or upstream messages to the hub/logs.
        return { kind: 'failed', code: 'upstream-error' };
      }
    },
  };
}

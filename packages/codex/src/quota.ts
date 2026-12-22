import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  LocalQuotaSnapshot,
  QuotaReadOptions,
} from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';
import {
  classifyQuotaFailure,
  isDisconnectedError,
  publishQuotaDiagnostic,
  type QuotaDiagnosticStage,
} from './quota-errors.ts';
import {
  accountUpdatedSchema,
  meaningful,
  quotaAccountSchema,
  quotaConfigSchema,
  rateLimitsResponseSchema,
  rateLimitSnapshotSchema,
} from './quota-schema.ts';
import {
  normalizeCodexQuota,
  projectCodexQuotaHistory,
  projectQuotaWindows,
} from './quota-projection.ts';
import { captureAuthFileSignature, createCodexRolloutQuotaReader } from './quota-rollout.ts';

export { normalizeCodexQuota, projectCodexQuotaHistory };

export interface CodexQuotaOptions {
  home?: string;
  now?: () => number;
}

async function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let remove = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    remove = () => signal.removeEventListener('abort', onAbort);
  });
  // Guard against unhandled rejection if `operation()` synchronously aborts and throws.
  aborted.catch(() => {});
  try {
    const pending = operation();
    if (signal.aborted) {
      void pending.catch(() => {});
      throw signal.reason;
    }
    return await Promise.race([pending, aborted]);
  } finally {
    remove();
  }
}

const QUOTA_READ_TIMEOUT_MS = 10_000;
const DISCONNECT_RETRY_MIN_REMAINING_MS = 3_000;
const DEDICATED_CLOSE_TIMEOUT_MS = 1_500;

async function closeDedicatedLink(
  link: CodexRpc,
  diagnose: typeof publishQuotaDiagnostic,
  timeoutMs = DEDICATED_CLOSE_TIMEOUT_MS,
): Promise<void> {
  if (!link.close) return;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closing = Promise.resolve().then(() => link.close!());
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      diagnose('timeout', 'close', 'close_error');
      resolve();
    }, timeoutMs);
    timer.unref();
    closing.then(
      () => {
        if (!timedOut) resolve();
      },
      () => {
        diagnose('upstream-error', 'close', 'close_error');
        if (!timedOut) resolve();
      },
    );
  });
  try {
    await bounded;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openDedicated(
  shared: CodexRpc,
  signal: AbortSignal,
  onDisconnected: () => void,
  diagnose: typeof publishQuotaDiagnostic,
): Promise<CodexRpc> {
  if (!shared.openObserver) return shared;
  signal.throwIfAborted();
  let created: CodexRpc | undefined;
  let aborted = false;
  let opening: Promise<CodexRpc> | undefined;
  try {
    return await abortable(() => {
      opening = Promise.resolve()
        .then(() => {
          if (aborted || signal.aborted) throw signal.reason;
          return shared.openObserver!(() => {
            if (!aborted) onDisconnected();
          });
        })
        .then((link) => {
          created = link;
          if (aborted && link !== shared) {
            void closeDedicatedLink(link, diagnose);
          }
          return link;
        });
      return opening;
    }, signal);
  } catch (error) {
    aborted = true;
    if (created && created !== shared) {
      void closeDedicatedLink(created, diagnose);
    } else if (opening) {
      void opening.catch(() => {});
    }
    throw error;
  }
}

export function createCodexQuota(
  open: () => Promise<CodexRpc>,
  resolveScope?: (identity?: string) => LocalQuotaScope,
  options?: CodexQuotaOptions,
) {
  const now = options?.now ?? Date.now;
  const rolloutReader = options?.home ? createCodexRolloutQuotaReader(options.home) : undefined;
  let baseline: LocalQuotaSnapshot | undefined;
  let verified: LocalQuotaScope | undefined;
  let verifiedAtMs = 0;
  let authSignature: string | null | undefined;
  let accountIdentity: string | undefined;
  let notifiedAccountId: string | undefined;
  let notifiedAtSeq = 0;
  let watched: CodexRpc | undefined;
  let stop: (() => void) | undefined;
  let epoch = 0;
  let readSeq = 0;
  let latestCommittedSeq = 0;
  let eventFailure = false;
  let closed = false;
  const closeController = new AbortController();
  const diagnose = publishQuotaDiagnostic;
  const invalidate = () => {
    verified = undefined;
    verifiedAtMs = 0;
    authSignature = undefined;
    baseline = undefined;
    accountIdentity = undefined;
    notifiedAccountId = undefined;
    notifiedAtSeq = 0;
    epoch++;
    eventFailure = false;
    rolloutReader?.clear();
  };
  const handleAccountUpdated = (params: unknown) => {
    const updated = accountUpdatedSchema.safeParse(params);
    if (
      !updated.success ||
      updated.data.reason !== 'workspaceRoutingReady' ||
      updated.data.authMode !== 'chatgpt'
    ) {
      invalidate();
      return;
    }
    const incomingId = updated.data.accountId ?? undefined;
    const hasVerifiedIdentity = verified !== undefined || accountIdentity !== undefined;
    if (hasVerifiedIdentity) {
      if (incomingId === undefined || incomingId !== accountIdentity) {
        invalidate();
        return;
      }
      notifiedAccountId = incomingId;
      notifiedAtSeq = readSeq;
      return;
    }
    if (incomingId !== undefined) {
      if (notifiedAccountId !== undefined && notifiedAccountId !== incomingId) {
        invalidate();
      }
      notifiedAccountId = incomingId;
      notifiedAtSeq = readSeq;
    } else if (notifiedAccountId !== undefined) {
      invalidate();
    }
  };
  function observeDedicated(rpc: CodexRpc, onDisconnect: () => void): (() => void) | undefined {
    return rpc.observe?.((raw) => {
      if (closed) return;
      const frame = z.object({ method: z.string(), params: z.unknown().optional() }).safeParse(raw);
      if (!frame.success) {
        if (raw === null) onDisconnect();
        return;
      }
      if (frame.data.method === 'account/logout') {
        invalidate();
        return;
      }
      if (frame.data.method === 'account/updated') {
        handleAccountUpdated(frame.data.params);
      }
    });
  }
  function observe(rpc: CodexRpc) {
    if (closed || watched === rpc) return;
    stop?.();
    watched = rpc;
    stop = rpc.observe?.((raw) => {
      if (closed) return;
      const frame = z.object({ method: z.string(), params: z.unknown().optional() }).safeParse(raw);
      if (!frame.success) {
        if (raw === null) {
          watched = undefined;
          stop = undefined;
          invalidate();
        }
        return;
      }
      if (frame.data.method === 'account/logout') {
        invalidate();
        return;
      }
      if (frame.data.method === 'account/updated') {
        handleAccountUpdated(frame.data.params);
        return;
      }
      if (frame.data.method !== 'account/rateLimits/updated' || !verified || !baseline) return;
      const parsed = z.object({ rateLimits: rateLimitSnapshotSchema }).safeParse(frame.data.params);
      if (!parsed.success) {
        eventFailure = true;
        diagnose('protocol-error', 'event', 'zod_error');
        return;
      }
      const snapshot = parsed.data.rateLimits;
      if (!meaningful(snapshot)) return;
      const observedAt = new Date(now()).toISOString();
      const incoming = projectQuotaWindows(snapshot, observedAt, 'event');
      const merged = new Map(baseline.windows.map((window) => [window.id, window]));
      for (const window of incoming) merged.set(window.id, window);
      if (merged.size > 64) {
        eventFailure = true;
        diagnose('protocol-error', 'event', 'window_limit_exceeded');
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
  const currentVerifiedScope = () => {
    if (closed || !verified || !resolveScope) return undefined;
    const current = resolveScope();
    return current.quotaScopeId === verified.quotaScopeId &&
      current.accountGeneration === verified.accountGeneration
      ? verified
      : undefined;
  };
  return {
    capabilities: { active: 'supported' as const, passive: true },
    attach(rpc: CodexRpc) {
      observe(rpc);
    },
    scope: currentVerifiedScope,
    async read(readOptions: QuotaReadOptions): Promise<LocalQuotaReadResult> {
      if (readOptions.mode === 'cached') {
        if (eventFailure) return { kind: 'failed', code: 'protocol-error' };
        if (
          !closed &&
          baseline &&
          verified &&
          rolloutReader &&
          options?.home &&
          authSignature !== null &&
          currentVerifiedScope()
        ) {
          const capturedEpoch = epoch;
          const currentAuth = await captureAuthFileSignature(options.home);
          if (currentAuth !== null && currentAuth === authSignature && capturedEpoch === epoch) {
            const baselineMs = Date.parse(baseline.observedAt);
            const latest = await rolloutReader.readLatestSince(
              Number.isFinite(baselineMs) ? baselineMs : 0,
              verifiedAtMs,
            );
            if (latest && capturedEpoch === epoch && baseline && currentVerifiedScope()) {
              const incoming = projectQuotaWindows(latest.snapshot, latest.observedAt, 'history');
              const merged = new Map(baseline.windows.map((window) => [window.id, window]));
              for (const window of incoming) merged.set(window.id, window);
              if (merged.size <= 64) {
                baseline = {
                  ...baseline,
                  observedAt: latest.observedAt,
                  completeness: 'partial',
                  windows: [...merged.values()],
                  ...(latest.snapshot.planType ? { plan: { id: latest.snapshot.planType } } : {}),
                };
              }
            }
          }
        }
        return baseline
          ? { kind: 'available', snapshot: baseline }
          : { kind: 'unavailable', reason: 'not-observed' };
      }
      if (readOptions.signal?.aborted) throw readOptions.signal.reason;
      if (closed) {
        diagnose('upstream-error', 'open', 'codex_disconnected');
        return { kind: 'failed', code: 'upstream-error' };
      }
      const deadline = Date.now() + QUOTA_READ_TIMEOUT_MS;
      const timeoutSignal = AbortSignal.timeout(QUOTA_READ_TIMEOUT_MS);
      const signal = readOptions.signal
        ? AbortSignal.any([readOptions.signal, timeoutSignal, closeController.signal])
        : AbortSignal.any([timeoutSignal, closeController.signal]);
      let stage: QuotaDiagnosticStage = 'open';
      const readOnce = async (): Promise<LocalQuotaReadResult> => {
        stage = 'open';
        if (closed) {
          diagnose('upstream-error', stage, 'codex_disconnected');
          return { kind: 'failed', code: 'upstream-error' };
        }
        signal.throwIfAborted();
        const shared = await abortable(open, signal);
        if (closed) {
          diagnose('upstream-error', stage, 'codex_disconnected');
          return { kind: 'failed', code: 'upstream-error' };
        }
        observe(shared);
        const revision = epoch;
        const seq = ++readSeq;
        const isStale = () => revision !== epoch || seq < latestCommittedSeq;
        let closingDedicated = false;
        let dedicatedInvalidated = false;
        const onDedicatedDisconnect = () => {
          if (!closingDedicated && !closed && !dedicatedInvalidated) {
            dedicatedInvalidated = true;
            invalidate();
          }
        };
        const reader = await openDedicated(shared, signal, onDedicatedDisconnect, diagnose);
        let stopDedicated: (() => void) | undefined;
        if (reader !== shared) {
          stopDedicated = observeDedicated(reader, onDedicatedDisconnect);
        }
        try {
          stage = 'config';
          const config = quotaConfigSchema.parse(
            await abortable(() => reader.request('config/read', {}), signal),
          );
          // Null/absent provider means the CLI built-in default (OpenAI/ChatGPT);
          // only an explicit third-party provider id leaves the subscription contract.
          const modelProvider = config.config.model_provider;
          if (modelProvider != null && modelProvider !== 'openai') {
            if (isStale()) {
              diagnose('scope-unverified', 'scope', 'account_changed');
              return { kind: 'unavailable', reason: 'scope-unverified' };
            }
            invalidate();
            return { kind: 'unavailable', reason: 'not-subscription' };
          }
          stage = 'account';
          const account = quotaAccountSchema.parse(
            await abortable(() => reader.request('account/read', {}), signal),
          ).account;
          if (!account || account.type !== 'chatgpt') {
            if (isStale()) {
              diagnose('scope-unverified', 'scope', 'account_changed');
              return { kind: 'unavailable', reason: 'scope-unverified' };
            }
            invalidate();
            return { kind: 'unavailable', reason: account ? 'not-subscription' : 'auth-required' };
          }
          stage = 'rateLimits';
          const raw = await abortable(
            () => reader.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
            signal,
          );
          const parsed = rateLimitsResponseSchema.parse(raw);
          const capturedAuth = options?.home
            ? await captureAuthFileSignature(options.home)
            : undefined;
          stage = 'scope';
          if (closed) {
            diagnose('upstream-error', stage, 'codex_disconnected');
            return { kind: 'failed', code: 'upstream-error' };
          }
          if (isStale()) {
            diagnose('scope-unverified', 'scope', 'account_changed');
            return { kind: 'unavailable', reason: 'scope-unverified' };
          }
          if (!parsed.accountId || !resolveScope) {
            invalidate();
            diagnose(
              'scope-unverified',
              'scope',
              !parsed.accountId ? 'missing_account_id' : 'missing_scope_resolver',
            );
            return { kind: 'unavailable', reason: 'scope-unverified' };
          }
          if (
            notifiedAccountId !== undefined &&
            seq <= notifiedAtSeq &&
            notifiedAccountId !== parsed.accountId
          ) {
            diagnose('scope-unverified', 'scope', 'account_changed');
            return { kind: 'unavailable', reason: 'scope-unverified' };
          }
          if (accountIdentity !== undefined && accountIdentity !== parsed.accountId) {
            invalidate();
          }
          const scope = resolveScope(parsed.accountId);
          stage = 'rateLimits';
          const observedMs = now();
          const snapshot = normalizeCodexQuota(raw, scope, new Date(observedMs).toISOString());
          if (closed) {
            diagnose('upstream-error', stage, 'codex_disconnected');
            return { kind: 'failed', code: 'upstream-error' };
          }
          if (!snapshot) {
            if (seq >= latestCommittedSeq) invalidate();
            return { kind: 'unavailable', reason: 'not-observed' };
          }
          if (seq >= latestCommittedSeq) {
            accountIdentity = parsed.accountId;
            verified = scope;
            verifiedAtMs = observedMs;
            authSignature = capturedAuth;
            baseline = snapshot;
            eventFailure = false;
            latestCommittedSeq = seq;
          }
          return { kind: 'available', snapshot };
        } finally {
          closingDedicated = true;
          stopDedicated?.();
          stopDedicated = undefined;
          if (reader !== shared) {
            await closeDedicatedLink(reader, diagnose);
          }
        }
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await readOnce();
        } catch (error) {
          if (readOptions.signal?.aborted) throw readOptions.signal.reason;
          if (closed) {
            diagnose('upstream-error', stage, 'codex_disconnected');
            return { kind: 'failed', code: 'upstream-error' };
          }
          if (
            attempt === 0 &&
            !closed &&
            !signal.aborted &&
            isDisconnectedError(error) &&
            deadline - Date.now() >= DISCONNECT_RETRY_MIN_REMAINING_MS
          ) {
            continue;
          }
          return classifyQuotaFailure(error, stage, timeoutSignal.aborted);
        }
      }
      diagnose('upstream-error', stage, 'unknown');
      return { kind: 'failed', code: 'upstream-error' };
    },
    close() {
      closed = true;
      stop?.();
      stop = undefined;
      watched = undefined;
      invalidate();
      if (!closeController.signal.aborted) {
        closeController.abort(
          new PierError('codex_disconnected', 'Codex quota reader is closed.', 503),
        );
      }
    },
  };
}
